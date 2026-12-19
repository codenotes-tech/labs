-- Bounds every wait so a blocking advisory lock that can never be granted fails instead of
-- hanging the run. Set on the database, so every server connection PgBouncer opens gets it
-- at connect time, whatever pool mode the client goes through.
ALTER DATABASE bench SET lock_timeout = '3s';
ALTER DATABASE bench SET statement_timeout = '15s';
