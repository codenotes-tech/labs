# Advisory locks through PgBouncer: which pool modes keep one winner?

**Question:** a common way to make sure only one worker processes something at a time ("only one worker may check out order 42") is a PostgreSQL advisory lock. Many applications reach PostgreSQL through PgBouncer. Do advisory locks still give exactly one winner through each PgBouncer pool mode, and which combinations of pool mode and lock function give two winners at once, leave a lock held after every client has gone, or make the unlock fail?

The question came from an X thread on 2026-12-07 about one-winner checkout with advisory locks.

Article: [Session Advisory Locks Break Under PgBouncer Transaction Pooling](https://codenotes.tech/blog/postgresql-advisory-locks-pgbouncer-transaction-pooling)

## Findings (December 2026)

105 runs: 30 cells at 16 workers and a 1-to-32-worker sweep, 3 interleaved repeats each, 15 s per run ([`results/summary.md`](results/summary.md)). Every cell gave the same verdict in all three repeats: either zero double winners, or 41 to 100% of all grants.

| 16 workers, one key | Direct | Session pooling | Transaction pooling, pool 4 | Transaction pooling, pool 16 | Statement pooling | Transaction pooling + reset always |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Session try-lock (`pg_try_advisory_lock` + unlock) | 0 | 0 | **99.7%** | **93%** | **99.7%** | **100%** |
| Session blocking lock (`pg_advisory_lock` + unlock) | 0 | 0 | **93%** | **5%** + 75 timeouts | **93%** | **94%** |
| Transaction lock in `BEGIN … COMMIT` (try or blocking) | 0 | 0 | 0 | 0 | rejected | 0 |
| Transaction lock without `BEGIN` | **97%** | **98%** | **98%** | **98%** | **97%** | **97%** |

Share of grants that were double winners, median of 3 runs; "rejected" means PgBouncer refused `BEGIN`.

![Share of grants that went to a second winner, by connection path](results/charts/pool-modes.svg)

- **Session-level advisory locks do not survive transaction pooling.** Through a pool of 4 server connections, 99.7 to 99.8% of grants went to a worker while another worker still believed it held the lock, and in the worst run all 16 workers held it at once. 75% of unlocks returned `false` with `WARNING: you don't own a lock of type ExclusiveLock`, and every run left the lock held after every client had disconnected. PgBouncer's [feature map](https://www.pgbouncer.org/features.html) marks session-level advisory locks as "Never" for transaction pooling; this is what "Never" looks like.
- **The mechanism:** the lock belongs to the server connection, not to the client. While the winner does its 5 ms of work outside the database, PgBouncer hands that server connection to other clients, and PostgreSQL grants a lock again to a session that already holds it (["additional requests by it will always succeed"](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)). In all 33 session-lock runs through transaction or statement pooling, every grant came from one server connection: the one that took the lock first. The winner's unlock lands on whichever connection PgBouncer picks next, usually another one, so it returns `false` and the lock count on the first connection never reaches zero.
- **More server connections do not fix it.** With a pool of 16 for 16 clients, try-locks still gave 93% double winners. Blocking locks gave fewer double winners (5%) for a different reason: every other server connection spent the whole run waiting. There were 75 lock timeouts in each of the three runs, which is what the 15 other connections produce if each one waits out the 3-second `lock_timeout` five times in 15 seconds (timeouts are not recorded per connection), while the connection holding the lock kept granting it. The pool of 4 fits the same pattern: 15 timeouts per run, 5 for each of the 3 other connections.
- **A single worker hides the bug.** The sweep, session try-locks through the pool of 4: 1 worker, 0 double winners and no leak; 2 workers, 42% double winners; 4, 86%; 8, 97%; 16 and 32, about 100%. Every run with two or more workers leaked the lock. A test with one worker passes.

  ![Double winners by worker count, session try-locks through transaction pooling](results/charts/worker-sweep.svg)

- **A leaked lock blocks everyone else.** After a 5-second run, the lock stayed on an idle server connection for 30 seconds with no client connected ([`results/leak-check.json`](results/leak-check.json)). Five fresh clients through PgBouncer were routed to a different server connection (PgBouncer reuses the most recently released one first) and all five failed to take it; so did a direct connection. One winner becomes zero winners until PgBouncer closes that server connection (`server_idle_timeout` defaults to 600 s; not measured here).
- **`server_reset_query_always = 1` trades leaks for no protection at all.** PgBouncer then runs `DISCARD ALL` after every transaction, which [includes `pg_advisory_unlock_all()`](https://www.postgresql.org/docs/current/sql-discard.html): no run leaked, but the lock is released right after the statement that took it, so 100% of try-lock grants were double winners and every unlock returned `false`.
- **Statement pooling** behaves like transaction pooling for session locks, and refuses transaction-level locks entirely: `BEGIN` gets `FATAL: transaction blocks not allowed in statement pooling mode` (SQLSTATE `08P01`), and PgBouncer closes the client connection (its log shows both the client and the server connection closing).
- **Transaction-level locks inside `BEGIN … COMMIT` held in every mode that allows transactions:** 0 double winners in all 30 runs (direct, session pooling, transaction pooling with pools of 4 and 16, and with reset always), try and blocking. The transaction pins one server connection from `BEGIN` to `COMMIT`, and the lock ends with it.
- **A transaction-level lock without `BEGIN` protects nothing, even direct to PostgreSQL:** the statement is its own transaction, so the lock is gone before the work starts. 97 to 98% double winners, all 16 workers at once, in every path.
- **Session pooling** behaved exactly like a direct connection for every pattern: each client keeps one server connection for its whole session.

What this does not cover:

- **The cost of holding a transaction open during the work.** With transaction-level locks, each winner holds a server connection for the whole critical section; this matrix measures correctness, not what that does to other traffic sharing a small pool.
- **Other poolers** (pgcat, Supavisor, RDS Proxy, Odyssey) and PgBouncer's peering or multi-host setups.
- **How long a leaked lock really lasts** in a busy pool, where the holding connection may be reused before `server_idle_timeout` closes it.

## Setup

- **PostgreSQL 18.7**, the official image pinned by its arm64 manifest digest (the same image as [`../postgres-17-vs-18-queue-claims`](../postgres-17-vs-18-queue-claims)), with `max_connections = 200` and, on the database, `lock_timeout = 3s` and `statement_timeout = 15s` ([`sql/init.sql`](sql/init.sql)) so a blocking lock that can never be granted fails instead of hanging the run.
- **PgBouncer 1.26.2** from the PGDG apt repository, built on the same PostgreSQL image ([`pgbouncer/Dockerfile`](pgbouncer/Dockerfile)). One process serves four logical databases, one per pool mode ([`pgbouncer/pgbouncer.ini`](pgbouncer/pgbouncer.ini)): session pooling with a pool of 16, transaction pooling with pools of 4 and 16, and statement pooling with a pool of 4. A second process runs transaction pooling with `server_reset_query_always = 1` ([`pgbouncer/pgbouncer-reset-always.ini`](pgbouncer/pgbouncer-reset-always.ini)). Everything else is at PgBouncer's defaults: `server_reset_query = DISCARD ALL`, which runs only when a session-mode client leaves; `server_round_robin = 0`, which reuses the most recently released server connection first.
- **Runner:** Node 24.16.0 and `pg` 8.23.1 ([`worker.mjs`](worker.mjs)), in a container on the same Docker network.
- Docker Desktop on an Apple M1 Pro; every container runs native arm64 (checked with `uname -m` and `SELECT version()`, recorded in [`results/environment.json`](results/environment.json)).

## What is measured

Each run is one **cell**: a connection path and a lock pattern. 16 workers (1 to 32 in the sweep), each with its own client connection, compete for one advisory-lock key for 15 seconds. A worker that believes it holds the lock does 5 ms of client-side work (a sleep, standing in for an API call), then releases it, and tries again after a random 0 to 2 ms pause.

Lock patterns:

| Pattern | Calls |
| --- | --- |
| `session-try` | `SELECT pg_try_advisory_lock(42)`, work, `SELECT pg_advisory_unlock(42)` |
| `session-block` | `SELECT pg_advisory_lock(42)` (waits, bounded by `lock_timeout`), work, `SELECT pg_advisory_unlock(42)` |
| `xact-try` | `BEGIN`, `SELECT pg_try_advisory_xact_lock(42)`, work, `COMMIT` |
| `xact-block` | `BEGIN`, `SELECT pg_advisory_xact_lock(42)`, work, `COMMIT` |
| `xact-autocommit` | `SELECT pg_try_advisory_xact_lock(42)` with no `BEGIN`, then work: the lock ends with the statement |

Paths: direct to PostgreSQL, and the five PgBouncer pools above.

Per run, the runner records:

- **double winners:** acquisitions that started while another worker still believed it held the lock. All workers run in one Node process and count holders in memory, so this is exact and does not depend on the database.
- **most holders at once**, grants, and try-lock attempts that lost.
- **which server connection** granted every lock and ran every unlock (`pg_backend_pid()` in the same statement), and how many unlocks returned `false` (PostgreSQL also sends `WARNING: you don't own a lock of type ExclusiveLock`).
- **leaked locks:** advisory locks still held in `pg_locks` right after the last worker finished, and again 1.5 s after every client disconnected, read over a separate direct connection.
- **lock timeouts** (SQLSTATE `55P03`), other errors, and client reconnects (PgBouncer closes the client connection on some errors).

## Design choices

- **Exact ground truth.** Double winners come from the runner's own holder count, not from the database's view of who holds the lock.
- **Work outside the database.** The 5 ms of work is a client-side sleep, not `pg_sleep`, because a real critical section usually calls something else (a payment provider, a file store) while holding the lock. In transaction pooling, that is exactly when PgBouncer hands the server connection to another client.
- **Clean state per run.** Before every run, [`run.mjs`](run.mjs) restarts both PgBouncer processes, terminates every client backend, and checks that `pg_locks` holds no advisory lock. The worker refuses to start if one is still held.
- **Interleaved repeats.** Each repeat runs every cell once, in an order rotated from the previous repeat. 3 repeats per cell.
- **One key, worst case.** All workers want the same key, as in a single hot checkout.

## Rerun it

```bash
docker compose build && docker compose --profile run build runner
node run.mjs            # full matrix, about 35 minutes; skips cells that already have results
node analyze.mjs        # results/summary.md, results/summary.json, and the charts in results/charts/
node run.mjs --leak-check   # results/leak-check.json: does a leaked lock outlive its clients?
node run.mjs --smoke    # 8 cells for 3 seconds each, into results/smoke/
```

`run.mjs` needs Node 18 or later on the host and Docker Compose. Raw results are one JSON file per run in [`results/raw/`](results/raw/).
