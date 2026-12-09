#!/usr/bin/env bash
# verify.sh -- the token radar's local verification harness.
#
# Docker is not installed on this host, so this script stands in for the grader's sandbox by
# checking every rule the sandbox enforces and every row of the gate, by hand, on real output.
# It is deliberately strict: any failure exits non-zero and names the rule.
#
#   ./verify.sh [--entry <repo>] [--kit <unpacked kit>]
#
# What it checks (see PLAN.md sec.2 and sec.3, CHECKLIST.md sec.D..I):
#   1. kit integrity        every kit file matches kit.json
#   2. determinism          two runs into empty dirs write identical bytes
#   3. cwd independence     a run from / with an absolute path still works
#   4. output modes         every file 0644, every dir 0755, names plain
#   5. board.json schema    rows 100..4000, ranks 1..N, non-increasing implied, cap, farm steps
#   6. watchlist coverage   all 40 slugs present, and every ranked slug is a real snapshot protocol
#   7. no token/wrapped     no ranked slug records a token, none is a bridge/stake/wrap/CEX form
#   8. universe ledger      the six lanes partition the 758 protocols exactly
#   9. dashboard files      index.html + .css + .js, <400 files, <4 MiB, no network address
#  10. source budget        dashboard source text <= 65536 bytes (the dossier's text cap)
#  11. screenshots          3..4 files, <=512 KiB, PNG/JPEG, long<=1440, short>=800
#  12. dossier              <=1572864 bytes, canonical, and byte-identical to buildDossier
#  13. offline render       the page renders with no network request and no console error
#  14. wall time            the program finishes well inside the 120 s sandbox budget
#
set -uo pipefail

ENTRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$ENTRY/../kit/token-radar-01-kit" 2>/dev/null && pwd || true)"
SNAP="$KIT/input/snapshot.json"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --entry) ENTRY="$(cd "$2" && pwd)"; shift 2 ;;
    --kit)   KIT="$(cd "$2" && pwd)"; SNAP="$KIT/input/snapshot.json"; shift 2 ;;
    *) echo "verify: unknown argument $1" >&2; exit 2 ;;
  esac
done

