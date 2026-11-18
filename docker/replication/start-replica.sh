#!/bin/sh
set -eu
: "${REPLICATION_PASSWORD:?REPLICATION_PASSWORD is required}"
# A strict path guard confines all bootstrap cleanup to this NEW replica volume.
case "$PGDATA" in
  /var/lib/postgresql/replica/data) ;;
  *) echo 'Unexpected replica PGDATA; refusing to initialize' >&2; exit 1 ;;
esac
if [ "$(id -u)" = 0 ]; then
  mkdir -p /var/lib/postgresql/replica
  chown postgres:postgres /var/lib/postgresql/replica
  chmod 700 /var/lib/postgresql/replica
  exec gosu postgres /bin/sh /replication/start-replica.sh
fi
umask 077
export PGPASSFILE=/var/lib/postgresql/replica/.pgpass
export PGCONNECT_TIMEOUT=3
escaped_password=$(printf '%s' "$REPLICATION_PASSWORD" | sed 's/\\/\\\\/g;s/:/\\:/g')
printf 'postgres:5432:replication:app_replicator:%s\n' "$escaped_password" > "$PGPASSFILE"
if [ ! -f "$PGDATA/PG_VERSION" ]; then
  if [ -e "$PGDATA" ]; then
    echo 'Existing incomplete replica data directory; refusing to overwrite it' >&2
    exit 1
  fi
  staging="$PGDATA.initializing"
  # The original postgres-data volume is never mounted in this container.
  if [ -d "$staging" ]; then rm -rf -- "$staging"; fi
  pg_basebackup --dbname="host=postgres port=5432 user=app_replicator passfile=$PGPASSFILE application_name=main_read_replica" \
    --pgdata="$staging" --wal-method=stream --slot=main_read_replica \
    --write-recovery-conf --checkpoint=fast --no-password
  mv "$staging" "$PGDATA"
fi
if [ ! -f "$PGDATA/standby.signal" ]; then
  echo 'Replica is no longer a standby; refusing automatic promotion or overwrite' >&2
  exit 1
fi
exec postgres -c hot_standby=on \
  -c hba_file=/replication/pg_hba.conf \
  -c "primary_conninfo=host=postgres port=5432 user=app_replicator passfile=$PGPASSFILE application_name=main_read_replica" \
  -c primary_slot_name=main_read_replica
