#!/usr/bin/env bash
# Runs the CI workflow's jobs (.github/workflows/ci.yml) on this machine, one at a time, so GitHub Actions minutes are
# not spent. It mirrors the workflow step for step; if ci.yml changes, change this file with it.
#
#   scripts/ci-local.sh run [job...]     run jobs (default: secrets quality native integration docker fuzz) in this checkout
#   scripts/ci-local.sh watch            poll the GitHub remotes' open pull requests (CI_LOCAL_REMOTES narrows them) and
#                                        run every new head commit in a scratch worktree
#   scripts/ci-local.sh install-watcher  install and start `watch` as a systemd user service
#
# Jobs run sequentially and stop at the first failure: the sanitizer, Testcontainers and fuzz jobs together do not fit
# in RAM at once. A full run keeps all cores busy for roughly 20 minutes, at nice 19 (CI_LOCAL_NICE) and idle I/O
# priority. FUZZ_SECONDS (default 240, as in CI) sets the time per fuzz target. A run started by hand also saves its
# output to .tools/ci-local/logs/run-<date>-<time>.log in the main checkout; the watcher's runs have their own logs there.
set -euo pipefail

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
REPO="${CI_LOCAL_REPO:-$(cd "$(dirname "$SELF")/.." && pwd)}"
COMMON_DIR="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON_DIR")"
STATE="${CI_LOCAL_STATE:-$MAIN_CHECKOUT/.tools/ci-local}"
POLL_SECONDS="${CI_LOCAL_POLL_SECONDS:-60}"
# Shared with the private repository's ci-local.sh, so the two never run at the same time.
LOCK="${CI_LOCAL_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/pulsehook-ci-local.lock}"

export TURBO_TELEMETRY_DISABLED=1 PULSEHOOK_REQUIRE_NATIVE=1 NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1
export PATH="$HOME/.nvm/versions/node/v$(tr -d '[:space:]v' <"$REPO/.nvmrc")/bin:$MAIN_CHECKOUT/.tools/venv/bin:$HOME/.cargo/bin:$PATH"

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

# Prefer the system engine over the selected context, which may be Docker Desktop: its VM has little memory, and its
# file sharing refuses chown, which fails the fuzz job's cleanup. Exported as DOCKER_HOST because Testcontainers reads
# that rather than the CLI context. An explicit DOCKER_HOST or DOCKER_CONTEXT still wins.
docker_engine() {
  [[ -n ${DOCKER_HOST:-}${DOCKER_CONTEXT:-} ]] && return
  if [[ -S /var/run/docker.sock ]]; then export DOCKER_HOST=unix:///var/run/docker.sock; fi
}

# The snap pnpm store revision changes; a wrong --store-dir makes pnpm install do nothing (see CLAUDE.md, Known Problems).
pnpm_install() {
  local modules="$MAIN_CHECKOUT/node_modules/.modules.yaml" store=()
  if [[ -f $modules ]]; then store=(--store-dir "$(awk '/^storeDir:/{print $2}' "$modules")" --prefer-offline); fi
  pnpm install --frozen-lockfile "${store[@]}"
}

job_quality() {
  step "quality: install, format, word check, build, clippy, lint, typecheck, tests, audit"
  cd "$REPO"
  pnpm_install
  pnpm format:check
  pnpm check:words
  pnpm build
  cargo clippy --manifest-path packages/crypto-rust/Cargo.toml --all-targets -- -D warnings
  pnpm lint
  pnpm typecheck
  cargo test --manifest-path packages/crypto-rust/Cargo.toml
  pnpm test:unit
  pnpm audit --prod --audit-level critical
}

job_native() {
  step "native: ASan+UBSan, TSan, addon tests"
  cd "$REPO/packages/ingress-cpp"
  for preset in asan-ubsan tsan; do
    cmake --preset "$preset"
    cmake --build --preset "$preset"
    ctest --preset "$preset" --output-on-failure
  done
  cd "$REPO"
  pnpm_install
  pnpm --filter @pulsehook/ingress-cpp build
  pnpm --filter @pulsehook/ingress-cpp test:unit
}

job_secrets() {
  step "secrets: gitleaks over the tracked tree"
  cd "$REPO"
  docker_engine
  # The committed tree, as the CI checkout sees it (no node_modules or build output).
  local tree status=0
  tree="$(mktemp -d)"
  git archive HEAD | tar -x -C "$tree"
  docker run --rm -v "$tree:/repo:ro" zricethezav/gitleaks:v8.30.1 dir --no-banner --redact --config /repo/.gitleaks.toml /repo ||
    status=$?
  rm -rf "$tree"
  return "$status"
}

