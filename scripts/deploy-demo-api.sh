#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="${SOURCE_DIR:-$ROOT/demo-api}"
LIVE_ROOT="${LIVE_ROOT:-/opt/hoodgate/demo-api}"
LIVE_DIR="$LIVE_ROOT/dist"
SERVICE="${SERVICE:-hoodgate-demo-api}"
LOCAL_BASE_URL="${LOCAL_BASE_URL:-http://127.0.0.1:3005}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL-https://hoodgate.net}"
KEEP_BACKUPS="${KEEP_BACKUPS:-2}"
SKIP_GATES="${SKIP_GATES:-0}"

[[ "$SERVICE" =~ ^[A-Za-z0-9_.@-]+$ ]] || {
  echo "invalid systemd service name: $SERVICE" >&2
  exit 2
}
[[ "$KEEP_BACKUPS" =~ ^[1-9][0-9]*$ ]] || { echo "KEEP_BACKUPS must be a positive integer" >&2; exit 2; }
[[ $EUID -eq 0 ]] || { echo "run as root so artifacts and systemd can be updated safely" >&2; exit 2; }

for command in curl flock install mv node python3 sha256sum stat systemctl; do
  command -v "$command" >/dev/null || { echo "required command not found: $command" >&2; exit 2; }
done

[[ -d "$LIVE_ROOT" && ! -L "$LIVE_ROOT" ]] || { echo "$LIVE_ROOT must be a real directory" >&2; exit 2; }
exec 9>"$LIVE_ROOT/.deploy.lock"
flock -n 9 || { echo "another demo-api deployment is already running" >&2; exit 2; }

stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
stage="$LIVE_ROOT/dist.new.$stamp"
backup="$LIVE_ROOT/dist.prev.$stamp"
failed="$LIVE_ROOT/dist.failed.$stamp"
manifest="$LIVE_ROOT/release.$stamp.sha256"
metadata="$LIVE_ROOT/release.$stamp.meta"
verify_dir="$(mktemp -d)"


atomic_exchange() {
  python3 - "$1" "$2" <<'PY'
import ctypes
import os
import sys

left, right = map(os.fsencode, sys.argv[1:])
libc = ctypes.CDLL(None, use_errno=True)
renameat2 = getattr(libc, "renameat2", None)
if renameat2 is None:
    raise SystemExit("renameat2 is unavailable; refusing a non-atomic deployment")
renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
renameat2.restype = ctypes.c_int
AT_FDCWD = -100
RENAME_EXCHANGE = 2
if renameat2(AT_FDCWD, left, AT_FDCWD, right, RENAME_EXCHANGE) != 0:
    error = ctypes.get_errno()
    raise OSError(error, os.strerror(error), (os.fsdecode(left), os.fsdecode(right)))
PY
}

wait_for_health() {
  local base="$1" attempts="${2:-20}" code=""
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if code="$(curl -sS -o "$verify_dir/health.json" -w '%{http_code}' --connect-timeout 3 --max-time 8 "$base/health" 2>/dev/null)" \
      && [[ "$code" == "200" ]] \
      && node -e 'const fs=require("node:fs"); const body=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(body.status!=="ok") process.exit(1)' "$verify_dir/health.json"; then
      return 0
    fi
    sleep 1
  done
  echo "health check failed for $base (last status ${code:-000})" >&2
  return 1
}

check_http_surface() {
  local base="$1" label="$2" code=""
  curl -fsS -D "$verify_dir/$label.root.headers" -o "$verify_dir/$label.root.html" --max-time 15 "$base/"
  grep -qi '^content-security-policy:.*script-src '\''self'\''' "$verify_dir/$label.root.headers"
  grep -qi '^x-frame-options: DENY' "$verify_dir/$label.root.headers"
  if grep -qi '^x-powered-by:' "$verify_dir/$label.root.headers"; then
    echo "$label response exposes X-Powered-By" >&2
    return 1
  fi

  curl -fsS --max-time 15 "$base/client.js" -o "$verify_dir/$label.client.js"
  curl -fsS --max-time 15 "$base/site.css" -o "$verify_dir/$label.site.css"
  grep -q 'eth_requestAccounts' "$verify_dir/$label.client.js"
  test -s "$verify_dir/$label.site.css"

  code="$(curl -sS -o "$verify_dir/$label.challenge.json" -D "$verify_dir/$label.challenge.headers" -w '%{http_code}' \
    --max-time 15 -X POST "$base/api/v1/intelligence" -H 'Content-Type: application/json' --data '{"ticker":"NVDA","tier":"analysis"}')"
  [[ "$code" == "402" ]]
  grep -qi '^payment-required:' "$verify_dir/$label.challenge.headers"

  code="$(curl -sS -o "$verify_dir/$label.method.json" -D "$verify_dir/$label.method.headers" -w '%{http_code}' \
    --max-time 15 "$base/api/v1/intelligence")"
  [[ "$code" == "405" ]]
  grep -qi '^allow: POST' "$verify_dir/$label.method.headers"

  code="$(curl -sS -o "$verify_dir/$label.malformed.json" -w '%{http_code}' --max-time 15 \
    -X POST "$base/api/v1/intelligence" -H 'Content-Type: application/json' --data '{')"
  [[ "$code" == "400" ]]
}

