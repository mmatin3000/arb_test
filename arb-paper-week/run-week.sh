#!/usr/bin/env bash
# Starts the 7-day paper experiment and returns immediately.
# Safe to re-run after a reboot: each run writes a new segment into the same ledger directory,
# and the report pools all segments per chain into one band.
set -euo pipefail

cd "$(dirname "$0")"

DAYS="${1:-7}"
MINUTES=$(( DAYS * 24 * 60 ))
LEDGER_DIR="logs/paper-week"
PID_FILE="logs/paper-week.pid"

if ! command -v node >/dev/null 2>&1; then
  echo "node is not installed. See README.fa.md, section 1." >&2
  exit 1
fi

MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  echo "node $(node --version) is too old; this needs 20 or newer." >&2
  echo "Node 20 runs the loop on the timer; Node 22+ also enables the block trigger." >&2
  echo "See README.fa.md section 1." >&2
  exit 1
fi

if [ "$MAJOR" -lt 22 ]; then
  echo "note: node $(node --version) has no built-in WebSocket, so the block trigger is"
  echo "      unavailable and the loop will run on the timer. That is fine for a paper week."
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies (once)..."
  npm install --no-audit --no-fund
fi

mkdir -p "$LEDGER_DIR"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "Already running (pid $(cat "$PID_FILE")). Use ./status.sh to look at it, or ./stop.sh first." >&2
  exit 1
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
LOG="logs/run-$STAMP.out"

# --log-rounds is the important flag: without per-round telemetry an empty ledger cannot tell
# "the market was quiet" apart from "the RPC was dead", and a week that cannot tell them apart
# answers nothing.
nohup npm run paper:run -- \
  --minutes "$MINUTES" \
  --interval 60 \
  --ledger-dir "$LEDGER_DIR" \
  --log-rounds \
  > "$LOG" 2>&1 &

echo $! > "$PID_FILE"
sleep 3

echo "Started (pid $(cat "$PID_FILE")), $DAYS day(s) = $MINUTES minutes."
echo "  output:  $LOG"
echo "  ledgers: $LEDGER_DIR"
echo ""
echo "Check on it with:  ./status.sh"
echo "First minute of output:"
echo "------------------------------------------------------------"
sed -n '1,40p' "$LOG" 2>/dev/null || true
echo "------------------------------------------------------------"
