-- Sampled every 0.25 s while pgbench runs (stopped with SIGINT when it ends).
-- Per sample: epoch time, pgbench sessions, active, on CPU (active, no wait event),
-- waiting on heavyweight locks / LWLocks / I/O / IPC, autovacuum workers on jobs,
-- the vacuum phase, dead tuples in jobs, and the wait events seen.
SELECT
  round(extract(epoch FROM clock_timestamp())::numeric, 2) AS t,
  count(*) FILTER (WHERE application_name = 'pgbench') AS bench,
  count(*) FILTER (WHERE application_name = 'pgbench' AND state = 'active') AS active,
  count(*) FILTER (WHERE application_name = 'pgbench' AND state = 'active' AND wait_event IS NULL) AS on_cpu,
  count(*) FILTER (WHERE application_name = 'pgbench' AND wait_event_type = 'Lock') AS lock_wait,
  count(*) FILTER (WHERE application_name = 'pgbench' AND wait_event_type = 'LWLock') AS lwlock_wait,
  count(*) FILTER (WHERE application_name = 'pgbench' AND wait_event_type = 'IO') AS io_wait,
  count(*) FILTER (WHERE application_name = 'pgbench' AND wait_event_type = 'IPC') AS ipc_wait,
  count(*) FILTER (WHERE backend_type = 'autovacuum worker' AND query LIKE '%jobs%') AS av_jobs,
  coalesce((SELECT phase FROM pg_stat_progress_vacuum WHERE relid = 'jobs'::regclass LIMIT 1), '') AS av_phase,
  (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname = 'jobs') AS dead,
  coalesce(string_agg(wait_event_type || ':' || wait_event, ';')
           FILTER (WHERE application_name = 'pgbench' AND wait_event IS NOT NULL
                   AND wait_event_type IN ('Lock', 'LWLock', 'IO', 'IPC')), '') AS events
FROM pg_stat_activity
WHERE datname = 'bench' AND pid <> pg_backend_pid()
\watch 0.25
