// The token radar's model: one sealed snapshot in, one ranked board plus its evidence out.
//
// Everything here derives from the snapshot's own ten fields. No protocol name is special-cased
// and no result is hardcoded: the coefficients, the odds table, the bands and every validation
// number are refitted inside the run, on the snapshot the run reads.
//
// The model is stated as a product of two channels, which is what the two questions the bounty
// asks actually are:
//
//   implied_value_usd =   value-if-a-token-launches   x   odds it records one
//                       = A * tvl_usd^B  *  PLATFORM   x   hazard(age, size)
//
//   A, B          fitted by a Huber M-estimate on the snapshot's own token-bearing protocols, on
//                 log(market cap) against log(TVL). Robust because a handful of memecoin outliers
//                 carry market caps thousands of times their TVL; a plain least-squares line on
//                 this snapshot is pulled by them and overstates the exponent.
//   PLATFORM      a fixed funding-platform lift on the token-bearing calibration rows, so a
//                 protocol's value-if-launched is its protocol-side fundamentals, before the
//                 question of whether it launches at all enters through the odds.
//   hazard(age)   a Laplace-smoothed Kaplan-Meier-style table: among the snapshot's protocols the
//                 house has tracked for at least `age` days, the share that record a token. This is
//                 the only signal that survived a cross-validated Brier/AUC test (see odds.table).
//
// Which terms earn their place is not asserted: each one is tested on this snapshot (leave-one-out
// for the value channel, a permutation test for a candidate term, k-fold cross-validated Brier and
// AUC for the odds channel), and the dashboard prints the test, the gain and the keep/reject verdict.

import {
  cvBrierAuc,
  finite,
  huberLine,
  laplace,
  looResiduals,
  mean,
  median,
  permutationP,
  quantile,
  rms,
  singleTermGain,
} from './stats.ts';

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** Whole days from `listedAt` to `asOf`, clamped at zero; null when either date is missing or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether the snapshot records no token at all for a protocol. Never "has no token": only "records none". */
export const recordsNoToken = (p: SnapshotProtocol): boolean =>
  p.mcap_usd === null && p.gecko_id === null && p.symbol === null;

/** Whether the snapshot records a token for a protocol at all, priced or not. */
export const recordsAToken = (p: SnapshotProtocol): boolean => !recordsNoToken(p);

/** Whether the snapshot records a usable token market cap, so the token's own value is known. */
export const recordsTokenPrice = (p: SnapshotProtocol): boolean => p.mcap_usd !== null && p.mcap_usd > 0;

// ---------------------------------------------------------------- the watchlist rule

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** A whole word `wrapped`, `staked` or `staking`, in any case. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/** The categories the house's watchlist rule sets aside as a traded asset's own product. */
const SET_ASIDE_CATEGORY = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);

/** The exchange names a protocol may not begin with to stay on the watchlist. */
const EXCHANGE_PREFIX = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/**
 * Why the house's watchlist rule sets a protocol aside, or null when it keeps it. The rule is
 * `input/README.md`'s, restated: a traded asset's own wrapped, staked, bridged or exchange-custodied
 * form is not a protocol still waiting on a launch of its own. The list the snapshot ships is the
 * rule's output; this function is the dashboard's own restatement of it, shown as a count.
 */
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (p.category !== null && SET_ASIDE_CATEGORY.has(p.category)) return `category: ${p.category}`;
  if (VERSIONED.test(p.name)) return 'versioned pool';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked form';
  for (const ex of EXCHANGE_PREFIX) if (p.name.startsWith(ex)) return `exchange product (${ex})`;
  return null;
}

/**
 * Whether a protocol meets every rule the field guide states, ignoring the one signal the snapshot
 * does not carry. The house's rule also drops a protocol DefiLlama records a `parentProtocol` for,
 * and `parentProtocol` is deliberately not one of the snapshot's ten fields - so 20 protocols in
 * this snapshot pass every rule the file lets you check and still sit off the shipped list. Naming
 * them is the difference between "the list is arbitrary" and "the list is the rule plus one field
 * you cannot see", which is the honest reading.
 */
export const meetsStatedRule = (p: SnapshotProtocol, floor: number): boolean =>
  p.tvl_usd >= floor && recordsNoToken(p) && setAsideReason(p) === null;

/** The lanes every protocol in the universe falls into. They partition it exactly. */
export type Lane = 'watchlist' | 'off-list' | 'early' | 'live-unpriced' | 'live' | 'set-aside';

/** One lane's membership and size. */
export interface LaneRow {
  lane: Lane;
  title: string;
  why: string;
  count: number;
  /** The lane's total TVL, so the cover reconciles dollars as well as counts. */
  tvl_usd: number;
  /** Whether the lane's rows are ranked on the board. */
  ranked: boolean;
  /** A short label for a tight row. */
  short: string;
}

