#!/usr/bin/env bash
# Phase 11 verification gate: the host workspace, in a real browser.
#
#   0. preflight    Docker with the gVisor runtime, tools, and a current sandbox image.
#   1. regression   Phase 10's gate without its cluster step (which re-runs Phases 0-9 on the Docker backend).
#   2. build        install, build, typecheck and the no-`any` rule.
#   3. browser      Playwright's Chromium is installed and starts.
#   4. stack        redis + traefik (docker compose); streaming, the orchestrator and the built web app on the host.
#   5. browser spec e2e/host.e2e.mjs drives the real app in real Chromium (sign in, create a sandbox, edit files,
#                   run a shell, preview, refresh, end the session) and checks the sandbox's disk, not just the page.
#   6. cleanup      no sandbox container or Redis session is left behind.
#
# Needs a Linux host: gVisor cannot run under Docker Desktop on macOS or Windows.
#
# Optional environment:
#   P11_SKIP_REGRESSION=1       skip step 1            P11_SKIP_BUILD=1           skip step 2 (already built)
#   P11_SKIP_BROWSER_INSTALL=1  do not run `playwright install` (Chromium is already there; see P11_CHROMIUM_PATH)
#   P11_PLAYWRIGHT_WITH_DEPS=1  also install Chromium's system libraries (needs root or passwordless sudo)
#   PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=ms   idle timeout of the Chromium download (default here: 120000; Playwright's own: 30000)
#   PLAYWRIGHT_DOWNLOAD_HOST=...                download Chromium from this mirror instead of Playwright's CDNs
#   P11_CHROMIUM_PATH=...       use this Chromium binary         P11_HEADED=1       show the browser window
#   P11_MONACO_DIR=...          a local copy of monaco-editor's `min` directory, for machines that cannot reach jsDelivr
#   P11_ORCH_PORT (4111)  P11_STREAMING_PORT (4011)  P11_WEB_PORT (4173)  P11_TRAEFIK_PORT (80)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

pass() { echo "  PASS: $1"; }
note() { echo "  NOTE: $1"; }
fail() {
  echo "  FAIL: $1"
  local label file
  for label in orchestrator streaming web; do
    file="${LOG_DIR:-/nonexistent}/${label}.log"
    if [ -f "$file" ]; then
      echo "  --- last lines of the ${label} log (${file}) ---"
      tail -n 20 "$file" || true
    fi
  done
  if [ -n "${LOG_DIR:-}" ]; then
    echo "  Logs and screenshots are in ${LOG_DIR}"
  fi
  exit 1
}

for tool in docker curl node pnpm; do
  command -v "$tool" > /dev/null 2>&1 || fail "$tool is required to run Phase 11 verification but was not found on PATH"
done
docker compose version > /dev/null 2>&1 || fail "docker compose (v2 plugin) is required to run Phase 11 verification"

ORCH_PORT="${P11_ORCH_PORT:-4111}"
STREAM_PORT="${P11_STREAMING_PORT:-4011}"
WEB_PORT="${P11_WEB_PORT:-4173}"
TRAEFIK_HTTP_PORT="${P11_TRAEFIK_PORT:-80}"
REDIS_HOST_PORT="${REDIS_HOST_PORT:-6379}"
REDIS_PREFIX="live-p11-verify:"
ORCH_URL="http://127.0.0.1:${ORCH_PORT}"
STREAM_URL="http://127.0.0.1:${STREAM_PORT}"
# The orchestrator only allows this exact origin (CORS), so the browser must use "localhost", not "127.0.0.1".
WEB_ORIGIN="http://localhost:${WEB_PORT}"
LOG_DIR="$(mktemp -d /tmp/p11-verify.XXXXXX)"
mkdir -p "$LOG_DIR/shots"
ORCH_PID="" STREAM_PID="" WEB_PID=""
BASELINE_FILE="$LOG_DIR/sandboxes-before.txt"

# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
can_root() { [ "$(id -u)" = "0" ] || sudo -n true 2> /dev/null; }
run_root() {
  if [ "$(id -u)" = "0" ]; then "$@"; else sudo -n "$@"; fi
}

