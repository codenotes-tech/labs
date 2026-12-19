// Runs the matrix from the host: starts the stack, records the environment, and runs every
// cell in rotating, interleaved order. Before each run it restarts both PgBouncer processes
// and terminates every client backend, so no server connection or leaked lock carries over.
//
//   node run.mjs                  full matrix (main + concurrency sweep), 3 repeats
//   node run.mjs --smoke          a few cells for 3 seconds each, into results/smoke/
//   node run.mjs --repeats 1 --only tx4/session-try/16
//
// Raw results: results/raw/<path>__<lock>__w<workers>__r<repeat>.json

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt)

const SMOKE = flag('--smoke')
const REPEATS = Number(opt('--repeats', SMOKE ? 1 : 3))
const DURATION_S = Number(opt('--duration', SMOKE ? 3 : 15))
const ONLY = opt('--only', null)
const OUT = SMOKE ? 'results/smoke' : 'results/raw'

const PATHS = ['direct', 'session16', 'tx4', 'tx16', 'stmt4', 'tx4reset']
const LOCKS = ['session-try', 'session-block', 'xact-try', 'xact-block', 'xact-autocommit']

let cells = []
for (const path of PATHS) for (const lock of LOCKS) cells.push({ path, lock, workers: 16 })
// Concurrency sweep: session try-locks through transaction pooling (pool of 4).
for (const workers of [1, 2, 4, 8, 32]) cells.push({ path: 'tx4', lock: 'session-try', workers })
if (SMOKE)
  cells = [
    { path: 'direct', lock: 'session-try', workers: 16 },
    { path: 'session16', lock: 'session-try', workers: 16 },
    { path: 'tx4', lock: 'session-try', workers: 16 },
    { path: 'tx4', lock: 'session-block', workers: 16 },
    { path: 'tx4', lock: 'xact-try', workers: 16 },
    { path: 'stmt4', lock: 'xact-try', workers: 16 },
    { path: 'tx4reset', lock: 'session-try', workers: 16 },
    { path: 'direct', lock: 'xact-autocommit', workers: 16 },
  ]
if (ONLY) {
  const [p, l, w] = ONLY.split('/')
  cells = cells.filter((c) => c.path === p && c.lock === l && (!w || c.workers === Number(w)))
}

const sh = (cmd, a, opts = {}) => execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
const dc = (...a) => sh('docker', ['compose', ...a])
const psql = (sql) => dc('exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'bench', '-Atc', sql)

function reset() {
  dc('restart', 'pgbouncer', 'pgbouncer_reset')
  psql(
    `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
      WHERE datname = 'bench' AND backend_type = 'client backend' AND pid <> pg_backend_pid()`
  )
  for (let i = 0; i < 50; i++) {
    if (psql(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'`) === '0') return
    execFileSync('sleep', ['0.2'])
  }
  throw new Error('advisory locks still held after reset')
}

const loadAvg = () => ({ host: os.loadavg()[0], vm: Number(dc('exec', '-T', 'db', 'cat', '/proc/loadavg').split(' ')[0]) })

mkdirSync(OUT, { recursive: true })
dc('up', '-d', 'db', 'pgbouncer', 'pgbouncer_reset')

if (!SMOKE && !existsSync('results/environment.json')) {
  const inspect = (ref) => JSON.parse(sh('docker', ['image', 'inspect', ref]))[0]
  const env = {
    recordedAt: new Date().toISOString(),
    host: { cpu: os.cpus()[0].model, cores: os.cpus().length, memoryGB: os.totalmem() / 2 ** 30, macOS: sh('sw_vers', ['-productVersion']) },
    docker: sh('docker', ['version', '--format', '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}']),
    dockerVM: { cpus: Number(sh('docker', ['info', '--format', '{{.NCPU}}'])), memoryGB: Number(sh('docker', ['info', '--format', '{{.MemTotal}}'])) / 2 ** 30 },
    postgres: { version: psql('SELECT version()'), arch: dc('exec', '-T', 'db', 'uname', '-m'), image: 'postgres@sha256:a86f3436d25922261becd750696f3d8212ee14164b87793f408c85011cad3b5a' },
    pgbouncer: { version: dc('exec', '-T', 'pgbouncer', 'pgbouncer', '--version').split('\n')[0], arch: dc('exec', '-T', 'pgbouncer', 'uname', '-m'), imageId: inspect('postgres-advisory-locks-pgbouncer-pgbouncer').Id },
    runner: {
      node: dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'node', '-v'),
      pg: dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'node', '-p', 'require("pg/package.json").version'),
      arch: dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'uname', '-m'),
      image: 'node:24.16.0-bookworm@sha256:8530f76a96d88820d288761f022e318970dda93d01536919fbc16076b7983e63',
    },
    databaseSettings: psql(`SELECT setconfig FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = 'bench')`),
  }
  writeFileSync('results/environment.json', JSON.stringify(env, null, 2) + '\n')
}

if (flag('--leak-check')) {
  // Leave a leaked lock behind (5 s of session try-locks through transaction pooling), then
  // see whether it survives 30 s with no clients and who gets it next.
  reset()
  const cell = { path: 'tx4', lock: 'session-try', workers: 16, durationS: 5, holdMs: 5 }
  const run = JSON.parse(dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'node', 'worker.mjs', JSON.stringify(cell)).split('\n').pop())
  const check = JSON.parse(dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'node', 'leak-check.mjs', '30').split('\n').pop())
  const out = { recordedAt: new Date().toISOString(), cell, leakedAfterRun: run.leakedAfterDisconnect, ...check }
  writeFileSync('results/leak-check.json', JSON.stringify(out, null, 2) + '\n')
  console.log(JSON.stringify(out, null, 2))
  process.exit(0)
}

const name = (c, r) => `${c.path}__${c.lock}__w${c.workers}__r${r}`
for (let r = 1; r <= REPEATS; r++) {
  // Rotate the order each repeat so no cell always runs first or last.
  const shift = ((r - 1) * Math.ceil(cells.length / REPEATS)) % cells.length
  const order = [...cells.slice(shift), ...cells.slice(0, shift)]
  for (const c of order) {
    const file = `${OUT}/${name(c, r)}.json`
    if (existsSync(file) && !SMOKE) continue
    reset()
    const load = loadAvg()
    const cell = { ...c, durationS: DURATION_S, holdMs: 5 }
    const out = dc('--profile', 'run', 'run', '--rm', '-T', 'runner', 'node', 'worker.mjs', JSON.stringify(cell))
    const result = { ...JSON.parse(out.split('\n').pop()), repeat: r, loadBefore: load }
    writeFileSync(file, JSON.stringify(result, null, 2) + '\n')
    console.log(
      `${name(c, r).padEnd(44)} acquired ${String(result.acquired).padStart(6)}  double ${String(result.overlapAcquisitions).padStart(5)}  max ${result.maxHolders}` +
        `  unlockFalse ${result.unlockFalse}  timeouts ${result.lockTimeouts}  leaked ${result.leakedWhileConnected.length}/${result.leakedAfterDisconnect.length}` +
        `  errors ${Object.values(result.errors).reduce((a, b) => a + b, 0)}`
    )
  }
}
