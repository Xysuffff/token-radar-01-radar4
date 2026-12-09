// The token launch radar: one sealed snapshot in, one ranked board and the dashboard that reads it out.
//
// Node 22, the standard library only. The program reads /input/snapshot.json, refits its whole model
// on that snapshot inside the run, writes the ranked board to /output/board.json, the page's own
// dataset to /output/data.js, copies this repository's dashboard/ and screenshots/ beside it, and
// last writes /output/dossier.json with buildDossier from vendor/makefun-board.ts — the library the
// scorer runs byte for byte, so the dossier the judge reads is the one this program wrote.
//
// Deterministic by construction: no wall clock, no Math.random, no network, no locale-dependent
// collation. Two runs of the same input write the same bytes, which is what the grader checks.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output and --input for /input:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//
// Everything is opened through this file's own location, never the working directory: the grader
// runs with cwd `/`, where a relative path names no file of the repository.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json). The text cap shapes the bytes; the rest only refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const MIN_ROWS = 100;
const MAX_ROWS = 4_000;

/** `--name <value>` out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function fail(message: string): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(1);
}

const inputArg = arg('input', process.env.MAKEFUN_INPUT_DIR ?? '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) fail(`no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input`);

const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
if (!existsSync(out)) mkdirSync(out, { recursive: true });
if (!statSync(out).isDirectory()) fail(`${out} is not a directory`);

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);

const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);
if (board.length < MIN_ROWS || board.length > MAX_ROWS) fail(`the board holds ${board.length} rows, outside ${MIN_ROWS}..${MAX_ROWS}`);

writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot, mode 0644. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true, mode: 0o755 });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dash = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));

if (dash.length === 0 || !dash.includes('index.html')) fail('dashboard/ holds no index.html: the page is what the judge reads');
if (!dash.some((n) => n.endsWith('.css'))) fail('dashboard/ holds no .css file');
if (!dash.some((n) => n.endsWith('.js'))) fail('dashboard/ holds no .js file');
for (const name of dash) if (!IMAGE_NAME.test(name)) fail(`dashboard/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
/**
 * The screenshots are part of the entry, not something the program can invent: the gate wants the
 * page's own board, detail view and filtered view. A render pass (shoot.sh) writes them into
 * screenshots/ before a submission; this run only carries them to /output. A dry render with none
 * present says so and still writes everything else, so the page can be looked at before the shots
 * exist. --require-shots turns the warning into a failure.
 */
const requireShots = process.argv.includes('--require-shots');
if (shots.length < 3) {
  if (requireShots) fail(`screenshots/ holds ${shots.length} image(s): hand in 3, the board, a detail view and a filtered view`);
  process.stderr.write(`token radar: WARNING screenshots/ holds ${shots.length} image(s); run shoot.sh before submitting (dossier.json is written without them)\n`);
}
if (shots.length > SCREENSHOT_CAPS.max) fail(`screenshots/ holds ${shots.length} images, over the ${SCREENSHOT_CAPS.max} a dossier holds`);
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
  const size = statSync(join(out, 'screenshots', name)).size;
  if (size > SCREENSHOT_CAPS.max_bytes) fail(`screenshots/${name} is ${size} bytes, over the ${SCREENSHOT_CAPS.max_bytes} the gate takes`);
}

/**
 * The grader reads /output as a user other than the one that wrote it, so every file must be 0644
 * and every directory 0755. A shell's umask (002 on many systems) would otherwise leave 0664, so
 * normalise the whole tree explicitly rather than trusting the ambient umask.
 */
function normaliseModes(root: string): void {
  // Never chmod `root` itself. In the grader /output is a mount point owned by root, and a chmod on it
  // fails with EPERM and takes the whole run down with exit 1 - the rules say so outright. Only the
  // entries inside it are ours to set.
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      chmodSync(path, 0o755);
      normaliseModes(path);
    } else if (st.isFile()) {
      chmodSync(path, 0o644);
    }
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
if (shots.length >= 3) {
  writeFileSync(
    join(out, 'dossier.json'),
    buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }),
  );
}

normaliseModes(out);

const act = (board.filter((r) => r.verdict === 'farm').length);
const mar = (board.length - act - board.filter((r) => r.verdict === 'skip').length);
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows ranked ` +
    `(${act} farm, ${mar} marginal, ${board.filter((r) => r.verdict === 'skip').length} skip)\n` +
    `token radar: value curve mcap = ${radar.model.value.A.toFixed(2)} x tvl^${radar.model.value.B.toFixed(4)} (LOO R2 ${radar.model.value.loo_r2.toFixed(3)}); ` +
    `odds Brier ${radar.model.odds.brier.toFixed(4)} vs base ${radar.model.odds.base_brier.toFixed(4)}, AUC ${radar.model.odds.auc.toFixed(3)}\n` +
    `token radar: wrote board.json, data.js, dashboard/ (${dash.length} files), screenshots/ (${shots.length} images), dossier.json\n`,
);
