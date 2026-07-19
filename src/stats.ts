/**
 * The credibility core: paired comparison of arms on success rate and
 * cost-per-successful-outcome. No dependency, so the math is auditable in one
 * file.
 *
 * Method choices (each is load-bearing):
 * - The success GATE is an exact McNemar test on discordant pairs: with m
 *   discordant pairs, the count favoring the arm is Binomial(m, 1/2) under
 *   H0. Exact and deterministic, so the headline claim never depends on a
 *   PRNG and stays correct at small K, where percentile bootstraps on binary
 *   data are miscalibrated.
 * - The success INTERVAL is an adjusted-Wald CI for a paired difference
 *   (0.5 added to each discordant cell), reported for magnitude; the gate is
 *   the test, not the interval.
 * - PARITY is earned, never defaulted: a "*_at_parity" verdict requires the
 *   lift CI to lie entirely inside +/-equivalenceMargin (TOST via the CI). A
 *   failed significance test alone proves nothing and is never called parity.
 * - Cost uses a paired bootstrap with interpolated quantiles. Resamples where
 *   either side has zero successes cannot price a success; they are counted
 *   and disclosed via `costResamplesRetained`, and no cost ruling is issued
 *   when either arm has fewer than MIN_SUCCESSES_FOR_COST_RULING successes,
 *   because a near-empty denominator flatters flaky arms.
 * - Multi-arm families apply Holm step-down to the McNemar p-values, so an
 *   8-arm run cannot fish a false "better" at family level.
 */

import type {
  Trial,
  Interval,
  ArmSummary,
  ArmComparison,
  FamilyResult,
  Verdict,
} from "./types.ts";

export const MIN_SUCCESSES_FOR_COST_RULING = 5;
const Z_95 = 1.959964;

export function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Seedable PRNG (mulberry32) so bootstrap receipts are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hyndman-Fan type-7 (linear interpolation) quantile of a sorted array. */
function quantileSorted(sorted: number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0]!;
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, n - 1);
  return sorted[lo]! + (h - lo) * (sorted[hi]! - sorted[lo]!);
}

/** P(X >= k) for X ~ Binomial(m, 1/2), computed exactly in log space. */
function binomialUpperTailHalf(m: number, k: number): number {
  if (k <= 0) return 1;
  if (k > m) return 0;
  let logC = 0; // log C(m, 0)
  const logHalfM = -m * Math.LN2;
  let tail = 0;
  for (let i = 0; i <= m; i++) {
    if (i >= k) tail += Math.exp(logC + logHalfM);
    logC += Math.log(m - i) - Math.log(i + 1);
  }
  return Math.min(1, tail);
}

/**
 * Exact two-sided McNemar p-value. b = discordant pairs favoring the arm,
 * c = discordant pairs favoring the baseline. Concordant pairs carry no
 * information about the difference and drop out by construction.
 */
export function mcnemarExactP(b: number, c: number): number {
  const m = b + c;
  if (m === 0) return 1;
  const k = Math.max(b, c);
  if (b === c) return 1;
  return Math.min(1, 2 * binomialUpperTailHalf(m, k));
}

/** A paired observation: the arm ("A") and the baseline ("B") on one task. */
interface Pair {
  passA: number;
  passB: number;
  costA: number;
  costB: number;
  /** Wall-clock ms; null when a trial predates time capture. */
  timeA: number | null;
  timeB: number | null;
}

export interface PairUpResult {
  pairs: Pair[];
  /** Trials (either side) with no completed partner; disclosed, never silent. */
  droppedPairs: number;
}

/**
 * Pre-registered censoring policy: a timeout is a graded FAILURE whose spend
 * counts (excluding it would let a short timeout convert an arm's expensive
 * successes into vanished trials). Only infra crashes are excluded, and their
 * spend is still disclosed.
 */
const isComparable = (t: Trial): boolean => (t.status ?? "completed") !== "crashed";

