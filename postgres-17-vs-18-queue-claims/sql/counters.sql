-- One JSON snapshot of cumulative counters, taken before and after each run.
-- Works on PostgreSQL 17 and 18. Deltas divided by claimed rows give work per claim.
SELECT json_build_object(
  'blks_hit', d.blks_hit, 'blks_read', d.blks_read, 'xact_commit', d.xact_commit,
  'wal_records', w.wal_records, 'wal_fpi', w.wal_fpi, 'wal_bytes', w.wal_bytes,
  'wal_buffers_full', w.wal_buffers_full,
  'client_hits', (SELECT sum(hits) FROM pg_stat_io WHERE backend_type = 'client backend' AND object = 'relation'),
  'client_reads', (SELECT sum(reads) FROM pg_stat_io WHERE backend_type = 'client backend' AND object = 'relation'),
  'client_writes', (SELECT sum(writes) FROM pg_stat_io WHERE backend_type = 'client backend' AND object = 'relation'),
  'client_extends', (SELECT sum(extends) FROM pg_stat_io WHERE backend_type = 'client backend' AND object = 'relation'),
  'av_hits', (SELECT sum(hits) FROM pg_stat_io WHERE backend_type = 'autovacuum worker' AND object = 'relation'),
  'heap_blks_hit', t.heap_blks_hit,
  'queue_idx_blks_hit', (SELECT idx_blks_hit FROM pg_statio_user_indexes WHERE indexrelname = 'jobs_runnable_idx'),
  'pkey_idx_blks_hit', (SELECT idx_blks_hit FROM pg_statio_user_indexes WHERE indexrelname = 'jobs_pkey'),
  'queue_idx_scan', (SELECT idx_scan FROM pg_stat_user_indexes WHERE indexrelname = 'jobs_runnable_idx'),
  'queue_idx_tup_read', (SELECT idx_tup_read FROM pg_stat_user_indexes WHERE indexrelname = 'jobs_runnable_idx'),
  'queue_idx_tup_fetch', (SELECT idx_tup_fetch FROM pg_stat_user_indexes WHERE indexrelname = 'jobs_runnable_idx'),
  'n_tup_upd', u.n_tup_upd, 'n_tup_hot_upd', u.n_tup_hot_upd, 'n_dead_tup', u.n_dead_tup,
  'autovacuum_count', u.autovacuum_count, 'autoanalyze_count', u.autoanalyze_count,
  'checkpoints', (SELECT num_timed + num_requested FROM pg_stat_checkpointer)
)
FROM pg_stat_database d, pg_stat_wal w, pg_statio_user_tables t, pg_stat_user_tables u
WHERE d.datname = 'bench' AND t.relname = 'jobs' AND u.relname = 'jobs';