wait_until() { # wait_until SECONDS CMD...
  local seconds="$1"
  shift
  local i
  for ((i = 0; i < seconds; i++)); do
    if "$@" > /dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

alive() { [ -n "$1" ] && kill -0 "$1" 2> /dev/null; }
orch_healthy() { curl -sf -m 2 "${ORCH_URL}/healthz" > /dev/null 2>&1; }
stream_healthy() { curl -sf -m 2 "${STREAM_URL}/socket.io/?EIO=4&transport=polling" 2> /dev/null | grep -q '"sid"'; }
web_healthy() { curl -sf -m 2 "http://127.0.0.1:${WEB_PORT}/" > /dev/null 2>&1; }
rcli() { docker compose exec -T redis redis-cli "$@" | tr -d '\r'; }
sandbox_ids() { docker ps -aq --filter "label=live.session-id" 2> /dev/null | sort; }
new_sandboxes() { comm -13 "$BASELINE_FILE" <(sandbox_ids) 2> /dev/null || true; }

# start_bg PIDVAR LOGFILE CMD...   (runs from the repo root; PIDVAR receives the pid)
start_bg() {
  local pidvar="$1" log="$2"
  shift 2
  (cd "$REPO_ROOT" && exec "$@") >> "$log" 2>&1 &
  printf -v "$pidvar" '%s' "$!"
}

stop_pid() { # stop_pid PID
  if alive "$1"; then
    kill "$1" 2> /dev/null || true
    local i
    for ((i = 0; i < 20; i++)); do
      alive "$1" || return 0
      sleep 0.25
    done
    kill -9 "$1" 2> /dev/null || true
  fi
}

cleanup() {
  local rc=$?
  set +e
  stop_pid "$WEB_PID"
  stop_pid "$ORCH_PID"
  stop_pid "$STREAM_PID"
  # Remove any sandbox this run created and did not clean up itself.
  if [ -f "$BASELINE_FILE" ]; then
    local cid sid
    for cid in $(new_sandboxes); do
      sid="$(docker inspect --format '{{ index .Config.Labels "live.session-id" }}' "$cid" 2> /dev/null)"
      docker rm -f "$cid" > /dev/null 2>&1
      [ -n "$sid" ] && docker network rm "live-sbx-${sid}" > /dev/null 2>&1
    done
    docker compose exec -T redis sh -c \
      "redis-cli --scan --pattern '${REDIS_PREFIX}*' | while read -r k; do redis-cli del \"\$k\" > /dev/null; done" \
      > /dev/null 2>&1
  fi
  if [ "$rc" = "0" ]; then
    rm -rf "$LOG_DIR"
  fi
  return "$rc"
}
trap cleanup EXIT

# --------------------------------------------------------------------------
# 0. Preflight
# --------------------------------------------------------------------------
echo "== Phase 11 verify: preflight =="
RUNTIMES="$(docker info --format '{{json .Runtimes}}' 2> /dev/null || true)"
if ! echo "$RUNTIMES" | grep -q '"runsc"'; then
  echo "  Docker runtimes found: ${RUNTIMES:-none}"
  echo "  Install gVisor (https://gvisor.dev/docs/user_guide/install/), register it with Docker's"
  echo "  \"runtimes\" setting under the name runsc, restart Docker, and run this again."
  echo "  gVisor needs a Linux host: it cannot run under Docker Desktop on macOS or Windows."
  fail "the Docker runtime \"runsc\" (gVisor) is not registered"
fi
pass "Docker has the runsc (gVisor) runtime registered"

node -e 'require.resolve("playwright")' > /dev/null 2>&1 \
  || fail "the playwright package is not installed. Run: pnpm add -D -w playwright"
pass "the playwright package is installed"

SANDBOX_IMAGE_TAG="${SANDBOX_IMAGE_TAG:-live/sandbox-base:latest}"
export SANDBOX_IMAGE_TAG
SANDBOX_IMAGE="${SANDBOX_IMAGE:-$SANDBOX_IMAGE_TAG}"
export SANDBOX_IMAGE
./scripts/seed-sandbox-image.sh > "$LOG_DIR/sandbox-image.log" 2>&1 \
  || { cat "$LOG_DIR/sandbox-image.log"; fail "sandbox image is not a current, verified build"; }
./scripts/sandbox-image-status.sh status > "$LOG_DIR/sandbox-image-status.log" 2>&1 \
  || { cat "$LOG_DIR/sandbox-image-status.log"; fail "sandbox image identity check"; }
pass "sandbox image is present and matches this checkout"

for url_check in orch_healthy stream_healthy web_healthy; do
  if "$url_check"; then
    fail "something is already answering for ${url_check%_healthy}; set P11_ORCH_PORT / P11_STREAMING_PORT / P11_WEB_PORT to free ports"
  fi
done
echo

# --------------------------------------------------------------------------
# 1. Regression: Phase 10 without its cluster step (re-runs Phases 0-9 on the Docker backend).
#    Phase 11 changes no orchestrator, streaming or sandbox code, so the Docker-backend suite is the relevant one.
# --------------------------------------------------------------------------
echo "== Phase 11 verify: regression suite (Phase 10 gate without its cluster step; includes Phases 0-9) =="
if [ "${P11_SKIP_REGRESSION:-0}" = "1" ]; then
  note "SKIPPED (P11_SKIP_REGRESSION=1)"
else
  P10_SKIP_CLUSTER=1 bash phases/p10-kubernetes/verify.sh
  pass "Phase 10 gate (cluster step skipped) and the Phase 0-9 suite beneath it"
  note "the Kubernetes cluster step of Phase 10 was not run here; nothing in Phase 11 touches it"
fi
echo

# --------------------------------------------------------------------------
# 2. Build
# --------------------------------------------------------------------------
echo "== Phase 11 verify: install, build, typecheck =="
if [ "${P11_SKIP_BUILD:-0}" = "1" ]; then
  note "SKIPPED (P11_SKIP_BUILD=1)"
else
  pnpm install --frozen-lockfile > "$LOG_DIR/install.log" 2>&1 \
    || { tail -n 25 "$LOG_DIR/install.log"; fail "pnpm install --frozen-lockfile (if you just added playwright, run pnpm install and commit the lockfile)"; }
  pass "pnpm install --frozen-lockfile"
  pnpm build > "$LOG_DIR/build.log" 2>&1 || { tail -n 25 "$LOG_DIR/build.log"; fail "pnpm build"; }
  pass "pnpm build (every package)"
  pnpm typecheck > "$LOG_DIR/typecheck.log" 2>&1 || { tail -n 25 "$LOG_DIR/typecheck.log"; fail "pnpm typecheck"; }
  pass "pnpm typecheck"
  pnpm lint:no-any > "$LOG_DIR/lint.log" 2>&1 || { cat "$LOG_DIR/lint.log"; fail "pnpm lint:no-any"; }
  pass "no 'any' in shared-types"
fi
[ -f packages/orchestrator/dist/index.js ] || fail "packages/orchestrator/dist/index.js is missing: run pnpm build (or drop P11_SKIP_BUILD)"
[ -f packages/streaming/dist/server.js ] || fail "packages/streaming/dist/server.js is missing: run pnpm build (or drop P11_SKIP_BUILD)"
echo

# --------------------------------------------------------------------------
# 3. Browser
# --------------------------------------------------------------------------
echo "== Phase 11 verify: browser =="
if [ "${P11_PLAYWRIGHT_WITH_DEPS:-0}" = "1" ]; then
  can_root || fail "P11_PLAYWRIGHT_WITH_DEPS=1 needs root or passwordless sudo"
  run_root env "PATH=$PATH" pnpm exec playwright install-deps chromium > "$LOG_DIR/playwright-deps.log" 2>&1 \
    || { tail -n 20 "$LOG_DIR/playwright-deps.log"; fail "playwright install-deps chromium"; }
  pass "Chromium system libraries installed"
fi
if [ "${P11_SKIP_BROWSER_INSTALL:-0}" = "1" ]; then
  note "SKIPPED playwright install (P11_SKIP_BROWSER_INSTALL=1)"
else
  # The download is ~200 MB from Playwright's CDNs. Playwright's own idle timeout is 30 s, which a VM with a slow or
  # half-working route (a dead IPv6 path makes each connection attempt burn seconds before IPv4 is tried) can exceed
  # before the first byte arrives. So: a longer timeout, IPv4 addresses tried first, and a few retries.
  export PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT="${PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT:-120000}"
  PW_INSTALLED=0
  for PW_ATTEMPT in 1 2 3; do
    if NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--dns-result-order=ipv4first" \
      pnpm exec playwright install chromium >> "$LOG_DIR/playwright-install.log" 2>&1; then
      PW_INSTALLED=1
      break
    fi
    note "playwright install chromium failed (attempt ${PW_ATTEMPT} of 3)"
    sleep 5
  done
  if [ "$PW_INSTALLED" != "1" ]; then
    tail -n 20 "$LOG_DIR/playwright-install.log"
    echo "  This host could not download Chromium. Check which Playwright hosts it can reach:"
    echo "    curl -4 -sS -m 15 -o /dev/null -w '%{http_code}\\n' https://cdn.playwright.dev/"
    echo "    curl -4 -sS -m 15 -o /dev/null -w '%{http_code}\\n' https://storage.googleapis.com/"
    echo "  Then either set PLAYWRIGHT_DOWNLOAD_HOST to a mirror that works from here, or put a Chromium on the machine"
    echo "  and run this with P11_SKIP_BROWSER_INSTALL=1 P11_CHROMIUM_PATH=/path/to/chromium."
    fail "playwright install chromium"
  fi
  pass "Chromium installed for Playwright"
fi
CHROMIUM_PATH="${P11_CHROMIUM_PATH:-}" node --input-type=module -e '
  import { chromium } from "playwright";
  const exe = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  await browser.close();
' > "$LOG_DIR/browser-launch.log" 2>&1 \
  || { tail -n 15 "$LOG_DIR/browser-launch.log"; echo "  If libraries are missing: sudo env \"PATH=\$PATH\" pnpm exec playwright install-deps chromium"; fail "Chromium does not start"; }
pass "Chromium starts"
echo

# --------------------------------------------------------------------------
# 4. Stack
# --------------------------------------------------------------------------
echo "== Phase 11 verify: stack =="
VITE_ORCHESTRATOR_URL="$ORCH_URL" VITE_STREAMING_URL="$STREAM_URL" \
  pnpm --filter @live/web exec vite build --outDir "$LOG_DIR/web" --emptyOutDir > "$LOG_DIR/web-build.log" 2>&1 \
  || { tail -n 20 "$LOG_DIR/web-build.log"; fail "vite build of the web app for this run"; }
pass "web app built against ${ORCH_URL} and ${STREAM_URL}"

./scripts/ensure-proxy-network.sh > "$LOG_DIR/proxy-network.log" 2>&1 || { cat "$LOG_DIR/proxy-network.log"; fail "ensure-proxy-network.sh"; }
docker compose up -d redis traefik > "$LOG_DIR/compose-up.log" 2>&1 \
  && pass "docker compose up (redis, traefik)" \
  || { cat "$LOG_DIR/compose-up.log"; fail "docker compose up"; }
wait_until 40 bash -c "[ \"\$(docker compose exec -T redis redis-cli ping 2>/dev/null | tr -d '\\r')\" = PONG ]" \
  && pass "Redis answers PING" \
  || fail "Redis did not answer PING"

sandbox_ids > "$BASELINE_FILE"

start_bg STREAM_PID "$LOG_DIR/streaming.log" env PORT="$STREAM_PORT" WEB_ORIGIN="$WEB_ORIGIN" node packages/streaming/dist/server.js
wait_until 30 stream_healthy || fail "the streaming server never answered on ${STREAM_URL}"
pass "streaming server answers on ${STREAM_URL}"

P11_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
P11_PASSWORD="alice-$(node -e 'console.log(require("crypto").randomBytes(6).toString("hex"))')"
P11_USERS="$(P11_PASSWORD="$P11_PASSWORD" node --input-type=module -e '
  const { hashPassword } = await import("./packages/orchestrator/dist/index.js");
  console.log(JSON.stringify([{ id: "u_alice", username: "alice", passwordHash: await hashPassword(process.env.P11_PASSWORD) }]));
')"
start_bg ORCH_PID "$LOG_DIR/orchestrator.log" env \
  ORCHESTRATOR_HOST="127.0.0.1" \
  ORCHESTRATOR_PORT="$ORCH_PORT" \
  REDIS_URL="redis://127.0.0.1:${REDIS_HOST_PORT}" \
  REDIS_KEY_PREFIX="$REDIS_PREFIX" \
  SANDBOX_IMAGE="$SANDBOX_IMAGE" \
  WEB_BASE_URL="$WEB_ORIGIN" \
  ORCHESTRATOR_AUTH_MODE="required" \
  ORCHESTRATOR_AUTH_SECRET="$P11_SECRET" \
  ORCHESTRATOR_AUTH_USERS="$P11_USERS" \
  MAX_SESSIONS_PER_USER="3" \
  SESSION_IDLE_TIMEOUT_MS="600000" \
  node packages/orchestrator/dist/index.js
for ((i = 0; i < 60; i++)); do
  alive "$ORCH_PID" || fail "the orchestrator exited during startup"
  orch_healthy && break
  sleep 1
done
orch_healthy || fail "the orchestrator never became healthy on ${ORCH_URL}"
pass "orchestrator answers on ${ORCH_URL} (authentication required)"

start_bg WEB_PID "$LOG_DIR/web.log" pnpm --filter @live/web exec vite preview --outDir "$LOG_DIR/web" --host 127.0.0.1 --port "$WEB_PORT" --strictPort
wait_until 30 web_healthy || fail "the web app never answered on port ${WEB_PORT}"
pass "web app served at ${WEB_ORIGIN}"
echo

# --------------------------------------------------------------------------
# 5. Browser spec
# --------------------------------------------------------------------------
echo "== Phase 11 verify: browser spec (real Chromium, real sandbox) =="
PREVIEW_CHECK=1
if [ "$TRAEFIK_HTTP_PORT" != "80" ]; then
  PREVIEW_CHECK=0
  note "preview checks skipped: the orchestrator's preview URLs carry no port, so they need Traefik on port 80 (P11_TRAEFIK_PORT=${TRAEFIK_HTTP_PORT})"
fi
set +e
env \
  P11_WEB_URL="$WEB_ORIGIN" \
  P11_ORCH_URL="$ORCH_URL" \
  P11_USER="alice" \
  P11_PASSWORD="$P11_PASSWORD" \
  P11_PREVIEW_CHECK="$PREVIEW_CHECK" \
  P11_SHOTS_DIR="$LOG_DIR/shots" \
  P11_MONACO_DIR="${P11_MONACO_DIR:-}" \
  P11_CHROMIUM_PATH="${P11_CHROMIUM_PATH:-}" \
  P11_HEADED="${P11_HEADED:-0}" \
  node phases/p11-host-workspace/e2e/host.e2e.mjs 2>&1 | tee "$LOG_DIR/e2e.log"
SPEC_RC="${PIPESTATUS[0]}"
set -e
[ "$SPEC_RC" = "0" ] || fail "the browser spec failed (details above; screenshots in ${LOG_DIR}/shots)"
pass "browser spec"
echo

# --------------------------------------------------------------------------
# 6. Nothing left behind
# --------------------------------------------------------------------------
echo "== Phase 11 verify: cleanup =="
wait_until 30 bash -c "[ -z \"\$(comm -13 '$BASELINE_FILE' <(docker ps -aq --filter label=live.session-id | sort))\" ]" \
  && pass "the sandbox container is gone after End session" \
  || fail "a sandbox container from this run is still present: $(new_sandboxes | tr '\n' ' ')"
LEFT_KEYS="$(rcli --scan --pattern "${REDIS_PREFIX}session:*" | wc -l | tr -d ' ')"
[ "$LEFT_KEYS" = "0" ] \
  && pass "no session record is left in Redis" \
  || fail "${LEFT_KEYS} session record(s) from this run are still in Redis"
echo

echo "== Phase 11 verify: PASSED =="