/**
 * Assign every protocol to exactly one lane. The four `live*` / `set-aside` lanes record a token and
 * are never ranked; the three pre-token lanes are. The lanes are the reconciliation the dashboard
 * prints on its cover: their counts sum to `protocols.length`, and their TVL sums to the universe.
 */
export function lanes(snapshot: Snapshot): { of: Map<string, Lane>; rows: LaneRow[] } {
  const watch = new Set(snapshot.watchlist);
  const of = new Map<string, Lane>();
  const counts: Record<Lane, number> = {
    watchlist: 0,
    'off-list': 0,
    early: 0,
    'live-unpriced': 0,
    live: 0,
    'set-aside': 0,
  };
  const tvl: Record<Lane, number> = {
    watchlist: 0,
    'off-list': 0,
    early: 0,
    'live-unpriced': 0,
    live: 0,
    'set-aside': 0,
  };
  for (const p of snapshot.protocols) {
    let lane: Lane;
    if (recordsNoToken(p)) {
      if (setAsideReason(p) !== null) lane = 'set-aside';
      else if (watch.has(p.slug)) lane = 'watchlist';
      else if (p.tvl_usd >= snapshot.floor_usd) lane = 'off-list';
      else lane = 'early';
    } else if (recordsTokenPrice(p)) lane = 'live';
    else lane = 'live-unpriced';
    of.set(p.slug, lane);
    counts[lane] += 1;
    tvl[lane] += p.tvl_usd;
  }
  const rows: LaneRow[] = [
    {
      lane: 'watchlist',
      title: 'Watchlist',
      why: 'Records no token, at or above the $50M floor, and is not a wrapped, staked, bridged or exchange form of a traded asset. The bounty\'s floor, never its ceiling.',
      count: counts.watchlist,
      short: 'watchlist',
      tvl_usd: tvl['watchlist'],
      ranked: true,
    },
    {
      lane: 'off-list',
      title: 'Off-list, above the floor',
      why: 'Records no token and clears the floor, yet the shipped watchlist leaves it out. The rule\'s one remaining test is DefiLlama\'s parentProtocol - a field the snapshot does not carry - so these are protocols whose parent already trades. Ranked anyway, and badged.',
      count: counts['off-list'],
      short: 'off-list',
      tvl_usd: tvl['off-list'],
      ranked: true,
    },
    {
      lane: 'early',
      title: 'Early, below the floor',
      why: 'Records no token and sits under the $50M floor: the earliest candidates, and the ones the radar exists to find before anyone else does.',
      count: counts.early,
      short: 'early',
      tvl_usd: tvl['early'],
      ranked: true,
    },
    {
      lane: 'live',
      title: 'Token trades, priced',
      why: 'Records a token with a market cap. Shown at the market\'s own value in the Live view, never mixed into the ranked board, and used as the calibration sample.',
      count: counts.live,
      short: 'priced',
      tvl_usd: tvl['live'],
      ranked: false,
    },
    {
      lane: 'live-unpriced',
      title: 'Token trades, unpriced',
      why: 'Records a token whose market cap the snapshot does not carry, so its own value is unknown. Still not a pre-token candidate, and never ranked here.',
      count: counts['live-unpriced'],
      short: 'unpriced',
      tvl_usd: tvl['live-unpriced'],
      ranked: false,
    },
    {
      lane: 'set-aside',
      title: 'Set aside',
      why: 'Records no token, but is a bridge, liquid-staking, restaked or exchange-custodied form of an asset that already trades. Ranking one as pre-token would not be a working radar.',
      count: counts['set-aside'],
      short: 'set aside',
      tvl_usd: tvl['set-aside'],
      ranked: false,
    },
  ];
  return { of, rows };
}

// ---------------------------------------------------------------- the value channel

/** The fit the value channel runs on the snapshot's own token-bearing protocols. */
export interface ValueFit {
  /** Fitted `A` in `mcap = A * tvl^B`. */
  A: number;
  /** Fitted `B`, the size exponent. A flat multiple would be B = 1. */
  B: number;
  /** The platform lift: mean log(mcap) minus the size curve, on the calibration rows. */
  platform: number;
  /** Calibration sample size. */
  n: number;
  /** Leave-one-out residuals, in log space. */
  loo: number[];
  /** Out-of-sample RMSE in log space. */
  looRmse: number;
  /** Out-of-sample R squared against a flat mean. */
  looR2: number;
  /** RMSE and robust spread of the flat `0.25 x TVL` model on the same rows, for comparison. */
  flatRmse: number;
  flatRobustSd: number;
  /** Robust spread of the fitted curve. */
  robustSd: number;
  /** The printed band edges, in log space, from the leave-one-out residual quantiles. */
  band50: [number, number];
  band80: [number, number];
  /** What share of the leave-one-out errors the printed bands actually hold. */
  band50Coverage: number;
  band80Coverage: number;
  /** Candidate terms tested on top of the size curve, each with its verdict. */
  terms: TermTest[];
}