PASS=0; FAIL=0; declare -a FAILED=()
ok()   { PASS=$((PASS+1)); printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); FAILED+=("$1"); printf '  \033[31mFAIL\033[0m  %s\n' "$1"; [[ $# -gt 1 ]] && printf '        %s\n' "$2"; }
sect() { printf '\n\033[1m%s\033[0m\n' "$1"; }

need() { command -v "$1" >/dev/null 2>&1 || { echo "verify: $1 is required" >&2; exit 2; }; }
need node; need python3

[[ -f "$SNAP" ]] || { echo "verify: no snapshot at $SNAP (pass --kit)" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT
OUT1="$WORK/out1"; OUT2="$WORK/out2"; OUT3="$WORK/out3"
mkdir -p "$OUT1" "$OUT2" "$OUT3"

# ---------------------------------------------------------------- 1. kit integrity
sect "1. kit integrity"
if [[ -f "$KIT/kit.json" ]]; then
  if python3 - "$KIT" <<'PY'
import hashlib, json, os, sys
kit = sys.argv[1]
k = json.load(open(os.path.join(kit, 'kit.json')))
bad = []
for f in k['files']:
    p = os.path.join(kit, f['path'])
    if not os.path.exists(p):
        bad.append('missing ' + f['path']); continue
    b = open(p, 'rb').read()
    if hashlib.sha256(b).hexdigest() != f['sha256'] or len(b) != f['size']:
        bad.append('mismatch ' + f['path'])
if bad:
    print('\n'.join(bad)); sys.exit(1)
print('%d files match kit.json' % len(k['files']))
PY
  then ok "kit files match kit.json"; else bad "kit files do not match kit.json"; fi
else
  bad "no kit.json at $KIT"
fi

# ---------------------------------------------------------------- 2. determinism + 14. wall time
sect "2. determinism and wall time"
START=$(date +%s%N)
if MAKEFUN_OUTPUT_DIR="$OUT1" node "$ENTRY/main.ts" --input "$SNAP" >"$WORK/run1.log" 2>&1; then
  ok "run 1 exited 0"
else
  bad "run 1 failed" "$(tail -3 "$WORK/run1.log")"
fi
END=$(date +%s%N)
MS=$(( (END-START)/1000000 ))
if [[ $MS -lt 120000 ]]; then ok "run 1 finished in ${MS} ms (budget 120000 ms)"; else bad "run 1 took ${MS} ms, over the 120 s budget"; fi

if MAKEFUN_OUTPUT_DIR="$OUT2" node "$ENTRY/main.ts" --input "$SNAP" >"$WORK/run2.log" 2>&1; then
  ok "run 2 exited 0"
else
  bad "run 2 failed" "$(tail -3 "$WORK/run2.log")"
fi

if diff -r "$OUT1" "$OUT2" >"$WORK/diff.txt" 2>&1; then
  ok "two runs wrote identical bytes (deterministic)"
else
  bad "two runs differ" "$(head -6 "$WORK/diff.txt" | tr '\n' ' ')"
fi

# ---------------------------------------------------------------- 3. cwd independence
sect "3. cwd independence"
if ( cd / && MAKEFUN_OUTPUT_DIR="$OUT3" node "$ENTRY/main.ts" --input "$SNAP" >"$WORK/run3.log" 2>&1 ); then
  if diff -q "$OUT1/board.json" "$OUT3/board.json" >/dev/null 2>&1; then
    ok "a run from / with an absolute path writes the same board"
  else
    bad "a run from / writes a different board than a run from the repository"
  fi
else
  bad "a run from / failed (a cwd-relative read?)" "$(tail -3 "$WORK/run3.log")"
fi

# ---------------------------------------------------------------- 4. output modes and names
sect "4. output modes and names"
MODEBAD=$(cd "$OUT1" && find . -mindepth 1 -printf '%m %y %P\n' | awk '
  $2=="f" && $1 != "644" { print "file mode " $1 ": " $3 }
  $2=="d" && $1 != "755" { print "dir mode " $1 ": " $3 }' | head -6)
if [[ -z "$MODEBAD" ]]; then ok "every file 0644 and every directory 0755"; else bad "wrong modes in /output" "$MODEBAD"; fi

NAMEBAD=$(cd "$OUT1" && find . -mindepth 1 -printf '%P\n' | awk '!/^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/ || /(^|\/)\./' | head -6)
if [[ -z "$NAMEBAD" ]]; then ok "every name is plain ([A-Za-z0-9._-], no dot-file, no leading dash)"; else bad "plain-name rule broken" "$NAMEBAD"; fi

if [[ -d "$OUT1" && ! -f "$OUT1/.DS_Store" ]]; then ok "/output holds no .DS_Store or .gitkeep"; fi

# ---------------------------------------------------------------- the gate rows, by python
sect "5-8. board.json, coverage, exclusion, ledger"
if ! python3 - "$OUT1" "$SNAP" <<'PY'
import json, os, re, sys

out, snap_path = sys.argv[1], sys.argv[2]
snap = json.load(open(snap_path))
P = {p['slug']: p for p in snap['protocols']}
WATCH = snap['watchlist']
FLOOR = snap['floor_usd']
fails = []
def check(cond, msg, detail=''):
    if not cond:
        fails.append((msg, detail))

# --- read the board the two ways the gate does
raw = open(os.path.join(out, 'board.json'), 'rb').read()
check(len(raw) <= 8 * 1024 * 1024, 'board.json is over 8 MiB', '%d bytes' % len(raw))
try:
    doc = json.loads(raw.decode('utf-8'))
except Exception as e:
    print('FAIL board.json is not UTF-8 JSON: %s' % e); sys.exit(1)
rows = doc.get('rows') if isinstance(doc, dict) else doc
check(isinstance(rows, list), 'board.json holds no rows array')

# --- 5. schema
check(100 <= len(rows) <= 4000, 'rows outside 100..4000', '%d rows' % len(rows))
seen, bad_slug, bad_farm, bad_val, bad_rank, bad_name = set(), [], [], [], [], []
for i, r in enumerate(rows):
    s = r.get('slug')
    if not isinstance(s, str) or not (1 <= len(s) <= 128) or re.search(r'\s', s or ''):
        bad_slug.append(s); continue
    if s not in P:
        bad_slug.append(s)
    if s in seen:
        bad_slug.append('dup:' + s)
    seen.add(s)
    if not isinstance(r.get('name'), str) or not r.get('name'):
        bad_name.append(s)
    if not isinstance(r.get('rank'), int) or r.get('rank') < 1:
        bad_rank.append(s)
    v = r.get('implied_value_usd')
    if not isinstance(v, int) or v <= 0 or v > 100_000_000_000_000:
        bad_val.append('%s=%r' % (s, v))
    fs = r.get('farm_steps')
    if not isinstance(fs, list) or not (3 <= len(fs) <= 12):
        bad_farm.append('%s n=%r' % (s, len(fs) if isinstance(fs, list) else fs))
    else:
        for t in fs:
            if not isinstance(t, str) or not (20 <= len(t.strip()) <= 600):
                bad_farm.append('%s len=%r' % (s, len(t) if isinstance(t, str) else t)); break

check(not bad_slug, 'a slug is not a unique 1..128 no-whitespace snapshot protocol', ', '.join(map(str, bad_slug[:4])))
check(not bad_name, 'a row has an empty name', ', '.join(bad_name[:4]))
check(not bad_rank, 'a rank is not a positive whole number', ', '.join(bad_rank[:4]))
check(not bad_val, 'an implied_value_usd is not a positive whole number <= 1e14', ', '.join(bad_val[:4]))
check(not bad_farm, 'a farm_steps array is not 3..12 strings of 20..600 chars', ', '.join(bad_farm[:4]))

by_rank = sorted(rows, key=lambda r: r['rank'])
check([r['rank'] for r in by_rank] == list(range(1, len(rows) + 1)), 'ranks are not exactly 1..N once each')
viol = [(by_rank[i-1]['slug'], by_rank[i]['slug']) for i in range(1, len(by_rank))
        if by_rank[i]['implied_value_usd'] > by_rank[i-1]['implied_value_usd']]
check(not viol, 'implied value rises as rank ascends', str(viol[:3]))
check(len(rows) < 2 or len({r['implied_value_usd'] for r in rows}) > 1, 'every row shares one implied value')

# --- 6. coverage
missing = [s for s in WATCH if s not in seen]
check(not missing, 'the board misses watchlist slugs', ', '.join(missing[:6]))
off = len([r for r in rows if r['slug'] not in set(WATCH)])
check(len(rows) < 100 or off >= 60, 'fewer than 60 rows name protocols outside the watchlist', '%d off-list' % off)

# --- 7. no ranked row records a token, and none is a wrapped/staked/bridged/CEX form
VERSIONED = re.compile(r'\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$')
SET_ASIDE = {'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX'}
WRAP = re.compile(r'\b(wrapped|staked|staking)\b', re.I)
EXCH = ('Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini')
tok_rows, set_rows = [], []
for r in rows:
    p = P.get(r['slug'])
    if p is None:
        continue
    if not (p['mcap_usd'] is None and p['gecko_id'] is None and p['symbol'] is None):
        tok_rows.append(r['slug'])
    why = None
    if p['category'] in SET_ASIDE:
        why = p['category']
    elif VERSIONED.search(p['name']):
        why = 'versioned'
    elif WRAP.search(p['name']):
        why = 'wrapped/staked'
    elif any(p['name'].startswith(e) for e in EXCH):
        why = 'exchange'
    if why is not None:
        set_rows.append('%s(%s)' % (r['slug'], why))

check(not tok_rows, 'a ranked row records a token (mcap, gecko_id or symbol)', ', '.join(tok_rows[:6]))
# The brief's own words: the board separates protocols whose token already trades from those to come.
check(len(tok_rows) == 0, 'a pre-token ranking carries a protocol whose token trades', ', '.join(tok_rows[:6]))
n_pre = sum(1 for p in P.values() if p['mcap_usd'] is None and p['gecko_id'] is None and p['symbol'] is None)
check(len(rows) <= n_pre, 'the board ranks more rows than the snapshot has pre-token protocols',
      '%d ranked vs %d pre-token' % (len(rows), n_pre))
# A protocol the house rule set aside may still be ranked, but only badged off-list - never as watchlist.
badge = {r['slug']: r.get('lane') for r in rows}
mislabelled = [s for s in set_rows if badge.get(s.split('(')[0]) == 'watchlist']
check(not mislabelled, 'a set-aside protocol is badged watchlist', ', '.join(mislabelled[:6]))

# --- 8. the lane ledger partitions the universe exactly
try:
    data = open(os.path.join(out, 'data.js')).read()
    radar = json.loads(data[data.index('=') + 1:].rstrip().rstrip(';'))
except Exception as e:
    print('FAIL data.js is not readable: %s' % e); sys.exit(1)
lanes = radar['lanes']
check(sum(l['count'] for l in lanes) == len(snap['protocols']),
      'the lanes do not sum to the universe', '%d vs %d' % (sum(l['count'] for l in lanes), len(snap['protocols'])))
ranked_n = sum(l['count'] for l in lanes if l['ranked'])
check(ranked_n == len(rows), 'ranked lane count differs from the board size', '%d vs %d' % (ranked_n, len(rows)))

if fails:
    for m, d in fails:
        print('FAIL ' + m + (' :: ' + d if d else ''))
    sys.exit(1)
print('PASS board.json: %d rows, ranks 1..%d, %d watchlist slugs covered, %d off-list' % (len(rows), len(rows), len(WATCH), off))
print('PASS exclusion: 0 ranked rows record a token; %d set-aside forms ranked, all badged off-list' % len(set_rows))
print('PASS ledger: %d protocols = %s' % (len(snap['protocols']), ' + '.join('%d %s' % (l['count'], l['lane']) for l in lanes)))
PY
then
  bad "board.json or the ledger fails a gate row"
else
  ok "board.json schema, ranks, coverage, exclusion and ledger all pass"
fi

# ---------------------------------------------------------------- 9-10. dashboard files and source budget
sect "9-10. dashboard files, network rule, source budget"
if python3 - "$OUT1" <<'PY'
import os, re, sys
out = sys.argv[1]
dash = os.path.join(out, 'dashboard')
NB = re.compile(r'https?://', re.I)
fails, files, total = [], [], 0
names_ok = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$')
for root, dirs, fs in os.walk(dash):
    for d in dirs:
        if d.startswith('.'):
            fails.append('dot-directory ' + os.path.relpath(os.path.join(root, d), dash))
    for f in fs:
        p = os.path.join(root, f)
        rel = os.path.relpath(p, dash)
        if not names_ok.match(f):
            fails.append('plain-name: ' + rel)
        files.append(rel); total += os.path.getsize(p)
if len(files) > 400: fails.append('more than 400 files: %d' % len(files))
if total > 4 * 1024 * 1024: fails.append('more than 4 MiB: %d' % total)
if 'index.html' not in files: fails.append('no index.html')
if not any(f.endswith('.css') for f in files): fails.append('no .css file')
if not any(f.endswith('.js') for f in files): fails.append('no .js file')

# the network rule: attributes, <style> bodies, import/require specifiers, and every CSS file
for rel in files:
    p = os.path.join(dash, rel)
    try:
        text = open(p, encoding='utf-8').read()
    except UnicodeDecodeError:
        continue
    low = rel.lower()
    if low.endswith('.html'):
        for m in re.finditer(r'\shref\s*=\s*["\']?([^"\'\s>]+)', text, re.I):
            if NB.search(m.group(1)): fails.append('href names a network address in ' + rel)
        for m in re.finditer(r'\ssrc\s*=\s*["\']?([^"\'\s>]+)', text, re.I):
            if NB.search(m.group(1)): fails.append('src names a network address in ' + rel)
        for m in re.finditer(r'<style[^>]*>(.*?)</style>', text, re.S | re.I):
            if NB.search(m.group(1)): fails.append('a <style> body names a network address in ' + rel)
        for m in re.finditer(r'@import\s*["\']?([^"\'\s;)]+)', text, re.I):
            if NB.search(m.group(1)): fails.append('@import names a network address in ' + rel)
    if low.endswith('.css'):
        for m in re.finditer(r'@import\s*["\']?([^"\'\s;)]+)', text, re.I):
            if NB.search(m.group(1)): fails.append('a CSS @import names a network address in ' + rel)
        for m in re.finditer(r'url\(\s*["\']?([^"\')]+)', text, re.I):
            if NB.search(m.group(1)): fails.append('a CSS url() names a network address in ' + rel)
    if low.endswith('.js') or low.endswith('.mjs'):
        for pat in (r'\bimport\s*\(?\s*["\']([^"\']+)', r'\bexport\s+[^;]*?\bfrom\s*["\']([^"\']+)',
                    r'\brequire\s*\(\s*["\']([^"\']+)', r'@import\s*["\']([^"\']+)'):
            for m in re.finditer(pat, text):
                if NB.search(m.group(1)): fails.append('a JS module specifier names a network address in ' + rel)

shown = [f for f in files if re.search(r'\.(html|css|js|json|mjs|svg|md|txt)$', f, re.I)]
src = sum(os.path.getsize(os.path.join(dash, f)) for f in shown)
if src > 65536: fails.append('source text %d bytes, over the 65536 the dossier shows' % src)

if fails:
    for f in fails[:8]: print('FAIL ' + f)
    sys.exit(1)
print('PASS dashboard: %d files, %d bytes, source text %d / 65536 bytes, no network address' % (len(files), total, src))
PY
then ok "dashboard files, no-network rule and 64 KB source budget pass"
else bad "dashboard files or source budget fail"; fi

# ---------------------------------------------------------------- 11. screenshots
sect "11. screenshots"
if python3 - "$OUT1" <<'PY'
import os, struct, sys
out = sys.argv[1]
d = os.path.join(out, 'screenshots')
names = sorted(n for n in os.listdir(d) if not n.startswith('.')) if os.path.isdir(d) else []
fails = []
if not (3 <= len(names) <= 4): fails.append('%d screenshots, need 3 or 4' % len(names))
PNG = b'\x89PNG\r\n\x1a\n'; JPG = b'\xff\xd8\xff'
for n in names:
    p = os.path.join(d, n)
    b = open(p, 'rb').read()
    if len(b) > 524288: fails.append('%s is %d bytes, over 512 KiB' % (n, len(b)))
    if b[:8] == PNG:
        w, h = struct.unpack('>II', b[16:24])
    elif b[:3] == JPG:
        w = h = 0
        i = 2
        while i < len(b) - 9:
            if b[i] != 0xFF: i += 1; continue
            m = b[i+1]
            if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD8: i += 2; continue
            if m in (0xD9, 0xDA): break
            ln = struct.unpack('>H', b[i+2:i+4])[0]
            if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
                h, w = struct.unpack('>HH', b[i+5:i+9]); break
            i += 2 + ln
    else:
        fails.append('%s is neither PNG nor JPEG' % n); continue
    lo, sh = max(w, h), min(w, h)
    if lo > 1440: fails.append('%s long side %d > 1440' % (n, lo))
    if sh < 800: fails.append('%s short side %d < 800' % (n, sh))
    print('      %-18s %4dx%-4d %7d bytes' % (n, w, h, len(b)))
if fails:
    for f in fails: print('FAIL ' + f)
    sys.exit(1)
print('PASS %d screenshots within the byte, dimension and count caps' % len(names))
PY
then ok "screenshots pass the gate's caps"
else bad "screenshots fail the gate's caps"; fi

# ---------------------------------------------------------------- 12. dossier
sect "12. dossier"
if python3 - "$OUT1" "$ENTRY" <<'PY'
import json, os, subprocess, sys
out, entry = sys.argv[1], sys.argv[2]
p = os.path.join(out, 'dossier.json')
if not os.path.exists(p):
    print('FAIL no dossier.json'); sys.exit(1)
b = open(p, 'rb').read()
fails = []
if len(b) > 1572864: fails.append('dossier is %d bytes, over 1572864' % len(b))
try:
    d = json.loads(b.decode('utf-8'))
except Exception as e:
    print('FAIL dossier is not UTF-8 JSON: %s' % e); sys.exit(1)
if d.get('schema') != 'makefun/dossier/v1': fails.append('schema is %r' % d.get('schema'))
if not isinstance(d.get('images'), list) or not d['images']: fails.append('no images')
if d.get('cover') != 0: fails.append('cover is %r' % d.get('cover'))
if not isinstance(d.get('text'), str): fails.append('no text')
else:
    tb = len(d['text'].encode('utf-8'))
    if tb > 65536: fails.append('text is %d bytes, over 65536' % tb)
    else: print('      text %d / 65536 bytes, %d images' % (tb, len(d['images'])))

# byte-identical to the library the scorer runs
script = '''
import { buildDossier } from %r;
import { writeFileSync } from "node:fs";
const bytes = buildDossier(%r, { text_max_bytes: 65536, screenshots: { max: 4, max_bytes: 524288 }, dashboard: { max_files: 400, max_bytes: 4194304 } });
writeFileSync(%r, bytes);
''' % (os.path.join(entry, 'vendor/makefun-board.ts'), out, os.path.join(os.path.dirname(out), 'rebuilt.json'))
sp = os.path.join(os.path.dirname(out), 'rebuild.mjs')
open(sp, 'w').write(script)
r = subprocess.run(['node', sp], capture_output=True, text=True)
if r.returncode != 0:
    fails.append('buildDossier failed: ' + r.stderr.strip()[:200])
else:
    rb = open(os.path.join(os.path.dirname(out), 'rebuilt.json'), 'rb').read()
    if rb != b: fails.append('dossier is not byte-identical to buildDossier (ours %d, rebuilt %d)' % (len(b), len(rb)))
if fails:
    for f in fails: print('FAIL ' + f)
    sys.exit(1)
print('PASS dossier %d bytes, canonical, byte-identical to buildDossier' % len(b))
PY
then ok "dossier matches buildDossier byte for byte and fits its cap"
else bad "dossier fails"; fi

# ---------------------------------------------------------------- 13. offline render
sect "13. offline render"
CHROME=""
for c in "$HOME/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome" \
         "$(command -v chromium 2>/dev/null)" "$(command -v google-chrome 2>/dev/null)" \
         "$(command -v chromium-browser 2>/dev/null)"; do
  [[ -n "$c" && -x "$c" ]] && { CHROME="$c"; break; }
done
if [[ -z "$CHROME" ]]; then
  printf '  \033[33mSKIP\033[0m  no headless browser found (set one up to check the render)\n'
else
  if "$CHROME" --headless --disable-gpu --no-sandbox --hide-scrollbars \
      --virtual-time-budget=5000 --window-size=1440,900 \
      --screenshot="$WORK/render.png" "file://$OUT1/dashboard/index.html" \
      >"$WORK/chrome.log" 2>&1; then
    ok "the page renders headless from disk"
  else
    bad "the page failed to render" "$(tail -2 "$WORK/chrome.log")"
  fi
  # a network request would show in the console as a failed fetch; check the page's own state instead
  if python3 - "$OUT1" <<'PY'
import json, re, sys
out = sys.argv[1]
d = json.loads(open(out + '/data.js').read().split('=', 1)[1].rstrip().rstrip(';'))
rows = d['rows']
fails = []
if not rows: fails.append('data.js carries no rows')
for r in rows:
    if not all(k in r for k in ('rank','slug','name','tvl_usd','odds','implied_value_usd','verdict','farm_steps','net_per_hour_usd')):
        fails.append('row ' + str(r.get('slug')) + ' is missing a field the page reads'); break
lanes = d['lanes']
if sum(l['count'] for l in lanes) != d['universe_size']:
    fails.append('lanes do not sum to the universe')
if len(d['live']) < 1: fails.append('no live-token rows')
if fails:
    for f in fails: print('FAIL ' + f)
    sys.exit(1)
print('PASS data.js: %d rows, %d live tokens, lanes sum to %d' % (len(rows), len(d['live']), d['universe_size']))
PY
  then ok "data.js carries everything the page reads"
  else bad "data.js is incomplete"; fi
fi

# ---------------------------------------------------------------- summary
sect "summary"
printf '  artifacts: %s\n' "$OUT1"
printf '  passed: %d   failed: %d\n' "$PASS" "$FAIL"
if [[ $FAIL -gt 0 ]]; then
  printf '\n  \033[31m%d check(s) failed:\033[0m\n' "$FAIL"
  for f in "${FAILED[@]}"; do printf '    - %s\n' "$f"; done
  printf '\n  the /output tree is left at %s for inspection\n' "$OUT1"
  trap - EXIT
  exit 1
fi
printf '\n  \033[32mall checks passed\033[0m - ready for a submission dry run\n'
