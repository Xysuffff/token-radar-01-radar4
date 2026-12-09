// Deterministic statistics for the radar's calibration, Node standard library only.
//
// Every number the dashboard shows as "validated" is computed here, in the run, from the
// sealed snapshot — nothing is a hardcoded result. The routines are deterministic on
// purpose (fixed-iteration IRLS, a seeded mulberry32 for the permutation test, no wall
// clock, no Math.random) so two runs of main.ts write the same bytes.

/** No randomness: a 32-bit mulberry32 generator, seeded, used only by the permutation test. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A finite number, else `fallback`. */
export const finite = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/** Sorted copy, ascending. */
export const sorted = (xs: readonly number[]): number[] => [...xs].sort((a, b) => a - b);

/** The `q` quantile (0..1) by linear interpolation on a sorted copy. */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = sorted(xs);
  const at = (s.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return lo === hi ? s[lo]! : s[lo]! + (s[hi]! - s[lo]!) * (at - lo);
}

/** The median. */
export const median = (xs: readonly number[]): number => quantile(xs, 0.5);

/** Root mean square of a list. */
export const rms = (xs: readonly number[]): number => Math.sqrt(xs.reduce((n, x) => n + x * x, 0) / Math.max(1, xs.length));

/** Mean. */
export const mean = (xs: readonly number[]): number => xs.reduce((n, x) => n + x, 0) / Math.max(1, xs.length);

/** Ordinary least squares y = a + b x. */
export function olsLine(xs: readonly number[], ys: readonly number[]): { a: number; b: number } {
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  const b = den === 0 ? 0 : num / den;
  return { a: my - b * mx, b };
}

/**
 * Huber M-estimate of y = a + b x, by iteratively re-weighted least squares.
 * A plain OLS fit on this snapshot is pulled by a handful of memecoin outliers whose
 * market cap is thousands of times their TVL; the Huber loss bounds their pull so the
 * fitted exponent describes the typical protocol instead of the tail.
 */
export function huberLine(xs: readonly number[], ys: readonly number[], k = 1.345, iters = 40): { a: number; b: number } {
  const n = xs.length;
  if (n < 3) return olsLine(xs, ys);
  let { a, b } = olsLine(xs, ys);
  for (let it = 0; it < iters; it++) {
    const r = xs.map((x, i) => ys[i]! - (a + b * x));
    const scale = median(r.map(Math.abs)) * 1.4826 || 1;
    const w = r.map((e) => (Math.abs(e) <= k * scale ? 1 : (k * scale) / Math.abs(e)));
    const W = w.reduce((s, x) => s + x, 0);
    if (W === 0) break;
    const mx = xs.reduce((s, x, i) => s + w[i]! * x, 0) / W;
    const my = ys.reduce((s, y, i) => s + w[i]! * y, 0) / W;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += w[i]! * (xs[i]! - mx) * (ys[i]! - my);
      den += w[i]! * (xs[i]! - mx) ** 2;
    }
    if (den === 0) break;
    const next = num / den;
    const aNext = my - next * mx;
    const moved = Math.abs(next - b) + Math.abs(aNext - a);
    a = aNext;
    b = next;
    if (moved < 1e-12) break;
  }
  return { a, b };
}

/** Leave-one-out residuals of a Huber line: each point is predicted by a fit that never saw it. */
export function looResiduals(xs: readonly number[], ys: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const xs2 = xs.filter((_, j) => j !== i);
    const ys2 = ys.filter((_, j) => j !== i);
    const { a, b } = huberLine(xs2, ys2);
    out.push(ys[i]! - (a + b * xs[i]!));
  }
  return out;
}

/** Spearman-free slope of `resid` on `v`, and the two-fold RMSE before and after. */
export function singleTermGain(v: readonly number[], resid: readonly number[]): { slope: number; before: number; after: number } {
  const { a, b } = olsLine(v, resid);
  const after = rms(resid.map((r, i) => r - (a + b * v[i]!)));
  return { slope: b, before: rms(resid), after };
}

/**
 * The permutation p-value of a term: how often a shuffled copy of the signal explains the
 * residuals at least as well. A real signal beats almost every shuffle; a placebo beats
 * roughly half of them. Seeded, so the same snapshot gives the same p-value every run.
 */
export function permutationP(v: readonly number[], resid: readonly number[], trials = 199, seed = 5): number {
  const gain = singleTermGain(v, resid).after;
  const rand = prng(seed);
  const idx = v.map((_, i) => i);
  let asGood = 0;
  for (let t = 0; t < trials; t++) {
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = idx[i]!;
      idx[i] = idx[j]!;
      idx[j] = tmp;
    }
    const shuffled = idx.map((i) => v[i]!);
    if (singleTermGain(shuffled, resid).after <= gain) asGood++;
  }
  return (asGood + 1) / (trials + 1);
}

/** Laplace-smoothed rate of `positives` in `n`, pulled toward `prior` when a cell is thin. */
export const laplace = (positive: number, n: number, prior: number, strength = 2): number =>
  (positive + prior * strength) / (n + strength);

/**
 * K-fold cross-validated Brier score and AUC of a bucketed hazard table, so the odds
 * model is scored on protocols its own cell rates never saw. Seeded; deterministic.
 */
export function cvBrierAuc(
  keys: readonly string[],
  labels: readonly number[],
  folds = 5,
  seed = 11,
): { brier: number; auc: number; baseBrier: number; base: number } {
  const n = keys.length;
  const rand = prng(seed);
  const order = keys.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = order[i]!;
    order[i] = order[j]!;
    order[j] = t;
  }
  const base = mean(labels);
  const pred = new Array<number>(n).fill(base);
  for (let f = 0; f < folds; f++) {
    const held = new Set<number>();
    for (let i = f; i < order.length; i += folds) held.add(order[i]!);
    const cell = new Map<string, { p: number; n: number }>();
    let tp = 0;
    let tn = 0;
    for (let i = 0; i < n; i++) {
      if (held.has(i)) continue;
      const c = cell.get(keys[i]!) ?? { p: 0, n: 0 };
      c.p += labels[i]!;
      c.n += 1;
      cell.set(keys[i]!, c);
      tp += labels[i]!;
      tn += 1;
    }
    const fallback = (tp + 1) / (tn + 2);
    for (const i of held) {
      const c = cell.get(keys[i]!);
      pred[i] = c === undefined ? fallback : laplace(c.p, c.n, fallback, 2);
    }
  }
  let brier = 0;
  for (let i = 0; i < n; i++) brier += (pred[i]! - labels[i]!) ** 2;
  brier /= n;
  const pos = pred.filter((_, i) => labels[i] === 1);
  const neg = pred.filter((_, i) => labels[i] === 0);
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  const auc = pos.length === 0 || neg.length === 0 ? 0.5 : wins / (pos.length * neg.length);
  return { brier, auc, baseBrier: base * (1 - base), base };
}

/** A count, as a share of a total, to one decimal of a per cent. */
export const pct = (part: number, whole: number): number => (whole === 0 ? 0 : (100 * part) / whole);