job_integration() {
  step "integration: Testcontainers (Postgres, MongoDB, Redis)"
  cd "$REPO"
  pnpm_install
  pnpm build
  docker_engine
  docker pull postgres:16-alpine
  docker pull mongo:7
  docker pull redis:7-alpine
  pnpm test:integration
}

job_docker() {
  step "docker: images and compose validation"
  cd "$REPO"
  docker_engine
  local target
  for target in api worker dashboard migrate; do
    docker buildx build --target "$target" --tag "pulsehook/$target:ci" --load .
  done
  POSTGRES_PASSWORD=ci ADMIN_API_KEY=ci-admin-key-0123456789abcdef0123456789 \
    ENCRYPTION_KEY_CURRENT=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    DASHBOARD_SESSION_SECRET=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= bash -ec '
      docker compose config --quiet
      API_SECCOMP_PROFILE=builtin docker compose config --quiet'
  python3 -c "import json; json.load(open('docker/seccomp-io-uring.json'))"
}

# The fuzz commands, as in ci.yml. Run directly with clang if present, otherwise inside ubuntu:24.04 (this machine has
# no clang). The corpus under build/fuzz/corpus persists between runs, like the CI cache.
FUZZ_COMMANDS='
  cmake --preset fuzz
  cmake --build --preset fuzz
  mkdir -p build/fuzz/corpus/http build/fuzz/corpus/json build/fuzz/artifacts
  ./build/fuzz/http_request_fuzz -max_total_time="$FUZZ_SECONDS" -timeout=10 -rss_limit_mb=2048 \
    -dict=fuzz/http.dict -artifact_prefix=build/fuzz/artifacts/ -print_final_stats=1 \
    build/fuzz/corpus/http fuzz/corpus/http
  ./build/fuzz/json_inspector_fuzz -max_total_time="$FUZZ_SECONDS" -timeout=10 -rss_limit_mb=2048 \
    -artifact_prefix=build/fuzz/artifacts/ -print_final_stats=1 \
    build/fuzz/corpus/json fuzz/corpus/json'

job_fuzz() {
  step "fuzz: libFuzzer (HTTP framing, JSON inspection), ${FUZZ_SECONDS:=240}s per target"
  export FUZZ_SECONDS
  cd "$REPO/packages/ingress-cpp"
  if command -v clang >/dev/null; then
    bash -euo pipefail -c "$FUZZ_COMMANDS"
  else
    docker_engine
    docker run --rm -e FUZZ_SECONDS -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
      -v "$REPO:/src" -w /src/packages/ingress-cpp ubuntu:24.04 bash -euo pipefail -c "
        trap 'chown -R \$HOST_UID:\$HOST_GID build' EXIT
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends clang libclang-rt-18-dev cmake ninja-build make >/dev/null
        $FUZZ_COMMANDS"
  fi
}

ALL_JOBS=(secrets quality native integration docker fuzz)

# A run started by hand copies its output to a log file; the watcher writes its own (CI_LOCAL_WATCHED).
save_log() {
  [[ -z ${CI_LOCAL_WATCHED:-} ]] || return 0
  mkdir -p "$STATE/logs"
  RUN_LOG="$STATE/logs/run-$(date +%Y%m%d-%H%M%S).log"
  exec 3>&1 4>&2 > >(tee "$RUN_LOG") 2>&1
  TEE_PID=$!
}

finish_log() {
  [[ -n ${RUN_LOG:-} ]] || return 0
  echo "log: $RUN_LOG"
  exec 1>&3 2>&4 3>&- 4>&-
  wait "$TEE_PID" || true
}