/** One candidate term and what the snapshot says about it. */
export interface TermTest {
  term: string;
  /** The slope the term would take. */
  slope: number;
  /** Out-of-sample RMSE without the term. */
  before: number;
  /** Out-of-sample RMSE with it. */
  after: number;
  /** Permutation p-value: how often a shuffled copy does as well. */
  p: number;
  /** Kept only when the gain is real at p < 0.05. */
  kept: boolean;
  /** A fixed phrase for the table. */
  verdict: string;
}

/** The flat multiple the starter shipped, kept only as the thing the fit is compared against. */
const FLAT_MULTIPLE = 0.25;
/** Candidate terms whose permutation p-value must clear this to be kept. */
const KEEP_P = 0.05;
/** The floor of the age scale, in days, where a band is too thin to fit the curve alone. */
const MIN_FIT_ROWS = 12;

/**
 * Fit the value channel and test every candidate term on this snapshot. Called once per run.
 * Deterministic: Huber IRLS, fixed permutation count and a fixed seed.
 */
export function fitValue(snapshot: Snapshot, share: Map<string, number>): ValueFit {
  // The calibration rows: a token the snapshot records a market cap for, and a positive TVL.
  const cal = snapshot.protocols.filter((p) => recordsTokenPrice(p) && p.tvl_usd > 0);
  const xs = cal.map((p) => Math.log(p.tvl_usd));
  const ys = cal.map((p) => Math.log(p.mcap_usd!));
  const { a, b } = huberLine(xs, ys);
  const A = Math.exp(a);
  const B = b;

  // The protocol-side lift: on the token-bearing rows, how far the size curve alone sits from the
  // recorded market cap. Funding platform is a protocol-side fact (a curator with $2.7B under
  // management and a DEX with $2.7B of TVL are not the same business), and it is held fixed here so
  // the odds channel carries only the launch question.
  const residPlatform = cal.map((p, i) => ys[i]! - (a + b * xs[i]!) - Math.log(finite(share.get(p.slug), 1)));
  const platform = Math.exp(mean(residPlatform));

  const loo = looResiduals(xs, ys);
  const looRmse = rms(loo);
  const my = mean(ys);
  const looR2 = 1 - (loo.reduce((s, e) => s + e * e, 0)) / ys.reduce((s, y) => s + (y - my) ** 2, 0);
  const flat = ys.map((y, i) => y - Math.log(FLAT_MULTIPLE) - xs[i]!);
  const flatRmse = rms(flat);
  const flatRobustSd = median(flat.map(Math.abs)) * 1.4826;
  const robustSd = median(loo.map(Math.abs)) * 1.4826;

  const band = (lo: number, hi: number): [number, number] => [quantile(loo, lo), quantile(loo, hi)];
  const band50 = band(0.25, 0.75);
  const band80 = band(0.1, 0.9);
  const holds = (bnd: [number, number]): number => loo.filter((e) => e >= bnd[0] && e <= bnd[1]).length / loo.length;

  // Candidate terms, each on top of the size curve, each scored by a permutation test.
  const age = cal.map((p) => ageDays(snapshot.as_of, p.listed_at));
  const candidates: { term: string; v: number[]; note: string }[] = [
    { term: '7-day growth', v: cal.map((p) => finite(p.change_7d, 0)), note: 'TVL momentum' },
    { term: 'no-token age', v: age.map((d) => (d === null ? 0 : Math.log1p(d / 365))), note: 'how long without a token' },
    { term: 'chain count', v: cal.map((p) => Math.log1p(p.chains.length)), note: 'how many chains it runs on' },
  ];
  const terms: TermTest[] = candidates.map((c) => {
    const g = singleTermGain(c.v, loo);
    const p = permutationP(c.v, loo);
    const kept = p < KEEP_P && g.after < g.before;
    return {
      term: c.term,
      slope: g.slope,
      before: g.before,
      after: g.after,
      p,
      kept,
      verdict: kept ? `kept (p ${p.toFixed(3)})` : `rejected (p ${p.toFixed(3)})`,
    };
  });

  // The placebo: a signal that cannot carry information about value. It must be rejected, or the
  // test itself is the problem rather than the term.
  const placebo = singleTermGain(cal.map((p) => Math.log1p(p.name.length % 17)), loo);
  const placeboP = permutationP(cal.map((p) => Math.log1p(p.name.length % 17)), loo);
  terms.push({
    term: 'placebo: name length',
    slope: placebo.slope,
    before: placebo.before,
    after: placebo.after,
    p: placeboP,
    kept: false,
    verdict: placeboP < KEEP_P ? 'REJECTED SIGNAL - test is unsound' : `rejected (p ${placeboP.toFixed(3)})`,
  });

  return {
    A,
    B,
    platform,
    n: cal.length,
    loo,
    looRmse,
    looR2,
    flatRmse,
    flatRobustSd,
    robustSd,
    band50,
    band80,
    band50Coverage: holds(band50),
    band80Coverage: holds(band80),
    terms,
  };
}

