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
# Count REAL scan sessions. pgrep -f matches command lines, and tsx runs each scanner as TWO
# processes: the wrapper `node .../tsx/dist/cli.mjs src/scan.ts ...` and the child
# `node --import .../loader.mjs src/scan.ts ...` it spawns. Both carry `src/scan.ts`, so a plain
# `pgrep -fc 'src/scan\.ts'` reports 6 for 3 healthy sessions - which reads as duplicates and sends
# you hunting for a bug that is not there. Count the CHILD of each pair instead (it carries the
# loader flag), exactly one per session. Distinct --config would hide a real duplicate: two copies
# of mainnet.json collapse to one unique string.
RAW="$(pgrep -af 'src/scan\.ts' 2>/dev/null || true)"
SESSIONS="$(printf '%s\n' "$RAW" | grep -cE -- '--import|--loader' || true)"
SESSIONS="${SESSIONS:-0}"
echo "scan sessions: ${SESSIONS} (3 expected: mainnet, base, bsc)"
# Each session contributes its --config twice (wrapper + child), so more than two occurrences of the
# same config means a genuine duplicate process, unlike the wrapper/child pair.
printf '%s\n' "$RAW" | grep -o -- '--config [^ ]*' | sort | uniq -c | awk '$1 > 2 { print "  DUPLICATE: " $2 " x" int($1/2) }'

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
  # The round log carries more than rounds: a cleared round also writes an `opportunity` event
  # and a `paper_round` event, and a crash can leave a partial line. `wc -l` counted all of them
  # (16,784 lines vs 16,754 rounds on mainnet), so count parsed `type:"round"` rows the same way
  # the report does - an unreadable line is skipped, not guessed at.
  counts="$(node -e '
    const fs = require("fs");
    let rounds = 0, routable = 0, blind = 0;
    for (const line of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.type !== "round") continue;
      rounds++;
      if (row.routable > 0) routable++;
      else if (row.routable === 0) blind++;
    }
    console.log(rounds, routable, blind);
  ' "$f")"
  read -r total routable blind <<< "$counts"
  printf '  %-9s rounds=%-6s routable=%-6s blind=%s\n' "$chain" "${total:-0}" "${routable:-0}" "${blind:-0}"
done

echo ""
echo "=== band so far ==="
npm run --silent paper:report -- "$LEDGER_DIR" 2>&1 | sed -n '1,40p' || true