/** Join arm trials to baseline trials by pairId, completed trials only. */
export function pairUp(armTrials: Trial[], baseTrials: Trial[]): PairUpResult {
  const baseByPair = new Map<number, Trial>();
  for (const t of baseTrials) if (isComparable(t)) baseByPair.set(t.pairId, t);
  const pairs: Pair[] = [];
  const matchedBase = new Set<number>();
  let dropped = 0;
  for (const a of armTrials) {
    if (!isComparable(a)) {
      dropped++;
      continue;
    }
    const b = baseByPair.get(a.pairId);
    if (!b) {
      dropped++;
      continue;
    }
    matchedBase.add(a.pairId);
    pairs.push({
      passA: a.pass ? 1 : 0,
      passB: b.pass ? 1 : 0,
      costA: a.cost.totalUsd,
      costB: b.cost.totalUsd,
      timeA: a.wallMs ?? null,
      timeB: b.wallMs ?? null,
    });
  }
  for (const id of baseByPair.keys()) if (!matchedBase.has(id)) dropped++;
  return { pairs, droppedPairs: dropped };
}

/**
 * Adjusted-Wald CI for the paired difference of proportions: 0.5 added to
 * each discordant cell for small-sample coverage. The point estimate stays
 * unadjusted; only the interval is smoothed.
 */
export function pairedLiftInterval(pairs: Pair[], z: number = Z_95): Interval {
  const n = pairs.length;
  if (n === 0) return { point: NaN, lo: NaN, hi: NaN };
  let b = 0;
  let c = 0;
  for (const p of pairs) {
    if (p.passA === 1 && p.passB === 0) b++;
    if (p.passA === 0 && p.passB === 1) c++;
  }
  const point = (b - c) / n;
  const bAdj = b + 0.5;
  const cAdj = c + 0.5;
  const nAdj = n + 1;
  const dAdj = (bAdj - cAdj) / nAdj;
  const varAdj = (bAdj + cAdj - ((bAdj - cAdj) * (bAdj - cAdj)) / nAdj) / (nAdj * nAdj);
  const half = z * Math.sqrt(Math.max(0, varAdj));
  return { point, lo: dAdj - half, hi: dAdj + half };
}

function costPerSuccess(pairs: Pair[], pick: "A" | "B"): number | null {
  let cost = 0;
  let succ = 0;
  for (const p of pairs) {
    cost += pick === "A" ? p.costA : p.costB;
    succ += pick === "A" ? p.passA : p.passB;
  }
  return succ > 0 ? cost / succ : null;
}

/** Wall-clock per success; null when any trial lacks a time or successes are zero. */
function timePerSuccess(pairs: Pair[], pick: "A" | "B"): number | null {
  let time = 0;
  let succ = 0;
  for (const p of pairs) {
    const t = pick === "A" ? p.timeA : p.timeB;
    if (t === null) return null;
    time += t;
    succ += pick === "A" ? p.passA : p.passB;
  }
  return succ > 0 ? time / succ : null;
}

export interface BootstrapOptions {
  B?: number;
  alpha?: number;
  seed?: number;
}

interface CostBootstrap {
  delta: Interval | null;
  retainedFraction: number;
  cpsA: number | null;
  cpsB: number | null;
  /** Time-per-success delta from the SAME resamples; null when times are absent. */
  timeDelta: Interval | null;
  tpsA: number | null;
  tpsB: number | null;
}

/**
 * Paired bootstrap over pairs for the cost-per-success delta, and the
 * time-per-success delta from the same resample sequence (time is money's
 * co-headline: same outcome, fewer dollars AND fewer minutes, or say which).
 * Resamples where either side has zero successes have no defined ratio; they
 * are counted (the retained fraction is disclosed in the receipt) rather than
 * silently shrinking the interval.
 */
