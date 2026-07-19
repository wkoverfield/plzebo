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
  /** Cache token counts stay in the receipt so USD is recomputable from raw rows. */
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Upstream HTTP status: a metered 4xx/5xx explains a failed trial from the receipt alone. */
  status: number;
  usageSource: "reported" | "estimated" | "absent";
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
 * paired.
 *
 * Every pairId must be a DISTINCT task instance. Repeating a task across
 * pairIds correlates pairs and voids the intervals; when task suites land,
 * `taskId` marks the clusters and comparison switches to a cluster bootstrap.
 */
export interface Trial {
  arm: string;
  pairId: number;
  taskId?: string;
  /** Timeouts are graded failures (spend included); only crashes are excluded, spend disclosed. */
  status?: "completed" | "crashed" | "timeout";
  pass: boolean;
  cost: CostTree;
  wallMs?: number;
}

/** Point estimate with a confidence interval. */
export interface Interval {
  point: number;
  lo: number;
  hi: number;
}

export type Verdict =
  | "better_success" // arm succeeds more than baseline (gate significant, positive)
  | "worse_success" // arm succeeds less than baseline (gate significant, negative)
  | "cheaper_at_parity" // success equivalent within margin AND cost CI excludes 0, lower
  | "more_expensive_at_parity" // success equivalent within margin AND cost CI excludes 0, higher
  | "cheaper_but_success_unresolved" // cost CI excludes 0 (lower) but success neither differs nor is equivalent
  | "more_expensive_but_success_unresolved" // cost CI excludes 0 (higher), success unresolved
  | "inconclusive_need_more"; // no claim survives the gates

export interface ArmSummary {
  arm: string;
  n: number;
  successes: number;
  successRate: number;
  meanCostUsd: number;
  /** Total spend / successes. null when the arm never succeeded. */
  costPerSuccess: number | null;
  /** Wall-clock co-metrics; null when any trial predates time capture.
   * Time is a headline alongside cost: usage-limited plans are priced in
   * time windows, and a loop can be cheaper in tokens yet slower to the
   * same outcome. */
  meanWallMs: number | null;
  timePerSuccessMs: number | null;
  /** Spend on trials that never completed; excluded from the comparison, never hidden. */
  excludedTrials: number;
  excludedSpendUsd: number;
}

export interface ArmComparison {
  arm: string;
  baseline: string;
  /** Matched completed pairs the comparison ran on. */
  pairsUsed: number;
  /** Trials that had no completed partner in the other arm. */
  droppedPairs: number;
  /** successRate(arm) - successRate(baseline), paired. CI is adjusted-Wald. */
  successLift: Interval;
  /** Exact McNemar two-sided p over discordant pairs; the significance gate. */
  mcnemarP: number;
  /** Holm-adjusted p when part of a multi-arm family; equals mcnemarP alone. */
  adjustedP: number;
  /** Half-width of the lift CI: the smallest lift this run could have resolved. */
  resolvableLift: number;
  /** The +/- margin inside which success is declared equivalent (parity). */
  equivalenceMargin: number;
  /** costPerSuccess(arm) - costPerSuccess(baseline), USD. Bootstrap CI. */
  costPerSuccessDelta: Interval | null;
  /** Fraction of bootstrap resamples usable for the cost CI (both sides had successes). */
  costResamplesRetained: number;
  /** (cps_arm - cps_base) / cps_base. Point estimate only; no interval is claimed. */
  costParityPct: number | null;
  /** timePerSuccess(arm) - timePerSuccess(baseline), ms; same resamples as
   * the cost bootstrap. Wall-clock on a shared machine is noisier than
   * tokens; pairing and interleaving absorb drift but not co-located load. */
  timePerSuccessDelta: Interval | null;
  /** (tps_arm - tps_base) / tps_base. Point estimate only. */
  timeParityPct: number | null;
  /** Smallest total K projected to resolve the equivalence margin and the
   * success floor IF observed rates hold; null when resolved, when rates
   * lean toward a real difference, or beyond the projection horizon. */
  confirmK: number | null;
  verdict: Verdict;
  /** Claims this data cannot support; consumers must not launder these away. */
  doNotClaim: string[];
}

export interface FamilyResult {
  baseline: string;
  familySize: number;
  comparisons: ArmComparison[];
}
