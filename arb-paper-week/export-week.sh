#!/usr/bin/env bash
# Packs the experiment's data into one file you can copy off the server.
#
# Produces: exports/paper-week-<stamp>.tar.gz
#   - every ledger and every round log (the raw evidence)
#   - summary.json   the band per chain, machine-readable
#   - summary.txt    the same, human-readable
#   - manifest.txt   file list + sizes + sha256, so a partial copy is detectable
#
# Deliberately NOT included: node_modules, your configs with any endpoints you edited.
set -euo pipefail

cd "$(dirname "$0")"

LEDGER_DIR="${1:-logs/paper-week}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="exports"
BUNDLE="$OUT_DIR/paper-week-$STAMP"
TARBALL="$OUT_DIR/paper-week-$STAMP.tar.gz"

if [ ! -d "$LEDGER_DIR" ]; then
  echo "no such ledger directory: $LEDGER_DIR" >&2
  echo "usage: ./export-week.sh [ledger-dir]" >&2
  exit 1
fi

mkdir -p "$BUNDLE"

echo "collecting raw evidence..."
# Keep the directory shape so a reader can tell which file is which chain's segment.
cp -a "$LEDGER_DIR"/. "$BUNDLE"/

echo "writing summaries..."
if ! npm run --silent paper:report -- "$LEDGER_DIR" --json > "$BUNDLE/summary.json" 2>"$BUNDLE/summary.err"; then
  echo "  ! the report failed; see summary.err" >&2
fi
npm run --silent paper:report -- "$LEDGER_DIR" > "$BUNDLE/summary.txt" 2>&1 || true

echo "writing manifest..."
{
  echo "arbitrazh1 paper week export"
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host: $(uname -srm)"
  echo "ledger dir: $LEDGER_DIR"
  echo "node: $(node --version 2>/dev/null || echo unknown)"
  echo ""
  echo "sha256  bytes  file"
  find "$BUNDLE" -type f ! -name manifest.txt -print0 \
    | sort -z \
    | while IFS= read -r -d '' f; do
        sum="$(sha256sum "$f" | cut -d' ' -f1)"
        size="$(stat -c%s "$f")"
        printf '%s  %s  %s\n' "$sum" "$size" "${f#"$BUNDLE"/}"
      done
} > "$BUNDLE/manifest.txt"

tar -czf "$TARBALL" -C "$OUT_DIR" "paper-week-$STAMP"

SIZE="$(du -h "$TARBALL" | cut -f1)"
echo ""
echo "done: $TARBALL ($SIZE)"
echo ""
echo "Copy it to your own machine (run this ON your machine, not the server):"
echo "  scp user@server:$(pwd)/$TARBALL ."
echo "  rsync -av user@server:$(pwd)/$TARBALL ."
echo ""
echo "Then unpack and read:"
echo "  tar -xzf $(basename "$TARBALL")"
echo "  cat paper-week-$STAMP/summary.txt"
echo "  # summary.json has the same numbers per chain, for your own analysis"
