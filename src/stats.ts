/**
 * The credibility core: paired-bootstrap comparison of two arms on both
 * success rate and cost-per-successful-outcome. No dependency, so the math is
 * auditable in one file.
 *
 * The honesty rule lives in `decideVerdict`: a difference is only named when
 * its confidence interval excludes zero. Otherwise the verdict is a parity or
 * "need more" statement, never a point estimate dressed as a finding.
 */

import type { Trial, Interval, ArmSummary, ArmComparison, Verdict } from "./types.ts";

export function mean(xs: number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/**
 * Seedable PRNG (mulberry32). The bootstrap must be deterministic given a seed
 * so a receipt is reproducible and tests are stable; the product seeds it once
 * per run.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
  return sorted[idx]!;
}

/** A paired observation: one arm ("A") and the baseline ("B") on the same task. */
interface Pair {
  passA: number;
  passB: number;
  costA: number;
  costB: number;
}

/** Join an arm's trials to the baseline's by `pairId`; unmatched trials drop. */
export function pairUp(armTrials: Trial[], baseTrials: Trial[]): Pair[] {
  const baseByPair = new Map<number, Trial>();
  for (const t of baseTrials) baseByPair.set(t.pairId, t);
  const pairs: Pair[] = [];
  for (const a of armTrials) {
    const b = baseByPair.get(a.pairId);
    if (!b) continue;
    pairs.push({
      passA: a.pass ? 1 : 0,
      passB: b.pass ? 1 : 0,
      costA: a.cost.totalUsd,
      costB: b.cost.totalUsd,
    });
  }
  return pairs;
}

function successRate(pairs: Pair[], pick: "A" | "B"): number {
  return mean(pairs.map((p) => (pick === "A" ? p.passA : p.passB)));
}

/** Total spend / successes for one side of the pairs; null when no successes. */
function costPerSuccess(pairs: Pair[], pick: "A" | "B"): number | null {
  let cost = 0;
  let succ = 0;
  for (const p of pairs) {
    const passed = pick === "A" ? p.passA : p.passB;
    cost += pick === "A" ? p.costA : p.costB;
    succ += passed;
  }
  return succ > 0 ? cost / succ : null;
}

export interface BootstrapOptions {
  B?: number;
  alpha?: number;
  seed?: number;
}

export interface BootstrapResult {
  successLift: Interval;
  costPerSuccessDelta: Interval;
  cpsA: number | null;
  cpsB: number | null;
}

/**
 * One paired bootstrap drives both statistics off the *same* resamples, so the
 * success and cost intervals are mutually consistent. Resampling is over pairs
 * (the unit of pairing), not individual runs.
 */
export function pairedBootstrap(pairs: Pair[], opts: BootstrapOptions = {}): BootstrapResult {
  const { B = 5000, alpha = 0.05, seed = 12345 } = opts;
  const P = pairs.length;
  const rnd = mulberry32(seed);

  const liftSamples: number[] = [];
  const cpsDeltaSamples: number[] = [];

  const resample: Pair[] = new Array(P);
  for (let b = 0; b < B; b++) {
    for (let i = 0; i < P; i++) resample[i] = pairs[Math.floor(rnd() * P)]!;
    liftSamples.push(successRate(resample, "A") - successRate(resample, "B"));
    const a = costPerSuccess(resample, "A");
    const bb = costPerSuccess(resample, "B");
    // A resample with zero successes on either side has no defined cost ratio;
    // it contributes to the success interval but not the cost interval.
    if (a !== null && bb !== null) cpsDeltaSamples.push(a - bb);
  }

  liftSamples.sort((x, y) => x - y);
  cpsDeltaSamples.sort((x, y) => x - y);

  const cpsA = costPerSuccess(pairs, "A");
  const cpsB = costPerSuccess(pairs, "B");

  return {
    successLift: {
      point: successRate(pairs, "A") - successRate(pairs, "B"),
      lo: percentile(liftSamples, alpha / 2),
      hi: percentile(liftSamples, 1 - alpha / 2),
    },
    costPerSuccessDelta: {
      point: cpsA !== null && cpsB !== null ? cpsA - cpsB : NaN,
      lo: percentile(cpsDeltaSamples, alpha / 2),
      hi: percentile(cpsDeltaSamples, 1 - alpha / 2),
    },
    cpsA,
    cpsB,
  };
}

const includesZero = (i: Interval): boolean => i.lo <= 0 && i.hi >= 0;

/**
 * Success dominates the verdict: if the arms differ in whether they get the job
 * done, cost is moot. Only when success is indistinguishable do we rule on
 * cost, and only when the cost interval also excludes zero.
 */
export function decideVerdict(successLift: Interval, costPerSuccessDelta: Interval): Verdict {
  if (!includesZero(successLift)) {
    return successLift.point > 0 ? "better_success" : "worse_success";
  }
  if (Number.isNaN(costPerSuccessDelta.point) || includesZero(costPerSuccessDelta)) {
    return "inconclusive_need_more";
  }
  return costPerSuccessDelta.point < 0 ? "cheaper_at_parity" : "more_expensive_at_parity";
}

export function summarizeArm(arm: string, trials: Trial[]): ArmSummary {
  const n = trials.length;
  const successes = trials.filter((t) => t.pass).length;
  const totalCost = trials.reduce((acc, t) => acc + t.cost.totalUsd, 0);
  return {
    arm,
    n,
    successes,
    successRate: n > 0 ? successes / n : NaN,
    meanCostUsd: n > 0 ? totalCost / n : NaN,
    costPerSuccess: successes > 0 ? totalCost / successes : null,
  };
}

export function compareArm(
  arm: string,
  baseline: string,
  armTrials: Trial[],
  baseTrials: Trial[],
  opts: BootstrapOptions = {},
): ArmComparison {
  const pairs = pairUp(armTrials, baseTrials);
  const { successLift, costPerSuccessDelta, cpsA, cpsB } = pairedBootstrap(pairs, opts);
  const costParityPct =
    cpsA !== null && cpsB !== null && cpsB !== 0 ? (cpsA - cpsB) / cpsB : null;
  return {
    arm,
    baseline,
    successLift,
    costPerSuccessDelta,
    costParityPct,
    verdict: decideVerdict(successLift, costPerSuccessDelta),
  };
}
