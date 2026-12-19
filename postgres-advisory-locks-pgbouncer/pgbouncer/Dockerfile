# PgBouncer from the PGDG apt repository, built on the same pinned PostgreSQL 18.7 arm64 image
# as the database, so no other base image is involved. The installed version is recorded in
# results/environment.json.
FROM postgres@sha256:a86f3436d25922261becd750696f3d8212ee14164b87793f408c85011cad3b5a
RUN apt-get update \
 && apt-get install -y --no-install-recommends pgbouncer \
 && rm -rf /var/lib/apt/lists/*
USER postgres
ENTRYPOINT ["pgbouncer"]
