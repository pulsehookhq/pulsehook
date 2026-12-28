#!/usr/bin/env bash
# Writes a dump of the compose PostgreSQL database (custom format) with a
# SHA-256 checksum, copies it off the host, and deletes dumps older than
# BACKUP_KEEP_DAYS. Scheduled by deploy/backup/pulsehook-backup.timer (systemd),
# or from cron, for example nightly:
#
#   15 3 * * * /opt/pulsehook/scripts/backup-postgres.sh >> /var/log/pulsehook-backup.log 2>&1
#
# A dump on the same disk is not a backup. BACKUP_COPY_COMMAND, run by `sh -c`
# with BACKUP_DIR and BACKUP_FILE exported, copies it off the host, and a copy
# that fails fails the run:
#
#   BACKUP_COPY_COMMAND='rclone copy "$BACKUP_DIR" offsite:pulsehook-backups'
#
# BACKUP_METRICS_FILE, a path in node_exporter's textfile directory, records the
# time and size of the last complete run (dump, check, copy) for the
# PulseHookBackupStale alert. The dump cannot be read without the encryption
# keys in .env, which must be backed up separately (scripts/restore-check.sh
# tests both).
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

dir=${BACKUP_DIR:-backups}
keep=${BACKUP_KEEP_DAYS:-14}

case $keep in
  '' | *[!0-9]*) echo "BACKUP_KEEP_DAYS must be a whole number of days" >&2; exit 64 ;;
esac

name="pulsehook-$(date -u +%Y%m%dT%H%M%SZ).dump"
partial="$dir/.$name.partial"

mkdir -p "$dir"
trap 'rm -f "$partial"' EXIT

docker compose exec -T postgres pg_dump -U pulsehook -d pulsehook --format=custom > "$partial"
# A dump that pg_restore cannot list is not kept.
docker compose exec -T postgres pg_restore --list < "$partial" > /dev/null
mv "$partial" "$dir/$name"
(cd "$dir" && sha256sum "$name" > "$name.sha256")

if [ -n "${BACKUP_COPY_COMMAND:-}" ]; then
  BACKUP_DIR=$dir BACKUP_FILE="$dir/$name" sh -c "$BACKUP_COPY_COMMAND"
fi

find "$dir" -maxdepth 1 -name 'pulsehook-*.dump*' -mtime +"$keep" -delete

size=$(stat -c %s "$dir/$name")

if [ -n "${BACKUP_METRICS_FILE:-}" ]; then
  # Written to a temporary file and renamed, so the collector never reads half a file.
  umask 022
  cat > "$BACKUP_METRICS_FILE.$$" <<EOF
# HELP pulsehook_backup_last_success_timestamp_seconds When the last backup was written, checked and copied off the host.
# TYPE pulsehook_backup_last_success_timestamp_seconds gauge
pulsehook_backup_last_success_timestamp_seconds $(date +%s)
# HELP pulsehook_backup_last_size_bytes Size of the last successful dump.
# TYPE pulsehook_backup_last_size_bytes gauge
pulsehook_backup_last_size_bytes $size
EOF
  mv "$BACKUP_METRICS_FILE.$$" "$BACKUP_METRICS_FILE"
fi

echo "$(date -u +%FT%TZ) wrote $dir/$name ($(du -h "$dir/$name" | cut -f1))${BACKUP_COPY_COMMAND:+, copied off the host}"
