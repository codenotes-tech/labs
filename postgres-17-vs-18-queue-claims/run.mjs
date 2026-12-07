#!/usr/bin/env node
// PostgreSQL 17 vs 18 queue claims at equal churn: every run claims the same
// number of jobs (pgbench -t), so both versions leave the same number of dead
// tuples behind, and we compare how long it took and what each claim cost.
//
// Requires Docker (with the compose plugin) and Node.js 18+. No npm packages.
//
//   node run.mjs --tag baseline --variant pg17=17 --variant pg18=18 --variant pg18.3=18.3 \
//     --clients 1 8 32 64 --reps 4
//   node run.mjs --tag pg18-settings --variant pg17=17 --variant pg18=18 \
//     --variant pg18-checksums-off=18,checksums=off --variant pg18-io-sync=18,io_method=sync --clients 8 32
//   node run.mjs --tag direct --variant pg17=17.12-arm64 --variant pg18=18.7-arm64 \
//     --workloads skip_locked skip_locked_direct skip_locked_direct@prepared --clients 1 8 32
//
// A workload is a pgbench script in sql/workloads/ here or in ../postgres-queue-claim-locks/sql/workloads/;
// name@prepared runs it with pgbench -M prepared (default: simple protocol, parsed and planned every time).
//
// A variant is one container: --variant name=image[,checksums=on|off][,seccomp=unconfined][,setting=value...]
// where image is a key of IMAGES below (an exact image and platform, pinned by manifest digest)
// or any image reference, which then runs on the host's native platform.
//
// Each run: reseed (truncate, refill, vacuum, analyze, checkpoint), plan of one claim,
// counter snapshot, start the wait/vacuum sampler, pgbench -t until the target number
// of claims is reached, stop the sampler, counter snapshot, plan of one claim again,
// then truncate and checkpoint so the idle container does no work during other runs.
//
// Runs are interleaved in blocks: each block runs every variant once at one client
// count, and the variant order rotates from block to block (17, 18, ... then 18, ..., 17).
// Re-running the same command skips runs already in runs.csv.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const COMPOSE = join(HERE, 'docker-compose.yml')

// Official postgres images, pinned to one platform's manifest. On an arm64 host (Apple silicon),
// the amd64 images run under emulation, exactly as an amd64 image left in the local cache would.
const IMAGES = {
  '17.12-arm64': { ref: 'postgres@sha256:e6bb6bb75193a073127c65d9b002789653507ef3db1dff4242c5a9a17cf3ed40', platform: 'linux/arm64' },
  '17.12-amd64': { ref: 'postgres@sha256:e711be2c7ff64c9eb8883fc87571621be6caa2f943d825a49e5d20ac5b0221d7', platform: 'linux/amd64' },
  '18.7-arm64': { ref: 'postgres@sha256:a86f3436d25922261becd750696f3d8212ee14164b87793f408c85011cad3b5a', platform: 'linux/arm64' },
  '18.7-amd64': { ref: 'postgres@sha256:32f5fdbf4d27ebe0d4552313126a593400f40b21bff207e43617b2305838bce3', platform: 'linux/amd64' },
  // The March 2026 build of 18.3 (index sha256:a9abf427...). Its amd64 image is the one the
  // November "PostgreSQL 18" results in ../postgres-queue-claim-locks ran on.
  '18.3-arm64': { ref: 'postgres@sha256:3b404858134719950d316606a9d3ee311747e2775c9fcd198a45c7dd07297a96', platform: 'linux/arm64' },
  '18.3-amd64': { ref: 'postgres@sha256:eb555be66b4a21c51df6ad20d532dbe0272f39bf30e94c069c44a8c30ad18237', platform: 'linux/amd64' },
}
const NATIVE = `linux/${os.arch() === 'x64' ? 'amd64' : os.arch()}`

const FIELDS = [
  'started_at', 'variant', 'pg_version', 'arch', 'data_checksums', 'io_method', 'workload', 'clients', 'threads', 'rep',
  'seed_rows', 'claims_target', 'tx_processed', 'tx_failed', 'done_rows', 'elapsed_s', 'tps', 'claims_per_s',
  'lat_avg_ms', 'p50_ms', 'p95_ms', 'p99_ms', 'max_ms', 'tps_first_quarter', 'tps_last_quarter',
  'buffers_per_claim', 'heap_hits_per_claim', 'queue_idx_hits_per_claim', 'pkey_idx_hits_per_claim',
  'idx_tup_read_per_claim', 'idx_tup_fetch_per_claim', 'wal_records_per_claim', 'wal_fpi_per_1000_claims',
  'wal_bytes_per_claim', 'wal_buffers_full', 'client_reads', 'client_writes', 'hot_update_pct',
  'autovacuum_runs', 'autovacuum_hits', 'av_first_s', 'av_seconds', 'dead_end', 'dead_max', 'checkpoints',
  'avg_active', 'avg_on_cpu', 'avg_lock_wait', 'avg_lwlock_wait', 'avg_io_wait', 'avg_ipc_wait', 'top_waits',
  'samples', 'plan_before_buffers', 'plan_after_buffers', 'plan_after_ms', 'mac_load1', 'vm_load1',
]

