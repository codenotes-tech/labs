#!/usr/bin/env node
// Long runs from ../postgres-queue-claim-locks/long-run.mjs, rerun on pinned images (see IMAGES in run.mjs).
// Does autovacuum keep a busy queue fast? One long run per setting, sampling
// claims per second, dead rows, and autovacuum activity every --interval seconds.
//
//   node long-run.mjs --image 17.12-arm64 --rep 1   # SKIP LOCKED, 16 workers, 150 s per setting
//   node long-run.mjs --image 18.7-arm64 --rep 1
//
// Settings compared:
//   default  PostgreSQL defaults throughout: autovacuum checks each table every
//            60 s (autovacuum_naptime) and vacuums after 50 + 20% of rows change.
//   tuned    autovacuum_naptime = 1s (server), and on the jobs table
//            autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 20000,
//            autovacuum_vacuum_cost_delay = 0: vacuum every ~20k dead rows, unthrottled.
// The queue holds 5,000,000 jobs so neither setting drains it within the run.

import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const COMPOSE = join(HERE, 'docker-compose.yml')
const opts = { image: '17.12-arm64', rep: 1, strategy: 'skip_locked', clients: 16, duration: 150, interval: 5, seedRows: 5_000_000 }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 2) {
  const key = { '--image': 'image', '--rep': 'rep', '--strategy': 'strategy', '--clients': 'clients', '--duration': 'duration',
    '--interval': 'interval', '--seed-rows': 'seedRows' }[argv[i]]
  if (!key) {
    console.error(`Unknown option: ${argv[i]}`)
    process.exit(2)
  }
  opts[key] = key === 'strategy' || key === 'image' ? argv[i + 1] : Number(argv[i + 1])
}

const SETTINGS = {
  default: {
    server: 'ALTER SYSTEM RESET autovacuum_naptime',
    table: 'RESET (autovacuum_vacuum_scale_factor, autovacuum_vacuum_threshold, autovacuum_vacuum_cost_delay)',
  },
  tuned: {
    server: "ALTER SYSTEM SET autovacuum_naptime = '1s'",
    table: 'SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 20000, autovacuum_vacuum_cost_delay = 0)',
  },
}
// Same pinned images as run.mjs.
const IMAGES = Object.fromEntries([...readFileSync(join(HERE, 'run.mjs'), 'utf8')
  .matchAll(/'([\d.]+-(?:arm64|amd64))': \{ ref: '([^']+)', platform: '([^']+)' \}/g)].map((m) => [m[1], { ref: m[2], platform: m[3] }]))
if (!IMAGES[opts.image]) throw new Error(`Unknown --image ${opts.image}; one of ${Object.keys(IMAGES).join(', ')}`)
const project = `pg1718-longrun-${opts.image}`.replace(/[^a-z0-9-]/g, '-')
const env = { ...process.env, PG_IMAGE: IMAGES[opts.image].ref, PG_PLATFORM: IMAGES[opts.image].platform, INITDB_ARGS: '', PG_EXTRA: '', SECCOMP: 'builtin' }

function compose(args) {
  const result = spawnSync('docker', ['compose', '-p', project, '-f', COMPOSE, ...args], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`)
  return result.stdout.trim()
}
const psql = (sql, variables = {}) =>
  compose(['exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'bench', '-v', 'ON_ERROR_STOP=1', '-tAq',
    ...Object.entries(variables).flatMap(([k, v]) => ['-v', `${k}=${v}`]), ...(sql.startsWith('/') ? ['-f', sql] : ['-c', sql])])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const STATS = `SELECT (SELECT count(*) FROM jobs WHERE status = 'done'), n_dead_tup, autovacuum_count,
  (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'autovacuum worker')
FROM pg_stat_user_tables WHERE relname = 'jobs'`

const series = []
compose(['up', '-d', '--pull', 'missing', '--wait'])
try {
  for (let i = 0; i < 60; i++) {
    try {
      psql('SELECT 1')
      break
    } catch {
      await sleep(1000)
    }
  }
  psql('/sql/setup.sql')
  const server = psql('SHOW server_version')
  for (const [name, setting] of Object.entries(SETTINGS)) {
    psql(setting.server)
    psql('SELECT pg_reload_conf()')
    psql(`ALTER TABLE jobs ${setting.table}`)
    psql('/sql/reseed.sql', { rows: opts.seedRows })
    const naptime = psql('SHOW autovacuum_naptime')
    const bench = spawn('docker', ['compose', '-p', project, '-f', COMPOSE, 'exec', '-T', 'db', 'pgbench', '-U', 'postgres', '-n',
      '-c', String(opts.clients), '-j', String(Math.min(opts.clients, 4)), '-T', String(opts.duration),
      '-f', `/sql/workloads/${opts.strategy}.sql`, 'bench'], { env, stdio: 'ignore' })
    const finished = new Promise((resolve) => bench.on('close', resolve))
    const start = Date.now()
    let lastDone = 0
    let lastT = 0
    while (Date.now() - start < opts.duration * 1000) {
      await sleep(opts.interval * 1000)
      const t = Math.round((Date.now() - start) / 1000)
      const [done, dead, autovacuums, vacuumRunning] = psql(STATS).split('|').map(Number)
      if (done >= opts.seedRows) throw new Error('Queue drained; rerun with a larger --seed-rows')
      const row = {
        setting: name, image: opts.image, rep: opts.rep, version: server, naptime, t_s: t, claimed_total: done,
        claims_per_s: Math.round((done - lastDone) / (t - lastT)), dead_rows: dead,
        autovacuum_runs: autovacuums, autovacuum_active: vacuumRunning,
      }
      series.push(row)
      console.log(JSON.stringify(row))
      lastDone = done
      lastT = t
    }
    await finished
  }
} finally {
  spawnSync('docker', ['compose', '-p', project, '-f', COMPOSE, 'down', '-v'], { env })
}

const out = join(HERE, 'results', 'long-run')
mkdirSync(out, { recursive: true })
const cols = Object.keys(series[0])
writeFileSync(join(out, `${opts.image}-${opts.strategy}-c${opts.clients}-r${opts.rep}.csv`),
  [cols.join(','), ...series.map((r) => cols.map((c) => r[c]).join(','))].join('\n') + '\n')