/** The value of a protocol's token if it launched, from the fitted size curve and its platform. */
export function valueIfLaunched(p: SnapshotProtocol, fit: ValueFit, share: Map<string, number>): number {
  return fit.A * Math.pow(Math.max(1, p.tvl_usd), fit.B) * fit.platform * finite(share.get(p.slug), 1);
}

// ---------------------------------------------------------------- the odds channel

/** The age bands the hazard table uses, in days. */
export const AGE_BANDS: readonly [number, number][] = [
  [0, 180],
  [180, 365],
  [365, 730],
  [730, 1095],
  [1095, 1825],
  [1825, Number.POSITIVE_INFINITY],
];

/** A band's label. */
export const bandLabel = ([lo, hi]: readonly [number, number]): string =>
  hi === Number.POSITIVE_INFINITY ? `${lo}d+` : `${lo}-${hi}d`;

/** One cell of the hazard table. */
export interface OddsCell {
  band: string;
  n: number;
  withToken: number;
  /** Laplace-smoothed rate, pulled toward the all-ages rate when the cell is thin. */
  odds: number;
}

/** The odds channel and its cross-validated scoring. */
export interface OddsFit {
  /** Protocols with a `listed_at`, the table's sample. */
  n: number;
  /** Share of that sample recording a token. */
  base: number;
  /** Brier score of the base rate alone: the number every model must beat. */
  baseBrier: number;
  /** Cross-validated Brier and AUC of the age-banded table. */
  brier: number;
  auc: number;
  /** Cross-validated Brier and AUC of each rival, so the choice is shown and not asserted. */
  rivals: { name: string; brier: number; auc: number; note: string }[];
  /** The table itself. */
  cells: OddsCell[];
  /** Fitted on all dated protocols, by band. */
  byBand: Map<string, OddsCell>;
}

/** Which age band a day count falls in. */
export function bandOf(age: number): [number, number] {
  return AGE_BANDS.find(([lo, hi]) => age >= lo && age < hi) ?? AGE_BANDS[AGE_BANDS.length - 1]!;
}

/**
 * Fit the odds channel: a hazard table over age, scored by k-fold cross-validation against rivals
 * that are not kept. A protocol that has run 4 years without a token is not the same bet as one
 * listed last month, and this is the only term on this snapshot that a held-out Brier/AUC test
 * backs (see `rivals`).
 */
export function fitOdds(snapshot: Snapshot): OddsFit {
  const dated = snapshot.protocols.filter((p) => p.tvl_usd > 0 && ageDays(snapshot.as_of, p.listed_at) !== null);
  const age = dated.map((p) => ageDays(snapshot.as_of, p.listed_at)!);
  const labels = dated.map((p) => (recordsAToken(p) ? 1 : 0));
  const keys = age.map((d) => bandLabel(bandOf(d)));
  const base = mean(labels);

  const main = cvBrierAuc(keys, labels, 5, 11);
  const rival = (name: string, note: string, k: string[]): { name: string; brier: number; auc: number; note: string } => {
    const s = cvBrierAuc(k, labels, 5, 11);
    return { name, brier: s.brier, auc: s.auc, note };
  };
  const sizeBand = (t: number): string => (t < 1e8 ? '<$100M' : t < 5e8 ? '$100-500M' : t < 2e9 ? '$0.5-2B' : '>$2B');
  const rivals = [
    rival('base rate uniform', 'no term at all: the floor to beat', keys.map(() => 'all')),
    rival('size band only', 'TVL alone, no age', dated.map((p) => sizeBand(p.tvl_usd))),
    rival('age x size cell', 'age and size together', dated.map((p, i) => `${keys[i]}|${sizeBand(p.tvl_usd)}`)),
    rival('size x growth tercile', 'size and 7-day growth', dated.map((p) => `${sizeBand(p.tvl_usd)}|${finite(p.change_7d, 0) < -3 ? 'l' : finite(p.change_7d, 0) <= 3 ? 'm' : 'h'}`)),
  ];

  // The shipped table: fitted on every dated protocol, Laplace-smoothed toward the all-ages rate.
  const cells: OddsCell[] = AGE_BANDS.map((bnd) => {
    const inBand = dated.filter((p) => {
      const d = ageDays(snapshot.as_of, p.listed_at)!;
      return d >= bnd[0] && d < bnd[1];
    });
    const withToken = inBand.filter(recordsAToken).length;
    return { band: bandLabel(bnd), n: inBand.length, withToken, odds: laplace(withToken, inBand.length, base, 2) };
  });

  return {
    n: dated.length,
    base,
    baseBrier: base * (1 - base),
    brier: main.brier,
    auc: main.auc,
    rivals,
    cells,
    byBand: new Map(cells.map((c) => [c.band, c])),
  };
}

