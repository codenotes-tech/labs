# CodeNotes labs

Experiments behind [CodeNotes](https://codenotes.tech) articles. Each folder is one self-contained experiment: a Docker setup, the scripts that ran it, the raw results, and a README with exact versions, hardware, and how to rerun it.

| Experiment | Question | Article |
| --- | --- | --- |
| [`postgres-queue-claim-locks`](postgres-queue-claim-locks/) | How many jobs per second do `FOR UPDATE`, `SKIP LOCKED`, and advisory-lock claims handle on PostgreSQL 15 to 18, and what limits them? | [SKIP LOCKED vs FOR UPDATE vs Advisory Locks: A Postgres Benchmark](https://codenotes.tech/blog/skip-locked-vs-for-update-vs-advisory-locks) |
| [`api-idempotency-keys`](api-idempotency-keys/) | Which idempotency-key implementations still charge a payment twice under concurrent duplicates, client retries, slow providers, and lost responses? | [API Idempotency Keys: Prevent Duplicate Requests Safely](https://codenotes.tech/blog/api-idempotency-keys-prevent-duplicate-requests) |
| [`ai-code-review-planted-bugs`](ai-code-review-planted-bugs/) | Does an AI reviewer (Claude Code) catch bugs planted in pull requests, and does the whole repository or a risk checklist change that? | [What AI Code Review Misses: A Planted-Bug Test](https://codenotes.tech/blog/why-ai-code-review-misses-real-risks) |
| [`postgres-17-vs-18-queue-claims`](postgres-17-vs-18-queue-claims/) | Why did PostgreSQL 18 claim 18 to 46% fewer queue jobs per second than 17 in our November benchmark, and does the gap hold at equal churn on native images? | [PostgreSQL 18 vs 17: Our 46% Slowdown Was Docker Emulation](https://codenotes.tech/blog/postgresql-18-vs-17-docker-emulation) |
| [`postgres-advisory-locks-pgbouncer`](postgres-advisory-locks-pgbouncer/) | Do PostgreSQL advisory locks still give one winner through each PgBouncer pool mode, and which lock functions give two winners, leak, or fail to unlock? | [Session Advisory Locks Break Under PgBouncer Transaction Pooling](https://codenotes.tech/blog/postgresql-advisory-locks-pgbouncer-transaction-pooling) |
