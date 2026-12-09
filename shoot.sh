#!/usr/bin/env bash
# shoot.sh -- render the dashboard and take the three screenshots the gate wants.
#
#   ./shoot.sh [--entry <repo>] [--chrome <path>]
#
# The page is opened from disk with no network. Each shot is the page in one state:
#   screenshots/1-board.png     the board, sorted by rank, no filter
#   screenshots/2-detail.png    one protocol's detail view open, over the board
#   screenshots/3-filtered.png  the board filtered to the early lane, verdict farm
#
# The size window is 1440x900: the gate's long side cap is 1440 and its short side floor is 800,
# and 900 leaves the header, the evidence strip, the reconciliation and the board's first rows
# in one frame. Each file is then checked against the 512 KiB cap.
set -euo pipefail

ENTRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHROME=""
OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --entry) ENTRY="$(cd "$2" && pwd)"; shift 2 ;;
    --chrome) CHROME="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) echo "shoot: unknown argument $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$CHROME" ]]; then
  for c in "$HOME/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome" \
           "$(command -v chromium 2>/dev/null)" "$(command -v google-chrome 2>/dev/null)" \
           "$(command -v google-chrome-stable 2>/dev/null)" "$(command -v chromium-browser 2>/dev/null)"; do
    [[ -n "$c" && -x "$c" ]] && { CHROME="$c"; break; }
  done
fi
[[ -n "$CHROME" ]] || { echo "shoot: no headless browser found (pass --chrome)" >&2; exit 2; }

SNAP="${SNAP:-$ENTRY/../kit/token-radar-01-kit/input/snapshot.json}"
OUT="${OUT:-$ENTRY/.shoot}"
rm -rf "$OUT"; mkdir -p "$OUT"

echo "shoot: rendering into $OUT"
MAKEFUN_OUTPUT_DIR="$OUT" node "$ENTRY/main.ts" --input "$SNAP" 2>/dev/null

SHOTS="$ENTRY/screenshots"
mkdir -p "$SHOTS"
W=1440
H=900

shoot() {
  local hash="$1" file="$2" label="$3"
  local url="file://$OUT/dashboard/index.html"
  [[ -n "$hash" ]] && url="$url#$hash"
  "$CHROME" --headless --disable-gpu --no-sandbox --hide-scrollbars \
    --force-device-scale-factor=1 --virtual-time-budget=6000 \
    --window-size=$W,$H --screenshot="$SHOTS/$file" "$url" >/dev/null 2>&1
  local size
  size=$(stat -c%s "$SHOTS/$file")
  printf '  %-18s %7d bytes  %s\n' "$file" "$size" "$label"
  if [[ $size -gt 524288 ]]; then echo "  ERROR $file is over the 512 KiB gate cap" >&2; return 1; fi
}

# The first row's slug, so the detail shot always opens a real protocol.
FIRST=$(python3 - "$OUT/board.json" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))['rows']
print(rows[0]['slug'])
PY
)
# A lane and verdict pair that leaves a visible, readable slice on one screen.
SPLIT=$(python3 - "$OUT/board.json" <<'PY'
import json, sys
from collections import Counter
rows = json.load(open(sys.argv[1]))['rows']
best = None
for lane in ('early', 'watchlist', 'off-list'):
    for v in ('farm', 'marginal', 'skip'):
        n = sum(1 for r in rows if r['lane'] == lane and r['verdict'] == v)
        if 6 <= n <= 14 and (best is None or n > best[0]):
            best = (n, lane, v)
print('lane=%s&v=%s' % (best[1], best[2]) if best else 'lane=early&v=farm')
PY
)

shoot ""                      "1-board.png"    "the board, ranked"
shoot "p=$FIRST"              "2-detail.png"   "detail view of $FIRST"
shoot "$SPLIT" \
                              "3-filtered.png" "filtered: $SPLIT"

echo "shoot: three screenshots written to $SHOTS"
ls -l "$SHOTS"
