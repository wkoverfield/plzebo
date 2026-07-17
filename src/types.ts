/**
 * Core data model. A run is N arms x K paired trials; each trial produces a
 * pass/fail from the oracle and a cost-tree from the metering gateway.
 */

/** One model call, as recorded at the gateway. */
export interface CostNode {
  role: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** All model calls made by one loop invocation, summed. */
export interface CostTree {
  nodes: CostNode[];
  totalUsd: number;
  totalTokens: number;
}

/**
 * One arm's attempt at one paired task instance. `pairId` links trials of
 * different arms that ran against the identical task/seed, so comparisons are
 * paired (the bootstrap resamples pairs, not independent runs).
 */
export interface Trial {
  arm: string;
  pairId: number;
  pass: boolean;
  cost: CostTree;
  wallMs?: number;
}

/** Point estimate with a bootstrap confidence interval. */
export interface Interval {
  point: number;
  lo: number;
  hi: number;
}

export type Verdict =
  | "better_success" // arm succeeds more than baseline (CI excludes 0, positive)
  | "worse_success" // arm succeeds less than baseline (CI excludes 0, negative)
  | "cheaper_at_parity" // success indistinguishable, arm costs less per success
  | "more_expensive_at_parity" // success indistinguishable, arm costs more per success
  | "inconclusive_need_more"; // not enough signal to separate the arms

export interface ArmSummary {
  arm: string;
  n: number;
  successes: number;
  successRate: number;
  meanCostUsd: number;
  /** Total spend / successes. null when the arm never succeeded. */
  costPerSuccess: number | null;
}

export interface ArmComparison {
  arm: string;
  baseline: string;
  /** successRate(arm) - successRate(baseline), paired. */
  successLift: Interval;
  /** costPerSuccess(arm) - costPerSuccess(baseline), in USD. */
  costPerSuccessDelta: Interval;
  /** (cps_arm - cps_base) / cps_base. Negative means the arm is cheaper. */
  costParityPct: number | null;
  verdict: Verdict;
}
