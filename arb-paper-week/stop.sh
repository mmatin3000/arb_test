#!/usr/bin/env bash
# Stops the paper experiment. Data already written is kept; nothing is deleted.
set -uo pipefail

cd "$(dirname "$0")"

PID_FILE="logs/paper-week.pid"

if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE")"
  if kill -0 "$PID" 2>/dev/null; then
    # Kill the whole tree: the runner plus its three scan.ts children. Killing only the parent
    # would leave scanners appending to the ledgers with nobody watching them.
    pkill -TERM -P "$PID" 2>/dev/null || true
    kill -TERM "$PID" 2>/dev/null || true
    sleep 3
    kill -KILL "$PID" 2>/dev/null || true
    echo "stopped runner pid $PID"
  else
    echo "runner pid $PID was not running"
  fi
  rm -f "$PID_FILE"
else
  echo "no pid file"
fi

# Belt and braces: a scanner left behind would keep appending to the ledger.
LEFT="$(pgrep -f 'src/scan\.ts' 2>/dev/null | wc -l | tr -d ' ')"
if [ "${LEFT:-0}" -gt 0 ]; then
  echo "stopping $LEFT leftover scanner(s)"
  pkill -TERM -f 'src/scan\.ts' 2>/dev/null || true
  sleep 2
  pkill -KILL -f 'src/scan\.ts' 2>/dev/null || true
fi

echo ""
echo "Data is kept. Inspect it with:  ./status.sh"
echo "Continue later with:            ./run-week.sh"
