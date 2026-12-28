#!/usr/bin/env bash
# Proves a dump can be restored and read. It restores the dump into a scratch
# database on the compose PostgreSQL, prints the row count of every table, and
# checks that every encryption key the rows reference is configured in .env and
# decrypts a sample of them (RESTORE_CHECK_SAMPLE per column and key). Every
# schema in the dump is covered, so an extension's own schema is checked too.
# Nothing decrypted is printed. Exits non-zero on any failure; the scratch
# database is dropped either way.
#
#   scripts/restore-check.sh backups/pulsehook-20261005T031500Z.dump
#   scripts/restore-check.sh latest      # the newest dump in BACKUP_DIR (default backups/)
#
# The scratch database needs about as much free disk as the live one.
# RESTORE_CHECK_METRICS_FILE, a path in node_exporter's textfile directory,
# records the time of the last check that passed, for the
# PulseHookRestoreCheckStale alert. Scheduled monthly by
# deploy/backup/pulsehook-restore-check.timer.
set -euo pipefail

arg=${1:?usage: scripts/restore-check.sh <dump file> | latest}

if [ "$arg" != latest ]; then
  dump=$(realpath -e "$arg")
fi

sample=${RESTORE_CHECK_SAMPLE:-25}
scratch=pulsehook_restore_check
cd "$(dirname "$0")/.."

if [ "$arg" = latest ]; then
  newest=$(find "${BACKUP_DIR:-backups}" -maxdepth 1 -name 'pulsehook-*.dump' -printf '%T@ %p\n' | sort -n | tail -1 | cut -d' ' -f2-)
  [ -n "$newest" ] || { echo "no pulsehook-*.dump in ${BACKUP_DIR:-backups}" >&2; exit 66; }
  dump=$(realpath -e "$newest")
fi

case $sample in
  '' | *[!0-9]* | 0) echo "RESTORE_CHECK_SAMPLE must be a positive whole number" >&2; exit 64 ;;
esac

if [ -f "$dump.sha256" ]; then
  (cd "$(dirname "$dump")" && sha256sum --quiet --check "$(basename "$dump").sha256")
fi

pg() { docker compose exec -T -e PGOPTIONS='-c client_min_messages=warning' postgres "$@"; }

pg dropdb -U pulsehook --if-exists "$scratch"
pg createdb -U pulsehook "$scratch"
trap 'pg dropdb -U pulsehook --if-exists "$scratch"' EXIT

pg pg_restore -U pulsehook -d "$scratch" --no-owner --exit-on-error < "$dump"

# Tables outside public are named schema.table.
echo "Restored $(basename "$dump"):"
pg psql -U pulsehook -d "$scratch" -X -q -At -v ON_ERROR_STOP=1 <<'SQL'
SELECT format(
  'SELECT %L || migration_name FROM %I._prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, migration_name DESC LIMIT 1',
  '  schema ' || CASE WHEN table_schema = 'public' THEN '' ELSE table_schema || ' ' END,
  table_schema
)
FROM information_schema.tables
WHERE table_name = '_prisma_migrations' AND table_schema <> 'information_schema' AND table_schema NOT LIKE 'pg\_%'
ORDER BY table_schema <> 'public', table_schema
\gexec
SELECT format(
  'SELECT %L || count(*) FROM %I.%I',
  '  ' || rpad(CASE WHEN table_schema = 'public' THEN '' ELSE table_schema || '.' END || table_name, 32),
  table_schema,
  table_name
)
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'
  AND table_schema <> 'information_schema' AND table_schema NOT LIKE 'pg\_%'
ORDER BY table_schema <> 'public', table_schema, table_name
\gexec
SQL

echo "Encryption keys:"
# Envelope columns: *_ciphertext (jsonb) and *_encrypted (an envelope serialised as text).
pg psql -U pulsehook -d "$scratch" -X -q -At -v ON_ERROR_STOP=1 -v sample="$sample" <<'SQL' |
SELECT format(
  $q$
  SELECT json_build_object('kind', 'rows', 'table', %1$L, 'column', %2$L, 'keyId', e->>'keyId', 'rows', count(*))::text
  FROM (SELECT %3$s AS e FROM %5$I.%6$I WHERE %2$I IS NOT NULL) r
  GROUP BY e->>'keyId'
  UNION ALL
  SELECT json_build_object('kind', 'sample', 'table', %1$L, 'column', %2$L, 'envelope', e)::text
  FROM (
    SELECT e, row_number() OVER (PARTITION BY e->>'keyId' ORDER BY random()) AS n
    FROM (SELECT %3$s AS e FROM %5$I.%6$I WHERE %2$I IS NOT NULL) r
  ) s
  WHERE n <= %4$s
  $q$,
  CASE WHEN table_schema = 'public' THEN '' ELSE table_schema || '.' END || table_name,
  column_name,
  CASE WHEN data_type = 'jsonb' THEN quote_ident(column_name) ELSE quote_ident(column_name) || '::jsonb' END,
  :sample,
  table_schema,
  table_name
)
FROM information_schema.columns
WHERE table_schema <> 'information_schema' AND table_schema NOT LIKE 'pg\_%'
  AND ((data_type = 'jsonb' AND column_name LIKE '%\_ciphertext') OR (data_type = 'text' AND column_name LIKE '%\_encrypted'))
ORDER BY table_schema <> 'public', table_schema, table_name, column_name
\gexec
SQL
  docker compose run --rm --no-deps -T api node "${CHECK_ENVELOPES_SCRIPT:-dist/check-envelopes.js}"

if [ -n "${RESTORE_CHECK_METRICS_FILE:-}" ]; then
  # Written to a temporary file and renamed, so the collector never reads half a file.
  umask 022
  cat > "$RESTORE_CHECK_METRICS_FILE.$$" <<EOF
# HELP pulsehook_restore_check_last_success_timestamp_seconds When a restore check last restored a dump and decrypted its sample.
# TYPE pulsehook_restore_check_last_success_timestamp_seconds gauge
pulsehook_restore_check_last_success_timestamp_seconds $(date +%s)
EOF
  mv "$RESTORE_CHECK_METRICS_FILE.$$" "$RESTORE_CHECK_METRICS_FILE"
fi