rollback() {
  local exit_code=$?
  trap - ERR INT TERM
  set +e
  local previous=""
  if [[ -f "$LIVE_DIR/.hoodgate-release" ]] \
    && [[ "$(cat "$LIVE_DIR/.hoodgate-release" 2>/dev/null)" == "$stamp" ]]; then
    if [[ -d "$backup" ]]; then
      previous="$backup"
    elif [[ -d "$stage" ]]; then
      previous="$stage"
    fi
  fi
  if [[ -n "$previous" && -d "$LIVE_DIR" ]]; then
    echo "deployment verification failed; atomically restoring $previous" >&2
    if atomic_exchange "$LIVE_DIR" "$previous"; then
      mv "$previous" "$failed" 2>/dev/null || true
      systemctl restart "$SERVICE"
      wait_for_health "$LOCAL_BASE_URL" 20 || {
        echo "CRITICAL: rollback artifact restored but $SERVICE is not healthy" >&2
        systemctl status "$SERVICE" --no-pager >&2 || true
      }
    else
      echo "CRITICAL: atomic rollback failed; preserving both release directories" >&2
      systemctl status "$SERVICE" --no-pager >&2 || true
    fi
  fi
  [[ -d "$stage" ]] && rm -rf "$stage"
  rm -rf "$verify_dir"
  exit "$exit_code"
}
trap rollback ERR INT TERM

if [[ "$SKIP_GATES" != "1" ]]; then
  echo "==> running full pre-deploy gates"
  (cd "$ROOT" && bash scripts/ci-smoke.sh)
fi

echo "==> staging release $stamp"
for artifact in server.cjs client.js site.css; do
  [[ -f "$SOURCE_DIR/dist/$artifact" && ! -L "$SOURCE_DIR/dist/$artifact" ]] || {
    echo "missing or unsafe artifact: $SOURCE_DIR/dist/$artifact" >&2
    exit 1
  }
done
[[ -d "$LIVE_DIR" && ! -L "$LIVE_DIR" ]] || { echo "$LIVE_DIR must be a real directory" >&2; exit 1; }
install -d -m 755 -o root -g hoodgate "$LIVE_ROOT"
install -d -m 755 -o root -g hoodgate "$stage"
install -m 644 -o root -g hoodgate \
  "$SOURCE_DIR/dist/server.cjs" "$SOURCE_DIR/dist/client.js" "$SOURCE_DIR/dist/site.css" "$stage/"
printf '%s\n' "$stamp" > "$stage/.hoodgate-release"
chmod 644 "$stage/.hoodgate-release"

[[ "$(stat -c %d "$LIVE_DIR")" == "$(stat -c %d "$stage")" ]] || {
  echo "live and staged releases are on different filesystems; atomic exchange is impossible" >&2
  exit 1
}
(cd "$stage" && sha256sum server.cjs client.js site.css) | tee "$manifest"
{
  printf 'deployed_at=%s\n' "$stamp"
  printf 'source_commit=%s\n' "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
  if git -C "$ROOT" diff --quiet --ignore-submodules HEAD -- 2>/dev/null \
    && [[ -z "$(git -C "$ROOT" ls-files --others --exclude-standard 2>/dev/null)" ]]; then
    printf 'source_state=clean\n'
  else
    printf 'source_state=dirty\n'
  fi
} > "$metadata"
chmod 644 "$metadata"

systemctl is-active --quiet "$SERVICE"
echo "==> atomically activating release $stamp"
atomic_exchange "$LIVE_DIR" "$stage"
mv "$stage" "$backup"
systemctl restart "$SERVICE"

wait_for_health "$LOCAL_BASE_URL" 20
check_http_surface "$LOCAL_BASE_URL" local
if [[ -n "$PUBLIC_BASE_URL" ]]; then
  wait_for_health "$PUBLIC_BASE_URL" 20
  check_http_surface "$PUBLIC_BASE_URL" public
fi

trap - ERR INT TERM
rm -rf "$verify_dir"

shopt -s nullglob
backups=("$LIVE_ROOT"/dist.prev.*)
if (( ${#backups[@]} > KEEP_BACKUPS )); then
  mapfile -t backups < <(printf '%s\n' "${backups[@]}" | sort -r)
  for ((index = KEEP_BACKUPS; index < ${#backups[@]}; index++)); do
    rm -rf "${backups[$index]}"
  done
fi

echo "deployment succeeded"
echo "release=$stamp"
echo "backup=$backup"
echo "manifest=$manifest"
echo "metadata=$metadata"
