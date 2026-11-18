#!/bin/sh
set -eu
: "${REPLICATION_PASSWORD:?REPLICATION_PASSWORD is required}"
psql --no-password --set=ON_ERROR_STOP=1 \
  --set=replication_password="$REPLICATION_PASSWORD" <<'SQL'
SELECT 'CREATE ROLE app_replicator LOGIN REPLICATION'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_replicator')
\gexec
ALTER ROLE app_replicator WITH LOGIN REPLICATION PASSWORD :'replication_password';
SELECT pg_create_physical_replication_slot('main_read_replica')
WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'main_read_replica');
SQL