cmd_run() {
  local jobs=("$@") job started failed=""
  [[ ${#jobs[@]} -gt 0 ]] || jobs=("${ALL_JOBS[@]}")
  for job in "${jobs[@]}"; do
    declare -F "job_$job" >/dev/null || { echo "unknown job: $job (jobs: ${ALL_JOBS[*]})" >&2; return 2; }
  done
  # Lowest CPU and I/O priority, inherited by every build and test process, so the desktop stays responsive. Containers
  # (Testcontainers, image builds) are started by dockerd and do not inherit it.
  renice -n "${CI_LOCAL_NICE:-19}" -p $$ >/dev/null
  ionice -c 3 -p $$ 2>/dev/null || true
  save_log
  exec 9>"$LOCK"
  # One run at a time, whether started by hand or by a watcher.
  flock -n 9 || { echo "waiting for another local CI run to finish"; flock 9; }
  for job in "${jobs[@]}"; do
    started=$SECONDS
    # A separate process: inside an `if` condition bash ignores set -e, so a failing step would not end the job.
    if "$SELF" job "$job"; then
      echo "PASS $job ($((SECONDS - started))s)"
    else
      echo "FAIL $job ($((SECONDS - started))s)"
      failed=$job
      break
    fi
  done
  [[ -n $failed ]] || echo "ALL PASSED: ${jobs[*]}"
  finish_log
  [[ -z $failed ]]
}

notify() { # notify <title> <body>
  if command -v notify-send >/dev/null; then notify-send "$1" "$2" || true; fi
}

# Prints "<remote> <owner/repo>" for every GitHub remote of the main checkout, or only those named in CI_LOCAL_REMOTES.
github_remotes() {
  local remote url
  for remote in ${CI_LOCAL_REMOTES:-$(git -C "$MAIN_CHECKOUT" remote)}; do
    url="$(git -C "$MAIN_CHECKOUT" remote get-url "$remote")"
    [[ $url =~ github\.com[:/]([^/]+/[^/]+)$ ]] && echo "$remote ${BASH_REMATCH[1]%.git}"
  done
}

# Prints "<remote> <number> <head sha>" for every open pull request.
open_prs() {
  local remote repo
  while read -r remote repo; do
    gh pr list --repo "$repo" --state open --json number,headRefOid --jq ".[] | \"$remote \(.number) \(.headRefOid)\"" ||
      return 1
  done < <(github_remotes)
}

cmd_watch() {
  local wt="$STATE/worktree" seen="$STATE/seen" logs="$STATE/logs"
  mkdir -p "$logs"
  if [[ ! -f $seen ]]; then # first start: pull requests that are already open are not new
    open_prs >"$seen"
  fi
  echo "watching open pull requests of: $(github_remotes | cut -d' ' -f2 | tr '\n' ' ')every ${POLL_SECONDS}s"
  while true; do
    local prs
    if prs="$(open_prs 2>&1)"; then
      local remote number sha log outcome
      while read -r remote number sha; do
        [[ -n ${sha:-} ]] || continue
        grep -qx "$remote $number $sha" "$seen" && continue
        echo "$remote $number $sha" >>"$seen"
        log="$logs/$remote-pr-$number-${sha:0:10}.log"
        echo "$remote PR #$number at ${sha:0:10}: running, log $log"
        git -C "$MAIN_CHECKOUT" fetch --quiet "$remote" "pull/$number/head"
        if [[ -d $wt ]]; then git -C "$wt" checkout --quiet --detach "$sha"; else git -C "$MAIN_CHECKOUT" worktree add --quiet --detach "$wt" "$sha"; fi
        if CI_LOCAL_WATCHED=1 CI_LOCAL_REPO="$wt" "$SELF" run >"$log" 2>&1; then outcome=passed; else outcome=FAILED; fi
        echo "$remote PR #$number at ${sha:0:10}: $outcome"
        notify "PulseHook $remote PR #$number: local CI $outcome" "$(tail -n 1 "$log")"
      done <<<"$prs"
    else
      echo "listing pull requests failed: $prs" >&2
    fi
    sleep "$POLL_SECONDS"
  done
}

# The service runs a copy of this script, so it keeps working whichever branch the main checkout has checked out.
# Re-run install-watcher after changing this script.
cmd_install_watcher() {
  local unit="$HOME/.config/systemd/user/pulsehook-ci-local.service" copy="$STATE/bin/ci-local.sh"
  mkdir -p "$(dirname "$unit")" "$(dirname "$copy")"
  install -m 755 "$SELF" "$copy"
  cat >"$unit" <<EOF
[Unit]
Description=PulseHook local CI for pull requests

[Service]
ExecStart=$copy watch
Restart=on-failure
RestartSec=30
Environment=CI_LOCAL_REPO=$MAIN_CHECKOUT
Environment=PATH=$PATH

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now pulsehook-ci-local.service
  echo "installed $unit; logs: journalctl --user -u pulsehook-ci-local -f"
}

case "${1:-}" in
  run) shift; cmd_run "$@" ;;
  job) "job_$2" ;;
  watch) cmd_watch ;;
  install-watcher) cmd_install_watcher ;;
  *) awk 'NR > 1 && !/^#/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$SELF"; exit 2 ;;
esac
