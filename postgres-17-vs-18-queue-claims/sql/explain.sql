-- Plan and buffers for one claim, inside a transaction that is rolled back,
-- so the queue is unchanged. Run twice: the first pass may set index hint bits.
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, VERBOSE, SETTINGS, COSTS OFF)
WITH picked AS (
  SELECT id FROM jobs WHERE status = 'queued' ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'done', locked_at = now() FROM picked WHERE j.id = picked.id RETURNING j.id;
ROLLBACK;
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, VERBOSE, SETTINGS, COSTS OFF)
WITH picked AS (
  SELECT id FROM jobs WHERE status = 'queued' ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE jobs j SET status = 'done', locked_at = now() FROM picked WHERE j.id = picked.id RETURNING j.id;
ROLLBACK;