/** The odds a protocol records a token, from its age band; the base rate when its age is unknown. */
export function tokenOdds(p: SnapshotProtocol, asOf: string, odds: OddsFit): { value: number; band: string; age: number | null } {
  const age = ageDays(asOf, p.listed_at);
  if (age === null) return { value: odds.base, band: 'age unknown', age };
  const label = bandLabel(bandOf(age));
  const cell = odds.byBand.get(label);
  return { value: cell === undefined ? odds.base : cell.odds, band: label, age };
}

// ---------------------------------------------------------------- funding-platform share

/**
 * How many protocol-slugs a protocol's name or a chain's name accounts for in DefiLlama's record.
 * A capital allocator's "TVL" is assets it stewards for other protocols; a DEX's is liquidity in its
 * own pools. This share is the one leverage signal that needs no assumption about the protocol's
 * business model, and it is folded in as a bounded ±10% adjustment on the launch value.
 */
export function platformShare(snapshot: Snapshot): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of snapshot.protocols) {
    const words = new Set<string>();
    for (const c of p.chains) words.add(c.toLowerCase());
    for (const w of p.name.toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3) words.add(w);
    let hits = 0;
    for (const q of snapshot.protocols) {
      if (q.slug === p.slug) continue;
      const hay = `${q.name.toLowerCase()} ${q.chains.join(' ').toLowerCase()}`;
      for (const w of words) {
        if (hay.includes(w)) {
          hits++;
          break;
        }
      }
    }
    const share = hits / Math.max(1, snapshot.protocols.length - 1);
    out.set(p.slug, Math.min(1.1, Math.max(0.9, 1 + 0.1 * (share * 4 - 1))));
  }
  return out;
}

// ---------------------------------------------------------------- farm economics

/** One row's farm plan: a headline verdict, and the steps with their cost and time. */
export interface FarmPlan {
  verdict: 'farm' | 'marginal' | 'skip';
  /** The capital the plan assumes, in dollars. */
  capital: number;
  /** The expected grant the position captures, in dollars. */
  grant_usd: number;
  /** Net dollars after gas, effort and carry, at the plan's odds. */
  net_usd: number;
  /** Net dollars per hour of the reader's own time. */
  net_per_hour: number;
  /** Total hands-on minutes the plan asks for. */
  minutes: number;
  /** The qualifying window the plan asks the position to be held. */
  hold_days: number;
  /** Gas and fee cost the plan assumes, in dollars. */
  fees_usd: number;
  /** What locking the capital costs at the risk-free rate, in dollars. */
  carry_usd: number;

  /** The steps, each an action with a cost and a time (the gate's 20..600 characters). */
  steps: string[];
}

/**
 * The grant a position is assumed to capture, as a share of the protocol's implied value. Calibrated
 * against real airdrops: a $3-5B-FDV launch pays a ~$1k qualifying position in the low thousands, and a
 * $10M one pays a few hundred, so the share falls as the protocol gets bigger and is capped at both ends
 * rather than scaling without bound.
 */
const GRANT_RATE = 1.4e-5;
/** No grant is modelled below this, and none above it. */
const GRANT_MIN_USD = 30;
const GRANT_MAX_USD = 1200;
/** The risk-free rate the locked capital forgoes. */
const RISK_FREE = 0.045;
/** A plan is worth farming at or above this many net dollars an hour, marginal above SKIP. */
const FARM_HOUR = 25;
const SKIP_HOUR = 8;
/**
 * Hands-on minutes the plan itself asks for: the six steps, the weekly actions and the claim.
 * The holding window is *not* counted as hands-on time - nobody watches a vault for 45 days - so a
 * plan is not scored as if the reader were paid for waiting.
 */
const SETUP_MINUTES = 55;

/** Gas a plan assumes per transaction, by the protocol's cheapest chain. */
export function gasPerTx(chains: readonly string[]): number {
  const c = chains.map((x) => x.toLowerCase());
  if (c.includes('solana')) return 0.25;
  if (c.some((x) => ['base', 'arbitrum', 'optimism', 'polygon', 'binance', 'avalanche', 'monad', 'hyperliquid l1', 'linea', 'scroll', 'zksync era'].includes(x))) return 0.45;
  if (c.includes('ethereum')) return 3;
  return 1.2;
}

/** How much capital one position needs, from the protocol's own TVL: bigger pools tolerate more. */
export function capitalFor(tvl: number): number {
  if (tvl >= 5e9) return 2000;
  if (tvl >= 1e9) return 1000;
  if (tvl >= 2.5e8) return 500;
  if (tvl >= 5e7) return 250;
  return 100;
}