function parseArgs(argv) {
  const opts = {
    tag: 'smoke', variants: [], workloads: ['skip_locked'], clients: [8, 32], reps: 3,
    claims: 200_000, seedRows: 1_000_000, maxThreads: 4, seed: 1718,
  }
  const lists = { '--workloads': 'workloads', '--clients': 'clients' }
  const numbers = { '--reps': 'reps', '--claims': 'claims', '--seed-rows': 'seedRows', '--max-threads': 'maxThreads', '--seed': 'seed' }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--tag') opts.tag = argv[++i]
    else if (flag === '--variant') opts.variants.push(argv[++i])
    else if (numbers[flag]) opts[numbers[flag]] = Number(argv[++i])
    else if (lists[flag]) {
      const values = []
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) values.push(argv[++i])
      opts[lists[flag]] = flag === '--clients' ? values.map(Number) : values
    } else {
      console.error(`Unknown option: ${flag}`)
      process.exit(2)
    }
  }
  if (!opts.variants.length) opts.variants = ['pg17=17', 'pg18=18']
  for (const c of opts.clients) {
    if (opts.claims % c !== 0) throw new Error(`--claims ${opts.claims} is not divisible by ${c} clients`)
  }
  return opts
}

function makeVariant(spec) {
  const eq = spec.indexOf('=')
  if (eq < 1) throw new Error(`Bad --variant ${spec}`)
  const name = spec.slice(0, eq)
  const [imageKey, ...pairs] = spec.slice(eq + 1).split(',')
  const { ref: image, platform } = IMAGES[imageKey] ?? { ref: imageKey, platform: NATIVE }
  let initdbArgs = ''
  let seccomp = 'builtin'
  const extra = []
  for (const pair of pairs) {
    const [key, value] = pair.split('=')
    if (key === 'checksums') initdbArgs = value === 'on' ? '--data-checksums' : '--no-data-checksums'
    else if (key === 'seccomp') seccomp = value
    else extra.push(`-c ${key}=${value}`)
  }
  const project = `pg1718-${name}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  return { name, image, platform, initdbArgs, seccomp, pgExtra: extra.join(' '), project }
}

const envFor = (v) => ({
  ...process.env, PG_IMAGE: v.image, PG_PLATFORM: v.platform, INITDB_ARGS: v.initdbArgs, PG_EXTRA: v.pgExtra, SECCOMP: v.seccomp,
})

function compose(v, args, { check = true } = {}) {
  const r = spawnSync('docker', ['compose', '-p', v.project, '-f', COMPOSE, ...args], {
    env: envFor(v), encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024,
  })
  const output = (r.stdout || '') + (r.stderr || '')
  if (check && r.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed:\n${output}`)
  return { status: r.status, stdout: r.stdout || '', output }
}

function composeAsync(v, args) {
  return new Promise((resolve) => {
    const child = spawn('docker', ['compose', '-p', v.project, '-f', COMPOSE, ...args], { env: envFor(v) })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (out += c))
    child.on('close', (status) => resolve({ status, out }))
  })
}