export function costBootstrap(pairs: Pair[], opts: BootstrapOptions = {}): CostBootstrap {
  const { B = 5000, alpha = 0.05, seed = 12345 } = opts;
  const P = pairs.length;
  const cpsA = costPerSuccess(pairs, "A");
  const cpsB = costPerSuccess(pairs, "B");
  const tpsA = timePerSuccess(pairs, "A");
  const tpsB = timePerSuccess(pairs, "B");
  const hasTime = tpsA !== null && tpsB !== null;
  if (P === 0 || cpsA === null || cpsB === null) {
    return { delta: null, retainedFraction: 0, cpsA, cpsB, timeDelta: null, tpsA, tpsB };
  }
  const rnd = mulberry32(seed);
  const deltas: number[] = [];
  const timeDeltas: number[] = [];
  const resample: Pair[] = new Array(P);
  for (let i = 0; i < B; i++) {
    for (let j = 0; j < P; j++) resample[j] = pairs[Math.floor(rnd() * P)]!;
    const a = costPerSuccess(resample, "A");
    const bb = costPerSuccess(resample, "B");
    if (a !== null && bb !== null) {
      deltas.push(a - bb);
      if (hasTime) {
        const ta = timePerSuccess(resample, "A");
        const tb = timePerSuccess(resample, "B");
        if (ta !== null && tb !== null) timeDeltas.push(ta - tb);
      }
    }
  }
  const retainedFraction = deltas.length / B;
  if (deltas.length === 0) return { delta: null, retainedFraction, cpsA, cpsB, timeDelta: null, tpsA, tpsB };
  deltas.sort((x, y) => x - y);
  timeDeltas.sort((x, y) => x - y);
  return {
    delta: {
      point: cpsA - cpsB,
      lo: quantileSorted(deltas, alpha / 2),
      hi: quantileSorted(deltas, 1 - alpha / 2),
    },
    retainedFraction,
    cpsA,
    cpsB,
    timeDelta:
      hasTime && timeDeltas.length > 0
        ? {
            point: tpsA! - tpsB!,
            lo: quantileSorted(timeDeltas, alpha / 2),
            hi: quantileSorted(timeDeltas, 1 - alpha / 2),
          }
        : null,
    tpsA,
    tpsB,
  };
}

const excludesZero = (i: Interval): boolean =>
  !Number.isNaN(i.lo) && !Number.isNaN(i.hi) && (i.lo > 0 || i.hi < 0);

const withinMargin = (i: Interval, margin: number): boolean =>
  !Number.isNaN(i.lo) && !Number.isNaN(i.hi) && i.lo >= -margin && i.hi <= margin;

export interface VerdictInputs {
  adjustedP: number;
  liftPoint: number;
  lift: Interval;
  equivalenceMargin: number;
  cost: Interval | null;
  armSuccesses: number;
  baseSuccesses: number;
  alpha: number;
}

/**
 * Verdict ladder:
 * 1. Success difference (exact test, family-adjusted) wins outright.
 * 2. Otherwise a cost ruling requires BOTH a real cost signal (CI excludes 0,
 *    both arms above the success floor) AND a named success status: parity
 *    only when equivalence was shown; otherwise the verdict says success is
 *    unresolved rather than implying parity.
 * 3. Anything else: inconclusive.
 */
export function decideVerdict(v: VerdictInputs): Verdict {
  if (v.adjustedP < v.alpha) {
    return v.liftPoint > 0 ? "better_success" : "worse_success";
  }
  const equivalent = withinMargin(v.lift, v.equivalenceMargin);
  const costRulable =
    v.cost !== null &&
    excludesZero(v.cost) &&
    v.armSuccesses >= MIN_SUCCESSES_FOR_COST_RULING &&
    v.baseSuccesses >= MIN_SUCCESSES_FOR_COST_RULING;
  if (!costRulable) return "inconclusive_need_more";
  const cheaper = v.cost!.point < 0;
  if (equivalent) return cheaper ? "cheaper_at_parity" : "more_expensive_at_parity";
  return cheaper ? "cheaper_but_success_unresolved" : "more_expensive_but_success_unresolved";
}

