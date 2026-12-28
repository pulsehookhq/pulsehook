#!/usr/bin/env sh
# Writes a .env for LOCAL docker compose use with freshly generated random
# secrets. Safe to re-run: an existing .env is kept, because its secrets are
# bound to the data in the Docker volumes. Postgres applies POSTGRES_PASSWORD
# only when it initialises an empty volume, and stored payloads/secrets are
# encrypted under ENCRYPTION_KEY_CURRENT. So a new .env is refused while this
# project's volumes still exist.
set -eu
cd "$(dirname "$0")/.."
if [ -e .env ]; then
  echo ".env already exists; keeping it (its secrets belong to the existing Docker volumes)."
  exit 0
fi
# Compose's default project name: the directory name, lowercased, [a-z0-9_-] only.
project=${COMPOSE_PROJECT_NAME:-$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')}
volumes=""
if command -v docker >/dev/null 2>&1; then
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null | tr '\n' ' ' || true)
fi
if [ -n "$volumes" ]; then
  cat >&2 <<MSG
Refusing to write a new .env: Docker volumes from an earlier run still exist:
  $volumes
They were initialised with the previous .env's secrets. New secrets would not
match them: Postgres keeps its old password (migrate fails with P1000 and the
api/worker never start), and the stored data could no longer be decrypted.

Either restore the previous .env, or delete the old data and start clean:
  docker rm -f \$(docker ps -aq --filter label=com.docker.compose.project=$project)
  docker volume rm $volumes
  ./scripts/generate-dev-env.sh
MSG
  exit 1
fi
rand_b64() { openssl rand -base64 32; }

# The stack always uses the same addresses: ports 3000, 8080 and 3001, and
# the network 172.29.0.0/24. Only one PulseHook stack runs at a time, so
# nothing here moves them; it only says what is in the way.
port_taken() {
  command -v ss >/dev/null 2>&1 || return 1
  ss -Htln 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$"
}
for port in 3000 8080 3001; do
  if port_taken "$port"; then
    echo "Warning: port $port is already in use. Stop whatever holds it (another PulseHook stack: \"docker compose down\" in its folder) before \"docker compose up\"." >&2
  fi
done
if command -v docker >/dev/null 2>&1; then
  holder=$(docker network ls -q 2>/dev/null | xargs -r docker network inspect \
    --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null |
    awk '$2 == "172.29.0.0/24" {print $1}' | grep -v "^${project}_app\$" || true)
  if [ -n "$holder" ]; then
    echo "Warning: the Docker network \"$holder\" already uses 172.29.0.0/24. Stop that stack (\"docker compose down\" in its folder), or remove the network if it is left over: docker network rm $holder" >&2
  fi
fi
umask 077
cat > .env <<ENV
# Generated $(date -u +%Y-%m-%dT%H:%M:%SZ) by scripts/generate-dev-env.sh — local use only, never commit.
# Keep this file for as long as the Docker volumes exist (see the script header).
POSTGRES_PASSWORD=$(openssl rand -hex 24)
ADMIN_API_KEY=$(openssl rand -hex 32)
ENCRYPTION_KEY_ID_CURRENT=key-$(date -u +%Y%m%d)
ENCRYPTION_KEY_CURRENT=$(rand_b64)
DASHBOARD_SESSION_SECRET=$(rand_b64)
# Local demo only: lets the worker deliver to the plain-HTTP echo consumer
# (172.29.0.100). Production must keep NODE_ENV=production and HTTPS-only.
NODE_ENV=development
DELIVERY_ALLOW_HTTP=true
ENV
echo "Wrote .env (mode 600). Admin key: see ADMIN_API_KEY in .env"
