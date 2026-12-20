#!/usr/bin/env bash
# Container smoke test for the adapter image (CI job "image"; also runs locally).
#   scripts/ci-smoke.sh <image> [postgres-url]
# Uses throw-away config and dummy secrets generated here; no real secret is needed or printed.
# The optional postgres URL (a throw-away CI database) runs a second start against the Postgres store.
set -euo pipefail

IMAGE="${1:?usage: ci-smoke.sh <image> [postgres-url]}"
PG_URL="${2:-}"
PORT="${SMOKE_PORT:-18790}"
WORK="$(mktemp -d)"
NAME="adapter-smoke-$$"
fail() { echo "SMOKE FAIL: $*" >&2; docker logs "$NAME" 2>&1 | tail -20 >&2 || true; exit 1; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

echo "== 1. image metadata"
user="$(docker image inspect "$IMAGE" --format '{{.Config.User}}')"
[ "$user" = "65532:65532" ] || fail "image user is '$user', expected 65532:65532 (non-root)"
echo "user: $user"

echo "== 2. image contents"
cid="$(docker create "$IMAGE")"
docker export "$cid" | tar -t > "$WORK/files.txt"
docker rm "$cid" >/dev/null
for f in app/src/main.ts app/scripts/outbox.ts app/scripts/audit.ts app/node_modules/pg/package.json app/node_modules/zod/package.json app/package-lock.json; do
  grep -qx "$f" "$WORK/files.txt" || fail "missing $f"
done
if grep -E '^app/(test|config)/|^app/\.env|\.key$|\.pem$|\.sqlite|^app/node_modules/(typescript|@types)/.+' "$WORK/files.txt" | grep -v '^etc/ssl/' > "$WORK/bad.txt"; then
  fail "unexpected files in image: $(head -5 "$WORK/bad.txt" | tr '\n' ' ')"
fi
echo "app files: $(grep -c '^app/' "$WORK/files.txt"); no tests, configs, keys, state files or dev packages"

# Throw-away secrets (random dummy values) and config. Readable by the image's user 65532.
mkdir -m 755 "$WORK/secrets" "$WORK/config"
for t in a b; do
  printf '{"api_key":"%s","api_secret":"%s"}' "$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')" "$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$WORK/secrets/tenant-$t-erp-api.json"
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$WORK/secrets/tenant-$t-webhook-secret"
done
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$WORK/secrets/client-smoke.key"
write_config() { # $1 = store JSON, $2 = audit sink (default file)
  cat > "$WORK/config/adapter.json" <<JSON
{ "listen": { "host": "127.0.0.1", "port": $PORT }, "secretsDir": "/run/secrets/mymark-adapter", "auditLogPath": "/data/audit.jsonl",
  "store": $1, "audit": { "sink": "${2:-file}" }, "rateLimit": {},
  "tenants": {
    "tenant-a": { "baseUrl": "https://tenant-a.invalid", "company": "A", "credentialsRef": "file:tenant-a-erp-api.json", "webhookSecretRef": "file:tenant-a-webhook-secret" },
    "tenant-b": { "baseUrl": "https://tenant-b.invalid", "company": "B", "credentialsRef": "file:tenant-b-erp-api.json", "webhookSecretRef": "file:tenant-b-webhook-secret" } },
  "clients": { "smoke": { "secretRefs": ["file:client-smoke.key"], "scopes": ["events:read"], "tenants": ["tenant-a"] } },
  "subscribers": [] }
JSON
  chmod 644 "$WORK/secrets/"* "$WORK/config/adapter.json"
}
start() { # read-only root filesystem; only /data (tmpfs) is writable
  docker run -d --name "$NAME" --network host --read-only --tmpfs /data:uid=65532,gid=65532,mode=700 --cap-drop ALL --security-opt no-new-privileges \
    -v "$WORK/config:/config:ro" -v "$WORK/secrets:/run/secrets/mymark-adapter:ro" "$IMAGE" >/dev/null
  for _ in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/health" || true)"
    [ "$code" = "200" ] && return 0
    docker ps -q --filter "name=$NAME" | grep -q . || fail "container exited"
    sleep 1
  done
  fail "/health did not return 200"
}
node_in() { docker exec "$NAME" /nodejs/bin/node --disable-warning=ExperimentalWarning "$@"; }

echo "== 3. SQLite store, read-only root filesystem, all capabilities dropped"
write_config '{ "kind": "sqlite", "path": "/data/state.sqlite" }'
start
echo "/health: 200"
[ "$(node_in -e 'process.stdout.write(String(process.getuid()))')" = "65532" ] || fail "process is not running as uid 65532"
echo "process uid: 65532"
node_in -e 'try { require("fs").writeFileSync("/app/x", "x"); process.exit(1) } catch (e) { process.exit(e.code === "EROFS" ? 0 : 1) }' || fail "root filesystem is writable"
echo "write to /app: refused (EROFS)"
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/erp/v1/events")" = "401" ] || fail "unauthenticated request was not refused"
echo "unauthenticated /erp/v1/events: 401"
node_in scripts/outbox.ts list-dead | tail -1 | grep -qx '0 dead deliveries' || fail "operator tool did not run"
echo "operator tool: '0 dead deliveries'"
docker logs "$NAME" 2>&1 | grep -q '(sqlite store, file audit) listening' || fail "start-up line missing"
node_in scripts/audit.ts verify | tail -1 | grep -qx '1 chains intact' || fail "audit verify failed on the file sink"
echo "audit verify (file sink): '1 chains intact'"
docker rm -f "$NAME" >/dev/null

if [ -n "$PG_URL" ]; then
  echo "== 4. Postgres store"
  printf '%s' "$PG_URL" > "$WORK/secrets/adapter-postgres-url"
  write_config '{ "kind": "postgres", "urlRef": "file:adapter-postgres-url", "poolMax": 2 }' store
  start
  echo "/health: 200"
  docker logs "$NAME" 2>&1 | grep -q '(postgres store, store audit) listening' || fail "did not start on the Postgres store"
  node_in scripts/outbox.ts list-dead | tail -1 | grep -qx '0 dead deliveries' || fail "operator tool did not run against Postgres"
  echo "operator tool against Postgres: '0 dead deliveries'"
  curl -s -o /dev/null "http://127.0.0.1:$PORT/erp/v1/events"   # a refused request writes one audit record
  sleep 1
  node_in scripts/audit.ts verify | tail -1 | grep -Eqx '[1-9][0-9]* chains intact' || fail "audit verify failed on the store sink"
  echo "audit verify (store sink, Postgres): intact"
  if docker logs "$NAME" 2>&1 | grep -qF "$PG_URL"; then fail "database URL appeared in the logs"; fi
  docker rm -f "$NAME" >/dev/null
fi

echo "SMOKE OK: $IMAGE"
