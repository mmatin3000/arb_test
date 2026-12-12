#!/usr/bin/env bash
# Shows whether the experiment is alive and, if round telemetry exists, whether it is actually
# scanning (routable > 0) or blind (routable == 0). "No trades" alone proves nothing.
set -uo pipefail

cd "$(dirname "$0")"

PID_FILE="logs/paper-week.pid"
LEDGER_DIR="logs/paper-week"

echo "=== process ==="
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "runner alive: pid $(cat "$PID_FILE")"
else
  echo "runner NOT running (or no pid file)."
fi
SESSIONS="$(pgrep -fc 'src/scan\.ts' 2>/dev/null || true)"
echo "scan sessions: ${SESSIONS:-0} (3 expected: mainnet, base, bsc)"

echo ""
echo "=== files ==="
if [ -d "$LEDGER_DIR" ]; then
  ls -lh "$LEDGER_DIR" 2>/dev/null | tail -n +2 || true
else
  echo "no ledger directory yet: $LEDGER_DIR"
fi

echo ""
echo "=== rounds actually scanned (per chain) ==="
for f in "$LEDGER_DIR"/*.rounds.jsonl; do
  [ -e "$f" ] || continue
  chain="$(basename "$f" | cut -d- -f1)"
  total="$(wc -l < "$f" | tr -d ' ')"
  # grep -c prints "0" AND exits 1 when nothing matches, so `|| echo 0` appended a second 0 and
  # the line printed as two. Capture once and let the fallback only supply a value when empty.
  routable="$(grep -c '"routable":[1-9]' "$f" 2>/dev/null)" || true
  blind="$(grep -c '"routable":0' "$f" 2>/dev/null)" || true
  routable="${routable:-0}"
  blind="${blind:-0}"
  printf '  %-9s rounds=%-6s routable=%-6s blind=%s\n' "$chain" "$total" "$routable" "$blind"
done

echo ""
echo "=== band so far ==="
npm run --silent paper:report -- "$LEDGER_DIR" 2>&1 | sed -n '1,40p' || true
