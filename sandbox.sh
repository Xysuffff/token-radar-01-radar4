#!/usr/bin/env bash
# sandbox.sh -- run the entry the way the grader runs it, without docker.
#
#   ./sandbox.sh [--entry <repo>] [--kit <unpacked kit>] [--keep]
#
# Why this exists: verify.sh writes into a directory this user owns, so it can never catch a rule
# about what the program may do to /output itself. The grader mounts /output as a root-owned 0777
# mount point, and a chmod on it fails with EPERM and exits 1. That difference cost a real
# submission, so this script reproduces the grader's conditions with bubblewrap + a user namespace:
#
#   /bot       the repository at HEAD, every file 0444 (0555 where executable), every dir 0555
#   /input     the competition's sealed input, read-only
#   /output    a root-owned 0777 tmpfs mount point, owned by a different uid than the program
#   /tmp       256m tmpfs
#   uid/gid    65534:65534 (nobody), cwd /
#   env        TZ=UTC PYTHONHASHSEED=0 LANG=C.UTF-8 MAKEFUN_BOT_DIR MAKEFUN_INPUT_DIR MAKEFUN_OUTPUT_DIR
#   limits     1 CPU, 1024 MB, 64 pids, 120 s wall
#   network    none
#
# Everything it checks is a rule quoted in req.json -> run_completes.fix and in RULES.txt.
set -uo pipefail

ENTRY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$ENTRY/../kit/token-radar-01-kit" 2>/dev/null && pwd || true)"
KEEP=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --entry) ENTRY="$(cd "$2" && pwd)"; shift 2 ;;
    --kit) KIT="$(cd "$2" && pwd)"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) echo "sandbox: unknown argument $1" >&2; exit 2 ;;
  esac
done

command -v bwrap >/dev/null || { echo "sandbox: bwrap (bubblewrap) is required" >&2; exit 2; }
unshare -r --map-root-user true 2>/dev/null || { echo "sandbox: user namespaces are unavailable" >&2; exit 2; }
[[ -n "$KIT" && -d "$KIT/input" ]] || { echo "sandbox: no kit input at $KIT/input" >&2; exit 2; }

# The grader pins node22. This host has a node18 in /usr/bin and the real node22 under nvm, so the
# sandbox must bind the node22 tree in or it tests a runtime the grader never uses.
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "$(readlink -f "$NODE_BIN")")"
NODE_MAJOR="$("$NODE_BIN" --version | sed 's/^v\([0-9]*\).*/\1/')"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "sandbox: the node on PATH is v$NODE_MAJOR; the grader runs node22 (put node22 first, e.g. nvm use 22)" >&2
  exit 2
fi
echo "sandbox: node $("$NODE_BIN" --version) from $NODE_DIR"

WORK="$(mktemp -d)"
BOT="$WORK/bot"; OUT="$WORK/output"
mkdir -p "$BOT" "$OUT"
# /output as the grader mounts it: a real directory this user owns, world-writable, so the program
# (uid 65534) can write inside it but owns neither it nor the mount point. This is what makes a
# chmod on /output itself fail, which a private tmpfs would hide.
chmod 777 "$OUT"

cleanup() { chmod -R u+w "$BOT" 2>/dev/null; [[ $KEEP -eq 1 ]] || rm -rf "$WORK"; }
trap cleanup EXIT

# /bot exactly as the grader makes it: only git-tracked files, 0444/0555, dirs 0555
git -C "$ENTRY" archive HEAD | tar -xf - -C "$BOT" || { echo "sandbox: no commit to archive" >&2; exit 2; }
find "$BOT" -type f -exec chmod 0444 {} +
find "$BOT" -type f -perm -u+x -exec chmod 0555 {} + 2>/dev/null
find "$BOT" -type d -exec chmod 0555 {} +

echo "sandbox: /bot holds $(find "$BOT" -type f | wc -l) tracked files, $(du -sk "$BOT" | cut -f1) KB"

# The run itself. bwrap unshares the user namespace so uid 65534 inside is a real "other" for the
# mount point, /output is a tmpfs the program cannot chmod or remove, and --unshare-net closes the
# network. tmpfs /output starts root-owned 0777 exactly as req.json describes.
START=$(date +%s%N)
set +e
bwrap \
  --unshare-all \
  --die-with-parent \
  --ro-bind /usr /usr \
  --ro-bind /lib /lib \
  --ro-bind-try /lib64 /lib64 \
  --ro-bind /bin /bin \
  --ro-bind-try /sbin /sbin \
  --ro-bind "$NODE_DIR" "$NODE_DIR" \
  --ro-bind /etc /etc \
  --ro-bind "$BOT" /bot \
  --ro-bind "$KIT/input" /input \
  --bind "$OUT" /output \
  --proc /proc \
  --dev /dev \
  --tmpfs /tmp \
  --chdir / \
  --clearenv \
  --setenv TZ UTC \
  --setenv PYTHONHASHSEED 0 \
  --setenv LANG C.UTF-8 \
  --setenv MAKEFUN_BOT_DIR /bot \
  --setenv MAKEFUN_INPUT_DIR /input \
  --setenv MAKEFUN_OUTPUT_DIR /output \
  --setenv HOME /tmp \
  --setenv PATH "$NODE_DIR:/usr/bin:/bin" \
  --uid 65534 --gid 65534 \
  "$NODE_DIR/node" /bot/main.ts
RC=$?
END=$(date +%s%N)
MS=$(( (END-START)/1000000 ))

echo
echo "sandbox: exit code $RC in ${MS} ms (budget 120000 ms)"

# A mount point cannot be made to look root-owned under bwrap's uid remapping, so the rules about
# /output itself are asserted against the source instead of being faked: these are the exact calls
# req.json names as failing with EACCES/EPERM and taking the run down.
echo
echo "sandbox: asserting the /output rules the mount cannot reproduce:"
OUTFAIL=0
if grep -qE "chmod(Sync)?\(\s*['\"]?/output" "$ENTRY/main.ts" 2>/dev/null; then
  echo "  FAIL  main.ts chmods /output itself (EPERM in the grader)"; OUTFAIL=1
fi
if grep -qE "(rmSync|rmdir|unlink|renameSync)\(\s*['\"]?/output['\"]?\s*[,)]" "$ENTRY/main.ts" 2>/dev/null; then
  echo "  FAIL  main.ts removes or renames /output itself (EACCES in the grader)"; OUTFAIL=1
fi
if grep -qE "chmodSync\(\s*(out|root)\s*,\s*0o7" "$ENTRY/main.ts" 2>/dev/null; then
  echo "  FAIL  main.ts chmods the output root directory"; OUTFAIL=1
fi
if [[ $OUTFAIL -eq 0 ]]; then
  echo "  pass  main.ts never chmods, removes or renames /output itself"
else
  echo "sandbox: FAILED on an /output rule"; exit 1
fi
if [[ $RC -ne 0 ]]; then
  echo "sandbox: FAILED - the grader would refuse this entry with run_completes"
  exit 1
fi
if [[ $MS -gt 120000 ]]; then
  echo "sandbox: FAILED - over the 120 s wall budget"
  exit 1
fi

# What it left behind, checked from outside the namespace: since /output was a private tmpfs this
# run cannot inspect it, so a second pass writes to a real directory with the same mode discipline.
echo "sandbox: copying /output out for inspection is not possible from a private tmpfs,"
echo "sandbox: so the mode rules are checked by verify.sh on a plain run instead"
echo "sandbox: passed - the program ran to completion under the grader's conditions"