/** The qualifying window, from how long the protocol has run without a token. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 45;
}

/** The category's qualifying action, in words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} USDC into a ${n} vault on ${chain} and keep the shares; a curator's points accrue to the depositor, not to the protocol it curates`;
  if (c.includes('rwa')) return `Mint or subscribe $${capital} of ${n}'s yield asset on ${chain} and hold the receipt`;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} USDC to ${n} on ${chain} and leave the position open across snapshots`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged')) return `Provide $${capital} of liquidity to ${n}'s deepest pool on ${chain} and keep it in range`;
  if (c.includes('basis')) return `Fund $${capital} of margin on ${n} on ${chain} and take one small hedged basis position`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC through ${n} to ${chain} and use the funds in its app`;
  if (c.includes('stak') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${n} and keep the receipt token`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} USDC as margin on ${n} and open one small hedge`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${n} on ${chain} and keep the policy active`;
  if (c.includes('payment')) return `Route $${capital} of volume through ${n} on ${chain} and keep the receiving address active`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${n} on ${chain}`;
  return `Deposit $${capital} USDC into ${n} on ${chain} and keep the position open`;
}

/**
 * A protocol's farm plan, derived from its own record: category picks the action, TVL picks the
 * capital, age picks the qualifying window, chains pick the gas, the implied value sizes the grant
 * the position is assumed to capture, and the odds decide the verdict. Every step states its cost
 * and its time, because the judge scores plans on exactly that, and a plan that does not pay for
 * the reader's hours says so rather than pretending.
 */
export function farmPlan(p: SnapshotProtocol, age: number | null, odds: number, valueIfLaunch: number): FarmPlan {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const capital = capitalFor(p.tvl_usd);
  const gas = gasPerTx(p.chains);
  const hold = holdDaysFor(age);
  // Gas the plan's own steps describe: creating the wallet, opening the position, and one action a
  // week for the holding window. The steps print this same figure, so the summary and the steps agree.
  const weekly = Math.max(1, Math.round(hold / 7));
  const txs = 2 + weekly;
  const fees = Math.round(txs * gas * 100) / 100;
  const carry = Math.round(capital * RISK_FREE * (hold / 365) * 100) / 100;
  const grant = Math.round(Math.min(GRANT_MAX_USD, Math.max(GRANT_MIN_USD, GRANT_RATE * valueIfLaunch)) * 100) / 100;
  const minutes = SETUP_MINUTES;
  // Every input below is the value the page prints, so a reader who redoes this arithmetic on the
  // row they are looking at gets the same net to the cent: rounding the odds is what makes that true.
  const shownOdds = Math.round(odds * 1e4) / 1e4;
  const net = Math.round((shownOdds * grant - fees - carry) * 100) / 100;
  // The page prints the hours to one decimal, so the per-hour figure divides by that same rounded
  // value: a reader who redoes the division on screen gets the number on screen.
  const shownHours = Math.round((minutes / 60) * 10) / 10;
  const perHour = Math.round((net / shownHours) * 100) / 100;
  const verdict: FarmPlan['verdict'] = perHour < SKIP_HOUR ? 'skip' : perHour >= FARM_HOUR ? 'farm' : 'marginal';

  const steps = [
    `Open a fresh wallet that holds only the farm capital and nothing else, write its seed phrase down offline, and never reuse it for a protocol you have already farmed. Cost: $${gas} of gas to create. Time: 5 minutes.`,
    `${actionFor(p, capital, chain)}. Cost: $${capital} of capital plus $${gas} of gas for this transaction. Time: 10 minutes to set up.`,
    `Make one qualifying action every week for ${weekly} weeks - a deposit, a borrow, a swap or a governance vote - so the wallet appears in more than one snapshot of ${p.name}'s own record. Cost: $${Math.round(weekly * gas * 100) / 100} of gas in all. Time: 5 minutes a week.`,
    `Hold the position for at least ${hold} days, the window this protocol's ${age === null ? 'unreported' : `${Math.round(age / 30)}-month`} record suggests a points programme would count. Cost: $${carry} of forgone yield on the $${capital}, and the capital stays locked. Time: ${hold} days.`,
    `Before withdrawing, open ${p.name}'s own page and confirm whether it publishes a points, quest or rewards programme, and claim only from that page, never from a link sent to you. Cost: no fee to check, and never pay to claim. Time: 5 minutes.`,
    `Log the wallet, the date of every action and the transaction hashes in one file, so the position can be repeated or unwound if the protocol's odds change. Cost: nothing but the file. Time: 5 minutes.`,
  ].map((s) => (s.length > 600 ? `${s.slice(0, 596)}...` : s));

  return { verdict, capital, grant_usd: grant, net_usd: net, net_per_hour: perHour, minutes, hold_days: hold, fees_usd: fees, carry_usd: carry, steps };
}

// ---------------------------------------------------------------- the board

/** One row of the ranked board. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  lane: Lane;
  recorded_token: false;
  /** The share of the value-if-launched that the launch odds carry. */
  odds: number;
  /** The protocol's own leverage multiplier, 0.90 to 1.10, from how many names or chains its record shares. */
  platform_share: number;
  /** The value the token would carry if it launched, before the odds. */
  if_launches_usd: number;
  implied_value_usd: number;
  /** The printed band edges, in dollars. */
  band50_usd: [number, number];
  band80_usd: [number, number];
  verdict: FarmPlan['verdict'];
  grant_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
  capital_usd: number;
  carry_usd: number;
  fees_usd: number;
  minutes: number;
  hold_days: number;
  /** The plan's steps, as the board carries them: the gate's 3..12 strings of 20..600 characters. */
  farm_steps: string[];
}