/**
 * Smallest total K that would resolve the equivalence margin AND clear the
 * success floor, PROJECTING the observed pair-type mix forward (counts scale
 * proportionally). A projection, not a promise: if the observed rates lean
 * toward a real success difference, no K fits the margin and this returns
 * null - extend and let the significance gate decide instead.
 */
export function suggestConfirmK(pairs: Pair[], margin: number, maxK = 500): number | null {
  const n = pairs.length;
  if (n === 0) return null;
  let b = 0;
  let c = 0;
  let sA = 0;
  let sB = 0;
  for (const p of pairs) {
    if (p.passA === 1 && p.passB === 0) b++;
    if (p.passA === 0 && p.passB === 1) c++;
    sA += p.passA;
    sB += p.passB;
  }
  for (let K = n; K <= maxK; K++) {
    const scale = K / n;
    const bAdj = Math.round(b * scale) + 0.5;
    const cAdj = Math.round(c * scale) + 0.5;
    const nAdj = K + 1;
    const dAdj = (bAdj - cAdj) / nAdj;
    const varAdj = (bAdj + cAdj - ((bAdj - cAdj) * (bAdj - cAdj)) / nAdj) / (nAdj * nAdj);
    const half = Z_95 * Math.sqrt(Math.max(0, varAdj));
    const okMargin = dAdj - half >= -margin && dAdj + half <= margin;
    const okFloor =
      Math.round(sA * scale) >= MIN_SUCCESSES_FOR_COST_RULING &&
      Math.round(sB * scale) >= MIN_SUCCESSES_FOR_COST_RULING;
    if (okMargin && okFloor) return K;
  }
  return null;
}

export function summarizeArm(arm: string, trials: Trial[]): ArmSummary {
  const done = trials.filter(isComparable);
  const excluded = trials.filter((t) => !isComparable(t));
  const n = done.length;
  const successes = done.filter((t) => t.pass).length;
  const totalCost = done.reduce((acc, t) => acc + t.cost.totalUsd, 0);
  const timesKnown = done.every((t) => t.wallMs !== undefined) && n > 0;
  const totalTime = done.reduce((acc, t) => acc + (t.wallMs ?? 0), 0);
  return {
    arm,
    n,
    successes,
    successRate: n > 0 ? successes / n : NaN,
    meanCostUsd: n > 0 ? totalCost / n : NaN,
    costPerSuccess: successes > 0 ? totalCost / successes : null,
    meanWallMs: timesKnown ? totalTime / n : null,
    timePerSuccessMs: timesKnown && successes > 0 ? totalTime / successes : null,
    excludedTrials: excluded.length,
    excludedSpendUsd: excluded.reduce((acc, t) => acc + t.cost.totalUsd, 0),
  };
}

export interface CompareOptions extends BootstrapOptions {
  equivalenceMargin?: number;
}