function psql(v, { sql, file, variables = {} }) {
  const args = ['exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'bench', '-v', 'ON_ERROR_STOP=1', '-tAq']
  for (const [k, val] of Object.entries(variables)) args.push('-v', `${k}=${val}`)
  args.push(...(sql ? ['-c', sql] : ['-f', file]))
  return compose(v, args).stdout.trim()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitReady(v) {
  for (let i = 0; i < 120; i++) {
    if (compose(v, ['exec', '-T', 'db', 'pg_isready', '-U', 'postgres', '-d', 'bench'], { check: false }).status === 0) {
      try {
        psql(v, { sql: 'SELECT 1' })
        return
      } catch {}
    }
    await sleep(1000)
  }
  throw new Error(`${v.name} did not become ready`)
}

function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle(items, random) {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

const percentile = (sorted, q) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : null
const round = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d)

function workloadPath(name) {
  return existsSync(join(HERE, 'sql', 'workloads', `${name}.sql`)) ? `/lab/workloads/${name}.sql` : `/sql/workloads/${name}.sql`
}

// Shared buffers touched by one claim, from EXPLAIN (ANALYZE, BUFFERS): the top node's hit count
// on the second (warm) pass, and its execution time.
function planStats(text) {
  const passes = text.split(/(?=Update on public\.jobs)/).filter((p) => p.startsWith('Update on'))
  const last = passes.at(-1) ?? ''
  const hit = last.match(/Buffers: shared hit=(\d+)/)
  const time = last.match(/Execution Time: ([\d.]+) ms/)
  return { buffers: hit ? Number(hit[1]) : null, ms: time ? Number(time[1]) : null }
}

async function runOne(v, run, opts, rawDir) {
  const { workload, clients, rep } = run
  const [script, protocol = 'simple'] = workload.split('@')
  const threads = Math.min(clients, opts.maxThreads)
  const perClient = opts.claims / clients
  const id = `${v.name}-${workload.replace('@', '-')}-c${clients}-r${rep}`

  psql(v, { file: '/sql/reseed.sql', variables: { rows: opts.seedRows } })
  const planBefore = psql(v, { file: '/lab/explain.sql' })
  await sleep(1500) // backends flush their statistics when they exit
  const before = JSON.parse(psql(v, { file: '/lab/counters.sql' }))

  const vmLoad = Number(compose(v, ['exec', '-T', 'db', 'cat', '/proc/loadavg']).stdout.split(' ')[0])
  const macLoad = os.loadavg()[0]
  const startedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z')

  const sampler = composeAsync(v, ['exec', '-T', 'db', 'sh', '-c',
    'echo $$ > /tmp/sampler.pid; exec psql -U postgres -d bench -tAq -f /lab/sampler.sql'])
  await sleep(300)
  const bench = await composeAsync(v, ['exec', '-T', 'db', 'pgbench', '-U', 'postgres', '-n',
    '-c', String(clients), '-j', String(threads), '-t', String(perClient),
    '-M', protocol, '-f', workloadPath(script), '-P', '1', '-l', '--log-prefix=/tmp/lat', 'bench'])
  compose(v, ['exec', '-T', 'db', 'sh', '-c', 'kill -INT "$(cat /tmp/sampler.pid)"'], { check: false })
  const samplerOut = (await sampler).out

  writeFileSync(join(rawDir, `${id}.txt`), bench.out)
  writeFileSync(join(rawDir, `${id}-samples.txt`), samplerOut)
  if (bench.status !== 0) throw new Error(`pgbench failed for ${id}:\n${bench.out}`)

  await sleep(1500)
  const after = JSON.parse(psql(v, { file: '/lab/counters.sql' }))
  const doneRows = Number(psql(v, { sql: "SELECT count(*) FROM jobs WHERE status = 'done'" }))
  const planAfter = psql(v, { file: '/lab/explain.sql' })
  writeFileSync(join(rawDir, `${id}-plans.txt`), `-- after reseed\n${planBefore}\n\n-- after the run\n${planAfter}\n`)
  psql(v, { sql: 'TRUNCATE jobs' })
  psql(v, { sql: 'CHECKPOINT' })

  const log = compose(v, ['exec', '-T', 'db', 'sh', '-c', 'cat /tmp/lat.*; rm -f /tmp/lat.*']).stdout
  const latencies = []
  for (const line of log.split('\n')) {
    const parts = line.split(' ')
    if (parts.length >= 3 && /^\d+$/.test(parts[2])) latencies.push(Number(parts[2]))
  }
  latencies.sort((a, b) => a - b)

  const d = Object.fromEntries(Object.keys(after).map((k) => [k, Number(after[k]) - Number(before[k])]))
  const per = (x) => round(x / doneRows)

  // Samples taken while pgbench sessions were connected.
  const samples = samplerOut.split('\n').map((l) => l.trim()).filter((l) => /^\d+\.\d+\|/.test(l)).map((l) => l.split('|'))
    .filter((s) => Number(s[1]) > 0)
  const avg = (i) => (samples.length ? round(samples.reduce((sum, s) => sum + Number(s[i]), 0) / samples.length) : null)
  const eventCounts = {}
  for (const s of samples) for (const e of s[11].split(';').filter(Boolean)) eventCounts[e] = (eventCounts[e] || 0) + 1
  const topWaits = Object.entries(eventCounts).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([e, n]) => `${e}=${round(n / samples.length, 1)}`).join(';')
  const t0 = samples.length ? Number(samples[0][0]) : 0
  const avSamples = samples.filter((s) => Number(s[8]) > 0)
  const deads = samples.map((s) => Number(s[10])).filter(Number.isFinite)

  const tps = Number(bench.out.match(/tps = ([\d.]+) \(without initial connection time\)/)?.[1])
  const tx = Number(bench.out.match(/number of transactions actually processed: (\d+)/)?.[1])
  const perSecond = [...bench.out.matchAll(/progress: [\d.]+ s, ([\d.]+) tps/g)].map((m) => Number(m[1])).slice(1, -1)
  const quarter = Math.max(1, Math.floor(perSecond.length / 4))
  const mean = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null)
  const ms = (us) => (us == null ? null : Math.round(us) / 1000)
  const pb = planStats(planBefore)
  const pa = planStats(planAfter)

  return {
    started_at: startedAt, variant: v.name, pg_version: v.serverVersion, arch: v.arch, data_checksums: v.dataChecksums,
    io_method: v.ioMethod, workload, clients, threads, rep, seed_rows: opts.seedRows, claims_target: opts.claims,
    tx_processed: tx, tx_failed: Number(bench.out.match(/number of failed transactions: (\d+)/)?.[1] ?? 0),
    done_rows: doneRows, elapsed_s: round(tx / tps, 2), tps: round(tps, 0),
    claims_per_s: Math.round(tps * (doneRows / tx)),
    lat_avg_ms: Number(bench.out.match(/latency average = ([\d.]+) ms/)?.[1]),
    p50_ms: ms(percentile(latencies, 0.5)), p95_ms: ms(percentile(latencies, 0.95)),
    p99_ms: ms(percentile(latencies, 0.99)), max_ms: ms(latencies.at(-1)),
    tps_first_quarter: mean(perSecond.slice(0, quarter)), tps_last_quarter: mean(perSecond.slice(-quarter)),
    buffers_per_claim: per(d.client_hits), heap_hits_per_claim: per(d.heap_blks_hit),
    queue_idx_hits_per_claim: per(d.queue_idx_blks_hit), pkey_idx_hits_per_claim: per(d.pkey_idx_blks_hit),
    idx_tup_read_per_claim: per(d.queue_idx_tup_read), idx_tup_fetch_per_claim: per(d.queue_idx_tup_fetch),
    wal_records_per_claim: per(d.wal_records), wal_fpi_per_1000_claims: round((d.wal_fpi / doneRows) * 1000, 1),
    wal_bytes_per_claim: Math.round(d.wal_bytes / doneRows), wal_buffers_full: d.wal_buffers_full,
    client_reads: d.client_reads, client_writes: d.client_writes,
    hot_update_pct: d.n_tup_upd ? round((d.n_tup_hot_upd / d.n_tup_upd) * 100, 1) : null,
    autovacuum_runs: d.autovacuum_count, autovacuum_hits: d.av_hits,
    av_first_s: avSamples.length ? round(Number(avSamples[0][0]) - t0, 1) : '',
    av_seconds: round(avSamples.length * 0.25, 1), dead_end: Number(after.n_dead_tup),
    dead_max: deads.length ? Math.max(...deads) : '', checkpoints: d.checkpoints,
    avg_active: avg(2), avg_on_cpu: avg(3), avg_lock_wait: avg(4), avg_lwlock_wait: avg(5), avg_io_wait: avg(6),
    avg_ipc_wait: avg(7), top_waits: topWaits, samples: samples.length,
    plan_before_buffers: pb.buffers, plan_after_buffers: pa.buffers, plan_after_ms: pa.ms,
    mac_load1: round(macLoad), vm_load1: vmLoad,
  }
}