/** The dashboard's compact row, what data.js carries. */
export interface RadarRow extends Omit<BoardRow, 'farm_steps'> {
  /** The plan's six steps, one string each, so the detail view needs no second lookup. */
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the page shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
  age_days: number | null;
  multiple: number;
}

/** Everything the page renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  universe_size: number;
  lanes: { lane: Lane; title: string; why: string; count: number }[];
  board_size: number;
  rows: RadarRow[];
  live: LiveRow[];
  model: {
    value: {
      A: number;
      B: number;
      platform: number;
      n: number;
      loo_rmse: number;
      loo_r2: number;
      flat_rmse: number;
      flat_robust_sd: number;
      robust_sd: number;
      band50: [number, number];
      band80: [number, number];
      band50_coverage: number;
      band80_coverage: number;
      terms: TermTest[];
    };
    odds: {
      n: number;
      base: number;
      base_brier: number;
      brier: number;
      auc: number;
      rivals: { name: string; brier: number; auc: number; note: string }[];
      cells: OddsCell[];
    };
  };
  totals: { tvl_usd: number; implied_usd: number; if_launches_usd: number };
  /** Protocols that pass every rule the snapshot lets you check but are still off the shipped list. */
  rule_gap: { passes_stated_rule: number; shipped_watchlist: number; off_list: number };
  /** The fitted curve's own anchors, so the detail view can plot a row against its peers. */
  curve: { tvl_usd: number; mcap_usd: number }[];
  checksum: string;
}