export function compareArm(
  arm: string,
  baseline: string,
  armTrials: Trial[],
  baseTrials: Trial[],
  opts: CompareOptions = {},
  adjustedP?: number,
): ArmComparison {
  const { alpha = 0.05, equivalenceMargin = 0.1 } = opts;
  const { pairs, droppedPairs } = pairUp(armTrials, baseTrials);
  let b = 0;
  let c = 0;
  let armSuccesses = 0;
  let baseSuccesses = 0;
  for (const p of pairs) {
    if (p.passA === 1 && p.passB === 0) b++;
    if (p.passA === 0 && p.passB === 1) c++;
    armSuccesses += p.passA;
    baseSuccesses += p.passB;
  }
  const mcnemarP = mcnemarExactP(b, c);
  const successLift = pairedLiftInterval(pairs);
  const cost = costBootstrap(pairs, opts);
  const finalP = adjustedP ?? mcnemarP;
  const verdict = decideVerdict({
    adjustedP: finalP,
    liftPoint: successLift.point,
    lift: successLift,
    equivalenceMargin,
    cost: cost.delta,
    armSuccesses,
    baseSuccesses,
    alpha,
  });
  let confirmK: number | null = null;
  if (verdict === "inconclusive_need_more" || verdict.endsWith("_unresolved")) {
    const k = suggestConfirmK(pairs, equivalenceMargin);
    if (k !== null && k > pairs.length) confirmK = k;
  }

  const doNotClaim: string[] = [];
  if (verdict !== "better_success" && verdict !== "worse_success") {
    doNotClaim.push("a success-rate difference between the arms");
  }
  if (verdict !== "cheaper_at_parity" && verdict !== "more_expensive_at_parity") {
    doNotClaim.push("success parity between the arms");
  }
  if (
    armSuccesses < MIN_SUCCESSES_FOR_COST_RULING ||
    baseSuccesses < MIN_SUCCESSES_FOR_COST_RULING
  ) {
    doNotClaim.push(
      `any cost-per-success or time-per-success comparison (an arm has under ${MIN_SUCCESSES_FOR_COST_RULING} successes)`,
    );
  }
  return {
    arm,
    baseline,
    pairsUsed: pairs.length,
    droppedPairs,
    successLift,
    mcnemarP,
    adjustedP: finalP,
    resolvableLift: Number.isNaN(successLift.hi)
      ? NaN
      : (successLift.hi - successLift.lo) / 2,
    equivalenceMargin,
    costPerSuccessDelta: cost.delta,
    costResamplesRetained: cost.retainedFraction,
    costParityPct:
      cost.cpsA !== null && cost.cpsB !== null && cost.cpsB !== 0
        ? (cost.cpsA - cost.cpsB) / cost.cpsB
        : null,
    timePerSuccessDelta: cost.timeDelta,
    timeParityPct:
      cost.tpsA !== null && cost.tpsB !== null && cost.tpsB !== 0
        ? (cost.tpsA - cost.tpsB) / cost.tpsB
        : null,
    confirmK,
    verdict,
    doNotClaim,
  };
}

/**
 * Compare every non-baseline arm to the baseline with Holm step-down applied
 * to the exact McNemar p-values, so family-wise error stays at alpha across
 * an N-arm bake-off.
 */
export function compareAll(
  trialsByArm: Map<string, Trial[]>,
  baseline: string,
  opts: CompareOptions = {},
): FamilyResult {
  const baseTrials = trialsByArm.get(baseline);
  if (!baseTrials) throw new Error(`baseline arm not found: ${baseline}`);
  const armNames = [...trialsByArm.keys()].filter((a) => a !== baseline);

  const raw = armNames.map((arm) => {
    const { pairs } = pairUp(trialsByArm.get(arm)!, baseTrials);
    let b = 0;
    let c = 0;
    for (const p of pairs) {
      if (p.passA === 1 && p.passB === 0) b++;
      if (p.passA === 0 && p.passB === 1) c++;
    }
    return { arm, p: mcnemarExactP(b, c) };
  });

  // Holm step-down adjusted p-values: sort ascending, adj_i = max_{j<=i}((m-j)*p_j), cap 1.
  const order = [...raw].sort((x, y) => x.p - y.p);
  const m = order.length;
  const adjusted = new Map<string, number>();
  let running = 0;
  order.forEach((entry, i) => {
    running = Math.max(running, Math.min(1, (m - i) * entry.p));
    adjusted.set(entry.arm, running);
  });

  const comparisons = armNames.map((arm) =>
    compareArm(arm, baseline, trialsByArm.get(arm)!, baseTrials, opts, adjusted.get(arm)),
  );
  return { baseline, familySize: m, comparisons };
}
