# PostgreSQL 17 vs 18 queue claims: finding the November "PostgreSQL 18 is slower" gap

**Question:** in our November queue benchmark ([`../postgres-queue-claim-locks`](../postgres-queue-claim-locks)), PostgreSQL 18 claimed 18 to 46% fewer jobs per second than 17 with `FOR UPDATE SKIP LOCKED` at 8 to 64 workers, and data checksums and `io_method` did not explain it. Why?

A reader asked for the comparison at equal churn, with plans, vacuum timing, buffers per claim, and wait events. This folder does that, using the original queue table, claim functions, and reseed script.

Article: [PostgreSQL 18 vs 17: Our 46% Slowdown Was Docker Emulation](https://codenotes.tech/blog/postgresql-18-vs-17-docker-emulation)

## Findings (December 2026)

**The November gap was x86 emulation, not PostgreSQL 18.** The PostgreSQL 18 container in November ran an amd64 image (18.3, built March 2026) under Rosetta 2 on an Apple M1 Pro; PostgreSQL 15, 16, and 17 ran native arm64 images. An old amd64 `postgres:18` image was already in the local Docker cache, and the harness started containers with `--pull missing`, which reuses whatever is cached. The November records saved `server_version`, which does not show the architecture; `SELECT version()` would have said `x86_64-pc-linux-gnu`.

Native images, equal churn (192,000 claims per run, medians of 3 interleaved runs, [`results/arch/summary.md`](results/arch/summary.md)):

| Claims per second | 1 worker | 8 | 32 | 64 |
| --- | ---: | ---: | ---: | ---: |
| 17.12, native arm64 | 2,482 | 11,684 | 13,098 | 9,345 |
| 18.7, native arm64 | 2,697 | 12,468 | 13,551 | 9,513 |
| 18.3, native arm64 | 2,796 | 12,340 | 13,777 | 9,607 |
| 17.12, amd64 under emulation | 2,127 | 7,331 | 6,202 | 4,573 |
| 18.3, amd64 under emulation (November's image) | 2,631 | 8,929 | 7,181 | 4,775 |

![SKIP LOCKED claims per second, native vs emulated images](results/arch/charts/headline.svg)

- **Natively, PostgreSQL 18 is not slower.** Against 17.12 in the same block, 18.7 claimed 11% more at 1 worker and 4 to 7% more at 8 to 64 workers; 18.3 behaves the same, so no later 18.x release fixed anything.
- **Emulation costs both versions alike, and more with every worker:** 17.12 loses 13% at 1 worker and 37 to 53% at 8 to 64 workers. November's emulated 18.3 against native 17.12 reproduces the published gap: −23%, −45%, −49% at 8, 32, 64 workers (November: −18% to −46%).
- **Why the gap grows with workers:** with one worker each claim mostly waits for its commit to reach disk (`IO:WalSync`), which runs in the kernel at native speed. With more workers, commits share flushes and the claim's own work (walking about 370 queue-index pages of dead entries) and buffer locking become the bottleneck; one claim takes 1.2 to 1.4 ms under emulation against 0.4 to 0.7 ms natively. Under emulation `LWLock:BufferContent` becomes the top wait at 32 workers, which is the November "PostgreSQL 18 waits on buffer content locks" observation.
- **Plans are identical** on 17 and 18 ([`results/arch/raw/*-plans.txt`](results/arch/raw/)): CTE, index scan on `jobs_runnable_idx`, `LockRows`, nested loop to the primary key. After 192,000 claims, finding the next job reads 739 queue-index buffers on every image.
- **Work per claim is the same** apart from two things: PostgreSQL 18 writes 2 to 7% more WAL per claim and 39% more full-page images (14.0 against 10.1 per 1,000 claims), consistent with data checksums, now on by default; and it touches fewer heap and primary-key pages when the claim runs through the SQL function (next point).
- **Vacuum timing cannot explain anything here:** autovacuum processed `jobs` in 0 of 72 runs (192,000 dead rows stays under the 200,050-row trigger for a 1,000,000-row table).

**PostgreSQL 18's small lead comes from SQL-function plan caching** ([`results/direct/summary.md`](results/direct/summary.md), 96,000 claims per run). The benchmark claims through `claim_skip_locked()`, a `LANGUAGE sql` function. PostgreSQL 17 plans its body on every call; PostgreSQL 18 caches the plan ("Improve SQL-language function plan caching", [PostgreSQL 18 release notes](https://www.postgresql.org/docs/18/release-18.html#RELEASE-18-OPTIMIZER)). Sending the same statement directly removes the difference:

| PostgreSQL 18 vs 17, native | 1 worker | 8 | 32 |
| --- | ---: | ---: | ---: |
| Claim through the SQL function | +13% | +7% | +1% |
| Same statement sent directly (planned every call on both) | +1% | −2% | +1% |
| Same statement prepared (`pgbench -M prepared`, plan cached on both) | +2% | +1% | −1% |

Through the function, PostgreSQL 17 shows the per-claim buffer profile of the directly sent statement (12 primary-key and 10 heap pages per claim) and 18 the profile of the prepared one (6 and 6). On 17, a prepared statement claimed 21% more jobs per second than the function at 1 worker (4,001 against 3,308) and 10% more at 8 workers; at 32 workers WAL writes limit every variant to about 15,600.

Not rerun yet: the 150-second runs on a 5,000,000-job queue (default vs tuned autovacuum) on native images. [`long-run.mjs`](long-run.mjs) is ready, but the first attempt stopped when the Docker VM ran out of disk during the reseed. The PostgreSQL 18 long-run numbers in the November article came from the emulated image; the PostgreSQL 17 ones were native.

Not retested natively: data checksums and `io_method` on their own. With both at their PostgreSQL 18 defaults, the directly sent statement runs within 2% of PostgreSQL 17, so neither costs measurable throughput in this workload; checksums show up only as the extra WAL above.

## What is measured

Every run claims the same number of jobs with `FOR UPDATE SKIP LOCKED` (`pgbench -t`, split evenly across workers), so every variant leaves the same number of dead tuples behind. Per run, [`run.mjs`](run.mjs) records:

- **claims per second**: claimed rows divided by pgbench's run time (excluding connection setup).
- **latency**: p50, p95, p99, and max from pgbench's per-transaction log.
- **work per claim** from PostgreSQL's own counters, before and after the run ([`sql/counters.sql`](sql/counters.sql)): shared buffer hits by client backends (`pg_stat_io`), split into heap, queue index, and primary key (`pg_statio_*`); queue-index entries read; WAL records, full-page images, and bytes (`pg_stat_wal`); HOT updates; autovacuum runs on `jobs`.
- **what sessions are doing**, sampled every 0.25 s ([`sql/sampler.sql`](sql/sampler.sql)): on CPU, waiting on heavyweight locks, LWLocks, I/O, or IPC, the exact wait events, autovacuum workers on `jobs` and their phase, and dead tuples.
- **plans**: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, SETTINGS)` of one claim right after reseeding and again after the run, inside a rolled-back transaction ([`sql/explain.sql`](sql/explain.sql)).
- **host load**: the Docker VM's 1-minute load average and the Mac's before every run.

## Design choices

- **Exact images.** Every variant runs an official `postgres` image pinned by its per-platform manifest digest (see `IMAGES` in [`run.mjs`](run.mjs)); `environment.json` records the digest, `server_version`, and the architecture reported inside the container (`uname -m`).
- **Same settings.** Same command line for every version ([`docker-compose.yml`](docker-compose.yml)): `shared_buffers=1GB`, `max_connections=200`, `max_wal_size=8GB`, `checkpoint_timeout=30min`; durability at defaults. [`settings-diff.mjs`](settings-diff.mjs) diffs `SHOW ALL` between the versions ([`results/settings/diff.md`](results/settings/diff.md)).
- **Interleaved runs.** Runs execute in blocks: one worker count, every variant once, with the variant order rotating from block to block. Each run is compared with the reference run from its own block.
- **Quiet idle containers.** After each run the queue is truncated and checkpointed, so an idle container has no dead tuples to vacuum and no dirty pages to flush while another variant runs.
- **One change at a time** for the PostgreSQL 18 controls: one setting per variant, everything else identical.

## Run it

Requires Docker with the compose plugin and Node.js 18 or newer. No npm packages.

```bash
node settings-diff.mjs
node run.mjs --tag arch --variant pg17=17.12-arm64 --variant pg18=18.7-arm64 --variant pg18.3=18.3-arm64 \
  --variant pg17-amd64=17.12-amd64 --variant pg18-amd64=18.7-amd64 --variant pg18.3-amd64=18.3-amd64 \
  --clients 1 8 32 64 --reps 3 --claims 192000
node analyze.mjs arch
```

Follow-ups:

```bash
# Claim through the SQL function vs the same statement sent directly, simple and prepared protocol
node run.mjs --tag direct --variant pg17=17.12-arm64 --variant pg18=18.7-arm64 \
  --workloads skip_locked skip_locked_direct skip_locked_direct@prepared --clients 1 8 32 --reps 3 --claims 96000
node analyze.mjs direct

# 150-second runs on a 5,000,000-job queue, default vs tuned autovacuum (as in ../postgres-queue-claim-locks);
# needs several GB of free Docker disk for the reseed and WAL
node long-run.mjs --image 17.12-arm64 --rep 1
node long-run.mjs --image 18.7-arm64 --rep 1
```

Interrupted runs resume: rerunning the same command skips runs already in `runs.csv`.

## Limits

- **Docker Desktop on macOS** (Apple M1 Pro, Docker Desktop 29.7, Linux VM with 8 CPUs), PostgreSQL in a Linux VM, pgbench in the same container. Compare variants against each other; absolute numbers differ on a dedicated Linux server.
- **Emulation is Rosetta 2** (Docker Desktop's "Use Rosetta for x86_64/amd64 emulation" setting; inside an amd64 container, `postgres` runs as `/run/rosetta/rosetta /usr/lib/postgresql/17/bin/postgres`). The emulation penalty here is for this workload on this machine, not a general figure.
- **The VM load average** recorded before each run mostly reflects the previous run's pgbench processes winding down (up to 29 after a 64-worker run), not outside load.
- **Claims only.** Jobs do no work after being claimed, and the queue is pre-filled.
- Other containers on the same Docker VM were idle during the runs (under 5% of one CPU together); the VM load average is recorded per run.