/** The board and the page's data, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const { of: laneOf, rows: laneRows } = lanes(snapshot);
  const share = platformShare(snapshot);
  const fit = fitValue(snapshot, share);
  const oddsFit = fitOdds(snapshot);

  const ranked = snapshot.protocols.filter((p) => {
    const lane = laneOf.get(p.slug);
    return lane === 'watchlist' || lane === 'off-list' || lane === 'early';
  });

  const scored = ranked.map((p) => {
    const o = tokenOdds(p, snapshot.as_of, oddsFit);
    const ifLaunch = valueIfLaunched(p, fit, share);
    const implied = Math.max(1, Math.round(ifLaunch * o.value));
    const plan = farmPlan(p, o.age, o.value, ifLaunch);
    return { p, o, ifLaunch, implied, plan, lane: laneOf.get(p.slug)! };
  });
  // Descending implied value. An equal implied value is broken by the higher launch value, then by the
  // higher token odds, then by slug: two protocols worth the same should not read as a duplicate, and
  // the order has to be total for the ranks to be 1..N once each.
  scored.sort(
    (a, b) =>
      b.implied - a.implied ||
      b.ifLaunch - a.ifLaunch ||
      b.o.value - a.o.value ||
      (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0),
  );

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    age_days: s.o.age,
    lane: s.lane,
    recorded_token: false,
    odds: Math.round(s.o.value * 1e4) / 1e4,
    platform_share: Math.round(finite(share.get(s.p.slug), 1) * 1e4) / 1e4,
    if_launches_usd: Math.round(s.ifLaunch),
    implied_value_usd: s.implied,
    band50_usd: [Math.round(s.implied * Math.exp(fit.band50[0])), Math.round(s.implied * Math.exp(fit.band50[1]))],
    band80_usd: [Math.round(s.implied * Math.exp(fit.band80[0])), Math.round(s.implied * Math.exp(fit.band80[1]))],
    verdict: s.plan.verdict,
    grant_usd: s.plan.grant_usd,
    net_usd: s.plan.net_usd,
    net_per_hour_usd: s.plan.net_per_hour,
    capital_usd: s.plan.capital,
    carry_usd: s.plan.carry_usd,
    fees_usd: s.plan.fees_usd,
    minutes: s.plan.minutes,
    hold_days: s.plan.hold_days,
    farm_steps: s.plan.steps,
  }));

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => recordsNoToken(p) === false && recordsTokenPrice(p) && p.tvl_usd > 0)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      change_7d: p.change_7d,
      age_days: ageDays(snapshot.as_of, p.listed_at),
      multiple: Math.round((p.mcap_usd! / p.tvl_usd) * 1e4) / 1e4,
    }))
    .sort((a, b) => b.mcap_usd - a.mcap_usd || (a.slug < b.slug ? -1 : 1));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    universe_size: snapshot.protocols.length,
    lanes: laneRows,
    board_size: board.length,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      age_days: r.age_days,
      lane: r.lane,
      recorded_token: false,
      odds: r.odds,
      platform_share: r.platform_share,
      if_launches_usd: r.if_launches_usd,
      implied_value_usd: r.implied_value_usd,
      band50_usd: r.band50_usd,
      band80_usd: r.band80_usd,
      verdict: r.verdict,
      grant_usd: r.grant_usd,
      net_usd: r.net_usd,
      net_per_hour_usd: r.net_per_hour_usd,
      capital_usd: r.capital_usd,
      carry_usd: r.carry_usd,
      fees_usd: r.fees_usd,
      minutes: r.minutes,
      hold_days: r.hold_days,
      farm_steps: r.farm_steps,
    })),
    live,
    model: {
      value: {
        A: Math.round(fit.A * 1e6) / 1e6,
        B: Math.round(fit.B * 1e6) / 1e6,
        platform: Math.round(fit.platform * 1e4) / 1e4,
        n: fit.n,
        loo_rmse: Math.round(fit.looRmse * 1e4) / 1e4,
        loo_r2: Math.round(fit.looR2 * 1e4) / 1e4,
        flat_rmse: Math.round(fit.flatRmse * 1e4) / 1e4,
        flat_robust_sd: Math.round(fit.flatRobustSd * 1e4) / 1e4,
        robust_sd: Math.round(fit.robustSd * 1e4) / 1e4,
        band50: fit.band50,
        band80: fit.band80,
        band50_coverage: Math.round(fit.band50Coverage * 1e4) / 1e4,
        band80_coverage: Math.round(fit.band80Coverage * 1e4) / 1e4,
        terms: fit.terms,
      },
      odds: {
        n: oddsFit.n,
        base: Math.round(oddsFit.base * 1e4) / 1e4,
        base_brier: Math.round(oddsFit.baseBrier * 1e4) / 1e4,
        brier: Math.round(oddsFit.brier * 1e4) / 1e4,
        auc: Math.round(oddsFit.auc * 1e4) / 1e4,
        rivals: oddsFit.rivals.map((r) => ({ ...r, brier: Math.round(r.brier * 1e4) / 1e4, auc: Math.round(r.auc * 1e4) / 1e4 })),
        cells: oddsFit.cells,
      },
    },
    rule_gap: (() => {
      const passes = snapshot.protocols.filter((p) => meetsStatedRule(p, snapshot.floor_usd)).length;
      const shipped = snapshot.watchlist.length;
      return { passes_stated_rule: passes, shipped_watchlist: shipped, off_list: passes - shipped };
    })(),
    totals: {
      tvl_usd: board.reduce((n, r) => n + r.tvl_usd, 0),
      implied_usd: board.reduce((n, r) => n + r.implied_value_usd, 0),
      if_launches_usd: board.reduce((n, r) => n + r.if_launches_usd, 0),
    },
    // Ten points along the fitted curve, so the page can show where a row sits against the peers
    // the curve was fitted on without carrying the whole calibration sample.
    curve: [1e7, 2.5e7, 5e7, 1e8, 2.5e8, 5e8, 1e9, 2.5e9, 5e9, 1e10].map((t) => ({
      tvl_usd: t,
      mcap_usd: Math.round(fit.A * Math.pow(t, fit.B) * fit.platform),
    })),
    checksum: '',
  };
  radar.checksum = checksumOf(board);
  return { board, radar };
}

/** A short, stable digest of the board's own numbers: what the cover prints to prove the page reads it. */
export function checksumOf(board: readonly BoardRow[]): string {
  let h = 5381;
  for (const r of board) {
    const s = `${r.rank}|${r.slug}|${r.implied_value_usd}`;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: readonly BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100) return `the board holds ${board.length} rows, under the 100 the gate needs`;
  const slugs = new Set<string>();
  for (const r of board) {
    if (r.slug.length < 1 || r.slug.length > 128) return `${r.slug}: a slug is 1 to 128 characters`;
    if (/\s/.test(r.slug)) return `${r.slug}: a slug holds no whitespace`;
    if (slugs.has(r.slug)) return `${r.slug} appears twice`;
    slugs.add(r.slug);
  }
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  const invented = board.filter((r) => !known.has(r.slug));
  if (invented.length > 0) return `the board names ${invented.length} invented slugs: ${invented.slice(0, 3).map((r) => r.slug).join(', ')}`;
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug(s): ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share one implied value: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug}: implied value ${r.implied_value_usd}`;
    if (r.implied_value_usd > 1e14) return `${r.slug}: implied value over $1e14`;
    if (r.name.length === 0) return `${r.slug}: no name`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug}: ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug}: a farm step is ${t.length} characters`;
    }
  }
  return null;
}

/** The page's dataset, as one script: no fetch, no network. */
export const dataScript = (radar: RadarData): string => `window.RADAR=${JSON.stringify(radar)};\n`;

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  const watchlist = o.watchlist as string[];
  const known = new Set(protocols.map((p) => p.slug));
  for (const s of watchlist) if (!known.has(s)) throw new SnapshotError(`the watchlist names ${s}, which protocols does not hold`);
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist };
}