function readDone(csvPath) {
  const done = new Set()
  if (!existsSync(csvPath)) return done
  const [header, ...lines] = readFileSync(csvPath, 'utf8').trim().split('\n')
  const cols = header.split(',')
  for (const line of lines) {
    const row = Object.fromEntries(line.split(',').map((value, i) => [cols[i], value]))
    done.add(`${row.variant}|${row.workload}|${row.clients}|${row.rep}`)
  }
  return done
}

const sh = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).stdout?.trim() ?? ''

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const outDir = join(HERE, 'results', opts.tag)
  const rawDir = join(outDir, 'raw')
  mkdirSync(rawDir, { recursive: true })
  const csvPath = join(outDir, 'runs.csv')
  const done = readDone(csvPath)

  const envPath = join(outDir, 'environment.json')
  const environment = existsSync(envPath) ? JSON.parse(readFileSync(envPath, 'utf8')) : {}
  environment.host ??= {
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    os: process.platform === 'darwin' ? `macOS ${sh('sw_vers', ['-productVersion'])}` : os.version(),
    cpu: os.cpus()[0]?.model, cpu_count: os.cpus().length, memory_gb: Math.round(os.totalmem() / 1024 ** 3),
    node: process.version,
    docker: sh('docker', ['info', '--format', '{{.ServerVersion}} | VM cpus {{.NCPU}} | VM mem {{.MemTotal}} | {{.OperatingSystem}} | kernel {{.KernelVersion}}']),
  }
  environment.variants ??= {}
  const { tag, ...matrix } = opts
  environment.matrix = matrix

  const variants = opts.variants.map(makeVariant)
  try {
    for (const v of variants) {
      compose(v, ['up', '-d', '--pull', 'missing', '--wait'])
      await waitReady(v)
      psql(v, { file: '/sql/setup.sql' })
      v.serverVersion = psql(v, { sql: 'SHOW server_version' })
      v.arch = compose(v, ['exec', '-T', 'db', 'uname', '-m']).stdout.trim()
      v.dataChecksums = psql(v, { sql: 'SHOW data_checksums' })
      v.ioMethod = psql(v, { sql: "SELECT coalesce((SELECT setting FROM pg_settings WHERE name = 'io_method'), '-')" })
      const settings = psql(v, {
        sql: 'SELECT name, current_setting(name) FROM pg_settings WHERE name IN ' +
          "('shared_buffers','max_connections','max_wal_size','checkpoint_timeout','synchronous_commit','fsync'," +
          "'wal_level','autovacuum','data_checksums','wal_log_hints','full_page_writes','io_method','io_workers'," +
          "'effective_io_concurrency','maintenance_io_concurrency','enable_self_join_elimination'," +
          "'enable_distinct_reordering','vacuum_max_eager_freeze_failure_rate') ORDER BY name",
      })
      environment.variants[v.name] = {
        image: v.image,
        platform: v.platform,
        arch_in_container: v.arch,
        image_digest: sh('docker', ['image', 'inspect', v.image, '--format', '{{index .RepoDigests 0}}']),
        server_version: v.serverVersion,
        initdb_args: v.initdbArgs || '(version default)',
        extra_settings: v.pgExtra || '(none)',
        seccomp: v.seccomp,
        settings: Object.fromEntries(settings.split('\n').map((l) => l.split('|'))),
      }
      console.log(`${v.name}: ${v.serverVersion} ${v.arch}, checksums=${v.dataChecksums}, io_method=${v.ioMethod}` +
        (v.pgExtra ? `, ${v.pgExtra}` : '') + (v.seccomp !== 'builtin' ? `, seccomp=${v.seccomp}` : ''))
    }
    writeFileSync(envPath, JSON.stringify(environment, null, 2) + '\n')

    // Blocks: one client count and workload, every variant once, rotating the order.
    const random = seededRandom(opts.seed)
    const plan = []
    let block = 0
    for (let rep = 1; rep <= opts.reps; rep++) {
      for (const clients of shuffle(opts.clients, random)) {
        for (const workload of shuffle(opts.workloads, random)) {
          const k = block++ % variants.length
          for (const v of [...variants.slice(k), ...variants.slice(0, k)]) plan.push({ v, workload, clients, rep })
        }
      }
    }
    const todo = plan.filter((p) => !done.has(`${p.v.name}|${p.workload}|${p.clients}|${p.rep}`))
    console.log(`${todo.length} runs to go`)

    for (const [i, run] of todo.entries()) {
      const row = await runOne(run.v, run, opts, rawDir)
      if (!existsSync(csvPath)) appendFileSync(csvPath, FIELDS.join(',') + '\n')
      appendFileSync(csvPath, FIELDS.map((f) => row[f] ?? '').join(',') + '\n')
      console.log(`[${i + 1}/${todo.length}] ${run.v.name.padEnd(18)} ${run.workload} c=${String(run.clients).padEnd(3)} ` +
        `rep=${run.rep} claims/s=${row.claims_per_s} p95=${row.p95_ms}ms buf/claim=${row.buffers_per_claim} ` +
        `wal_fpi/1k=${row.wal_fpi_per_1000_claims} cpu=${row.avg_on_cpu} lw=${row.avg_lwlock_wait} ` +
        `av=${row.autovacuum_runs} load=${row.vm_load1} waits=${row.top_waits || '-'}`)
    }
  } finally {
    for (const v of variants) compose(v, ['down', '-v'], { check: false })
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
