#!/usr/bin/env bash
# End-to-end: an API's behaviour changes, Schema-Watch catches it, and the
# result is mapped to the exact Thally API reference pages that are now stale.
#
# The API under test is Schema-Watch's own local dashboard API, as documented
# on https://schema-watch.thally.app/api. A mock serves the documented (v1)
# responses, then a v2 that drifts from the docs, the kind of change a merged
# PR in another repo, a config flag or an upstream service can cause.
#
# Usage: bash scripts/stale-docs-demo.sh [docs-index URL or file]
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INDEX="${1:-$ROOT/scripts/fixtures/docs-index.json}"
SW="npx --yes schema-watch@latest"
WORK="$(mktemp -d)"
PIDS=()
FAILURES=0

kill_tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill "$1" 2>/dev/null || true; }
cleanup() { for p in "${PIDS[@]}"; do kill_tree "$p"; done; rm -rf "$WORK"; }
trap cleanup EXIT
pass() { printf '  \033[32mok\033[0m    %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
wait_for() { for _ in $(seq 1 150); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 0.2; done; return 1; }

cd "$WORK"

# Mock of the dashboard API. v1 returns the documented examples from openapi.yaml.
cat > dashboard.mjs <<'JS'
import http from 'node:http'
const v2 = process.env.V2 === '1'
const endpoint = { id: '5cd306a4-890b-484d-8711-0983e689cd0f', method: 'GET', pathPattern: '/api/users/:id', lastSeenAt: '2026-10-20T09:49:48.442Z', latestSeverity: 'BREAKING', changeCount: 1 }
const change = { id: '388e088d-cd62-4d38-bbec-3eaaa3c60b0a', endpointId: endpoint.id, method: 'GET', pathPattern: '/api/users/:id', severity: 'BREAKING', target: 'response', changes: [{ kind: 'field-removed', path: 'email', severity: 'BREAKING', before: 'string' }], affectedFiles: ['web/src/user.js'], acknowledged: false, createdAt: '2026-10-20T09:49:48.444Z' }
const body = (url) => {
  if (url === '/api/health') return { ok: true }
  if (url === '/api/endpoints') {
    if (!v2) return [endpoint]
    // v2 drift: latestSeverity renamed to severity, changeCount becomes a string
    const { latestSeverity, changeCount, ...rest } = endpoint
    return [{ ...rest, severity: latestSeverity, changeCount: String(changeCount) }]
  }
  if (url === '/api/changes') {
    if (!v2) return [change]
    // v2 drift: affectedFiles dropped from every change
    const { affectedFiles, ...rest } = change
    return [rest]
  }
  if (url === `/api/endpoints/${endpoint.id}/changes`) return [change]
  return null
}
http.createServer((req, res) => {
  const b = body(req.url)
  res.setHeader('content-type', 'application/json')
  if (b === null) { res.statusCode = 404; res.end('{"error":"not found"}'); return }
  res.end(JSON.stringify(b))
}).listen(3101, () => console.log(v2 ? 'v2' : 'v1'))
JS

cat > schema-watch.config.json <<'JSON'
{ "target": "http://localhost:3101", "proxyPort": 4590, "apiPort": 4591, "dbPath": "./schema-watch.db", "sync": { "enabled": false } }
JSON

hit_all() {
  for p in /api/health /api/endpoints /api/changes /api/endpoints/5cd306a4-890b-484d-8711-0983e689cd0f/changes; do
    curl -fsS -o /dev/null "http://localhost:4590$p" || return 1
  done
}

echo "Stale docs from API drift (index: $INDEX)"

node dashboard.mjs > api.log 2>&1 & API=$!; PIDS+=("$API")
$SW start > proxy.log 2>&1 & PIDS+=("$!")
wait_for http://localhost:4590/api/health && pass "documented API (v1) is served through the proxy" || fail "documented API (v1) is served through the proxy"
hit_all && pass "traffic captured for all documented GET operations" || fail "traffic captured for all documented GET operations"
mkdir -p .schema-watch
$SW export --out .schema-watch/baseline.json > /dev/null 2>&1 && pass "baseline exported" || fail "baseline exported"

kill_tree "$API"; wait "$API" 2>/dev/null
V2=1 node dashboard.mjs > api.log 2>&1 & API=$!; PIDS+=("$API")
wait_for http://localhost:3101/api/health || true
hit_all && pass "v2 traffic captured" || fail "v2 traffic captured"
$SW export --out contract.json > /dev/null 2>&1
$SW check --contract contract.json --baseline .schema-watch/baseline.json --sarif schema-watch.sarif > check.log 2>&1; code=$?
[ "$code" -eq 1 ] && pass "schema-watch check fails on the drift (exit 1)" || fail "schema-watch check fails on the drift (exit $code)"

node "$ROOT/scripts/stale-docs.mjs" --sarif schema-watch.sarif --index "$INDEX" --strip-prefix /api --report stale-docs.md > /dev/null; code=$?
[ "$code" -eq 1 ] && pass "stale-docs reports affected pages (exit 1)" || fail "stale-docs reports affected pages (exit $code)"
report="$(cat stale-docs.md 2>/dev/null)"
grep -qF "## 2 API reference page(s) are now stale" <<<"$report" && pass "exactly two pages flagged" || fail "exactly two pages flagged"
grep -qF "(https://schema-watch.thally.app/api/default/endpoints/get)" <<<"$report" && pass "List captured endpoints page flagged" || fail "List captured endpoints page flagged"
grep -qF "(https://schema-watch.thally.app/api/default/changes/get)" <<<"$report" && pass "List detected changes page flagged" || fail "List detected changes page flagged"
grep -qF "latestSeverity was removed" <<<"$report" && pass "the renamed field is named" || fail "the renamed field is named"
grep -qF "affectedFiles was removed" <<<"$report" && pass "the dropped field is named" || fail "the dropped field is named"
! grep -qF "/api/default/health/get" <<<"$report" && pass "unchanged operations are not flagged" || fail "unchanged operations are not flagged"

echo
cat stale-docs.md
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && cat stale-docs.md >> "$GITHUB_STEP_SUMMARY"
echo
if [ "$FAILURES" -eq 0 ]; then echo "Demo behaves as documented."; else echo "$FAILURES check(s) failed."; exit 1; fi
