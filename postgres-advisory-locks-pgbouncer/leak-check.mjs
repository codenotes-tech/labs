// Runs right after a transaction-pooling session-lock cell (see `node run.mjs --leak-check`):
// is the leaked lock still held after every client has been gone for WAIT_S seconds, and who
// gets it next? Five fresh clients connect through PgBouncer (tx4), one after another, and try
// the lock once each; a direct connection tries it too. Prints one JSON object.

import pg from 'pg'

const WAIT_S = Number(process.argv[2] ?? 30)
const key = 42
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const conn = (host, port, database, application_name) => ({ host, port, database, user: 'postgres', password: 'bench', application_name })

const observer = new pg.Client(conn('db', 5432, 'bench', 'observer'))
await observer.connect()
const held = async () =>
  (
    await observer.query(
      `SELECT l.pid, a.application_name, a.state, a.state_change, l.granted
         FROM pg_locks l LEFT JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'advisory' AND l.objid = $1`,
      [key]
    )
  ).rows

const atStart = await held()
await sleep(WAIT_S * 1000)
const afterWait = await held()

const tries = []
for (let i = 0; i < 5; i++) {
  const c = new pg.Client(conn('pgbouncer', 6432, 'tx4', 'fresh-client'))
  await c.connect()
  const r = (await c.query('SELECT pg_try_advisory_lock($1) AS got, pg_backend_pid() AS pid', [key])).rows[0]
  tries.push({ via: 'pgbouncer tx4', ...r })
  await c.end() // no unlock: a fresh deploy's worker that crashed, or simply moved on
}
const d = new pg.Client(conn('db', 5432, 'bench', 'fresh-direct'))
await d.connect()
tries.push({ via: 'direct', ...(await d.query('SELECT pg_try_advisory_lock($1) AS got, pg_backend_pid() AS pid', [key])).rows[0] })
await d.end()

const atEnd = await held()
await observer.end()
console.log(JSON.stringify({ waitS: WAIT_S, atStart, afterWait, tries, atEnd }))
