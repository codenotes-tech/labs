# Server settings: postgres:17 vs postgres:18

- postgres:17: PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit
- postgres:18: PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit

Same command-line settings for both (see docker-compose.yml). Every setting whose value differs, or that exists in only one version:

| Setting | postgres:17 | postgres:18 |
|---|---|---|
| `autovacuum_vacuum_max_threshold` | (absent) | 100000000 |
| `autovacuum_worker_slots` | (absent) | 16 |
| `config_file` | /var/lib/postgresql/data/postgresql.conf | /var/lib/postgresql/18/docker/postgresql.conf |
| `data_checksums` | off | on |
| `data_directory` | /var/lib/postgresql/data | /var/lib/postgresql/18/docker |
| `effective_io_concurrency` | 1 | 16 |
| `enable_distinct_reordering` | (absent) | on |
| `enable_self_join_elimination` | (absent) | on |
| `extension_control_path` | (absent) | $system |
| `extension_destdir` |  | (absent) |
| `file_copy_method` | (absent) | copy |
| `hba_file` | /var/lib/postgresql/data/pg_hba.conf | /var/lib/postgresql/18/docker/pg_hba.conf |
| `ident_file` | /var/lib/postgresql/data/pg_ident.conf | /var/lib/postgresql/18/docker/pg_ident.conf |
| `idle_replication_slot_timeout` | (absent) | 0 s |
| `io_max_combine_limit` | (absent) | 16 8kB |
| `io_max_concurrency` | (absent) | 64 |
| `io_method` | (absent) | worker |
| `io_workers` | (absent) | 3 |
| `log_connections` | off |  |
| `log_lock_failures` | (absent) | off |
| `maintenance_io_concurrency` | 10 | 16 |
| `max_active_replication_origins` | (absent) | 10 |
| `md5_password_warnings` | (absent) | on |
| `num_os_semaphores` | (absent) | 274 |
| `oauth_validator_libraries` | (absent) |  |
| `server_version` | 17.12 (Debian 17.12-1.pgdg13+1) | 18.7 (Debian 18.7-1.pgdg13+5) |
| `server_version_num` | 170012 | 180007 |
| `shared_memory_size` | 1084 MB | 1093 MB |
| `shared_memory_size_in_huge_pages` | 542 | 547 |
| `ssl_ecdh_curve` | prime256v1 | (absent) |
| `ssl_groups` | (absent) | X25519:prime256v1 |
| `ssl_tls13_ciphers` | (absent) |  |
| `track_cost_delay_timing` | (absent) | off |
| `vacuum_max_eager_freeze_failure_rate` | (absent) | 0.03 |
| `vacuum_truncate` | (absent) | on |

35 of 402 settings differ.
