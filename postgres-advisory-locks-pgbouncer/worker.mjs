// Runs one cell of the matrix and prints one JSON object to stdout.
//
// A cell is a connection path (direct, or a PgBouncer pool) and a lock pattern. N workers,
// each with its own client connection, compete for one advisory-lock key, as in a one-winner
// checkout ("only one worker may process order 42 at a time"). A worker that believes it holds
// the lock does HOLD_MS of client-side work (a sleep, standing in for an API call), then
// releases it.
//
// Ground truth is exact and independent of the database: all workers run in this one Node
// process, so `holders` counts the workers that currently believe they hold the lock. Every
// acquisition that starts while another worker is inside is a double winner.
//
// Usage: node worker.mjs '{"path":"tx4","lock":"session-try","workers":16,"durationS":15,"holdMs":5}'

import pg from 'pg'

const cell = JSON.parse(process.argv[2])
const { path, lock, workers = 16, durationS = 15, holdMs = 5, key = 42 } = cell

const TARGETS = {
  direct: { host: 'db', port: 5432, database: 'bench' },
  session16: { host: 'pgbouncer', port: 6432, database: 'session16' },
  tx4: { host: 'pgbouncer', port: 6432, database: 'tx4' },
  tx16: { host: 'pgbouncer', port: 6432, database: 'tx16' },
  stmt4: { host: 'pgbouncer', port: 6432, database: 'stmt4' },
  tx4reset: { host: 'pgbouncer_reset', port: 6432, database: 'tx4reset' },
}
const target = { ...TARGETS[path], user: 'postgres', password: 'bench', application_name: `w-${path}` }
if (!TARGETS[path]) throw new Error(`unknown path ${path}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const backoff = () => sleep(Math.random() * 2)

const stats = {
  attempts: 0,
  acquired: 0,
  lost: 0, // try-lock returned false
  overlapAcquisitions: 0, // acquired while another worker was already inside
  maxHolders: 0,
  unlockTrue: 0,
  unlockFalse: 0, // pg_advisory_unlock returned false: this server connection held no such lock
  unlockOnOtherBackend: 0, // the unlock ran on a different server connection than the lock
  unlockTrueOnOtherBackend: 0, // ...and still returned true: it released a lock another client relied on
  lockTimeouts: 0, // SQLSTATE 55P03 from a blocking lock (lock_timeout = 3s)
  errors: {},
  notices: {},
  reconnects: 0,
  acquireWaitMs: [], // blocking variants: time from the lock call to the grant
  lockBackends: {}, // server backend pid -> acquisitions
}
let holders = 0

function enter(pid) {
  if (holders > 0) stats.overlapAcquisitions++
  holders++
  stats.maxHolders = Math.max(stats.maxHolders, holders)
  stats.acquired++
  stats.lockBackends[pid] = (stats.lockBackends[pid] ?? 0) + 1
}
const leave = () => holders--

function countError(err) {
  const k = `${err.code ?? 'no-code'}: ${String(err.message).slice(0, 120)}`
  stats.errors[k] = (stats.errors[k] ?? 0) + 1
}

async function connect() {
  for (let i = 0; ; i++) {
    const c = new pg.Client(target)
    c.on('notice', (n) => {
      const k = `${n.severity}: ${n.message}`
      stats.notices[k] = (stats.notices[k] ?? 0) + 1
    })
    c.on('error', () => {}) // a broken connection surfaces on the next query
    try {
      await c.connect()
      return c
    } catch (err) {
      if (i >= 50) throw err
      await sleep(100)
    }
  }
}

const one = async (c, sql) => (await c.query(sql, [key])).rows[0]

async function releaseSession(c, lockPid) {
  const u = await one(c, 'SELECT pg_advisory_unlock($1) AS ok, pg_backend_pid() AS pid')
  if (u.ok) stats.unlockTrue++
  else stats.unlockFalse++
  if (u.pid !== lockPid) {
    stats.unlockOnOtherBackend++
    if (u.ok) stats.unlockTrueOnOtherBackend++
  }
}

const PATTERNS = {
  // Session-level try-lock: lock, work, unlock, each as its own statement.
  async 'session-try'(c) {
    const r = await one(c, 'SELECT pg_try_advisory_lock($1) AS got, pg_backend_pid() AS pid')
    if (!r.got) return void stats.lost++
    enter(r.pid)
    await sleep(holdMs)
    leave()
    await releaseSession(c, r.pid)
  },
  // Session-level blocking lock: waits for the lock (bounded by lock_timeout).
  async 'session-block'(c) {
    const t0 = performance.now()
    const r = await one(c, 'SELECT pg_advisory_lock($1), pg_backend_pid() AS pid')
    stats.acquireWaitMs.push(performance.now() - t0)
    enter(r.pid)
    await sleep(holdMs)
    leave()
    await releaseSession(c, r.pid)
  },
  // Transaction-level try-lock: the work happens inside the transaction; COMMIT releases it.
  async 'xact-try'(c) {
    await c.query('BEGIN')
    try {
      const r = await one(c, 'SELECT pg_try_advisory_xact_lock($1) AS got, pg_backend_pid() AS pid')
      if (!r.got) stats.lost++
      else {
        enter(r.pid)
        await sleep(holdMs)
        leave()
      }
      await c.query('COMMIT')
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {})
      throw err
    }
  },
  // Transaction-level blocking lock.
  async 'xact-block'(c) {
    await c.query('BEGIN')
    try {
      const t0 = performance.now()
      const r = await one(c, 'SELECT pg_advisory_xact_lock($1), pg_backend_pid() AS pid')
      stats.acquireWaitMs.push(performance.now() - t0)
      enter(r.pid)
      await sleep(holdMs)
      leave()
      await c.query('COMMIT')
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {})
      throw err
    }
  },
  // The common mistake: a transaction-level lock taken outside an explicit transaction.
  // The statement is its own transaction, so the lock is released before the work starts.
  async 'xact-autocommit'(c) {
    const r = await one(c, 'SELECT pg_try_advisory_xact_lock($1) AS got, pg_backend_pid() AS pid')
    if (!r.got) return void stats.lost++
    enter(r.pid)
    await sleep(holdMs)
    leave()
  },
}
const pattern = PATTERNS[lock]
if (!pattern) throw new Error(`unknown lock pattern ${lock}`)

// Observer: a direct connection that never takes part, used to read pg_locks.
const observer = new pg.Client({ host: 'db', port: 5432, database: 'bench', user: 'postgres', password: 'bench', application_name: 'observer' })
await observer.connect()
const advisoryLocks = async () =>
  (
    await observer.query(
      `SELECT l.pid, a.application_name, a.state, l.granted
         FROM pg_locks l LEFT JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'advisory' AND l.objid = $1
        ORDER BY l.pid`,
      [key]
    )
  ).rows

const before = await advisoryLocks()
if (before.length) throw new Error(`advisory locks already held before the run: ${JSON.stringify(before)}`)

const clients = []
for (let i = 0; i < workers; i++) clients.push(await connect())

const deadline = Date.now() + durationS * 1000
const startedAt = new Date().toISOString()
const t0 = performance.now()

async function workerLoop(i) {
  while (Date.now() < deadline) {
    stats.attempts++
    try {
      await pattern(clients[i])
    } catch (err) {
      // Errors come from a lock, unlock, or COMMIT call, never from inside the held section,
      // so `holders` is already correct here.
      if (err.code === '55P03') stats.lockTimeouts++
      else countError(err)
      // PgBouncer may close the client connection on a protocol violation (for example
      // BEGIN in statement mode); reconnect so the worker keeps going. Server errors carry a
      // five-character SQLSTATE (no SQLSTATE class starts with E); socket errors (ECONNRESET,
      // EPIPE) and closed clients do not.
      const sqlstate = /^[0-9A-DF-Z][0-9A-Z]{4}$/.test(err.code ?? '') ? err.code : null
      if (!sqlstate || sqlstate.startsWith('08') || sqlstate === '57P01') {
        await clients[i].end().catch(() => {})
        clients[i] = await connect()
        stats.reconnects++
      }
    }
    await backoff()
  }
}
await Promise.all(clients.map((_, i) => workerLoop(i)))
const elapsedS = (performance.now() - t0) / 1000

// Locks still held right after the last worker finished, with every client still connected.
const leakedWhileConnected = await advisoryLocks()
for (const c of clients) await c.end().catch(() => {})
await sleep(1500)
// ...and after every client disconnected (session pooling resets the server connection then).
const leakedAfterDisconnect = await advisoryLocks()
await observer.end()

const pct = (xs, p) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10
}
const { acquireWaitMs, ...rest } = stats
console.log(
  JSON.stringify({
    cell: { path, lock, workers, durationS, holdMs, key },
    startedAt,
    elapsedS: Math.round(elapsedS * 100) / 100,
    ...rest,
    serverBackendsThatGranted: Object.keys(stats.lockBackends).length,
    acquireWait: { n: acquireWaitMs.length, p50: pct(acquireWaitMs, 50), p95: pct(acquireWaitMs, 95), max: pct(acquireWaitMs, 100) },
    leakedWhileConnected,
    leakedAfterDisconnect,
  })
)
