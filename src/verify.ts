/**
 * Receipt verification: recompute everything derivable from a receipt's raw
 * rows and report every divergence from what the receipt claims. A receipt
 * whose stats cannot be reproduced from its own trials, or whose spec no
 * longer matches its pre-registration hash, is not evidence.
 *
 * What is recomputed:
 *   - spec hash (pre-registration integrity)
 *   - per-arm summaries from the trial rows
 *   - the full comparison family (McNemar gate, lift CI, cost bootstrap,
 *     verdicts) with the receipt's own seed and margin
 *   - total spend vs the sum of per-trial cost-trees
 *   - per-node USD from token counts, when the bundled pricing table matches
 *     the receipt's pricing_table_version (otherwise disclosed as skipped)
 *
 * Pure function over the parsed receipt; the CLI wraps it.
 */

import { canonicalHash, type Receipt } from "./runner.ts";
import { compareAll, summarizeArm } from "./stats.ts";
import { DEFAULT_PRICING, priceUsage } from "./pricing.ts";
import type { Trial } from "./types.ts";

export interface VerifyFinding {
  field: string;
  message: string;
}

export interface VerifyResult {
  ok: boolean;
  findings: VerifyFinding[];
  /** Checks that could not run (e.g. unknown pricing table), disclosed. */
  skipped: string[];
}

const EPS = 1e-9;

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * Deep compare where numbers use epsilon equality. A field entirely absent
 * from one side is a version skew (receipts written by an older or newer
 * plzebo), disclosed as a skip: the receipt claims less, or more, than this
 * build recomputes - neither is a divergent CLAIM. A field present on both
 * sides with different values is always a finding.
 */
function diverges(path: string, expected: unknown, actual: unknown, out: VerifyFinding[], skipped: string[]): void {
  if (expected !== undefined && actual === undefined) {
    skipped.push(`${path}: absent from receipt (written before this field existed)`);
    return;
  }
  if (expected === undefined && actual !== undefined) {
    skipped.push(`${path}: in receipt but not recomputable by this build`);
    return;
  }
  if (typeof expected === "number" && typeof actual === "number") {
    if (!near(expected, actual)) {
      out.push({ field: path, message: `recomputed ${expected}, receipt says ${actual}` });
    }
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push({ field: path, message: `recomputed ${expected.length} entries, receipt has ${actual.length}` });
      return;
    }
    expected.forEach((e, i) => diverges(`${path}[${i}]`, e, actual[i], out, skipped));
    return;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      diverges(`${path}.${key}`, (expected as Record<string, unknown>)[key], (actual as Record<string, unknown>)[key], out, skipped);
    }
    return;
  }
  if (expected !== actual) {
    out.push({ field: path, message: `recomputed ${JSON.stringify(expected)}, receipt says ${JSON.stringify(actual)}` });
  }
}

export function verifyReceipt(receipt: Receipt): VerifyResult {
  const findings: VerifyFinding[] = [];
  const skipped: string[] = [];

  // 1. Pre-registration: the inlined spec must still hash to specHash.
  const rehash = canonicalHash(receipt.spec);
  if (rehash !== receipt.specHash) {
    findings.push({
      field: "specHash",
      message: `spec hashes to ${rehash.slice(0, 12)}..., receipt pre-registered ${receipt.specHash.slice(0, 12)}... (spec or hash was edited after the fact)`,
    });
  }

  // 2. Summaries and the comparison family, from raw trial rows only.
  const armNames = Object.keys(receipt.spec.arms);
  const byArm = new Map<string, Trial[]>();
  for (const name of armNames) byArm.set(name, receipt.trials.filter((t) => t.arm === name));

  const summaries = armNames.map((name) => summarizeArm(name, byArm.get(name) ?? []));
  diverges("summaries", summaries, receipt.summaries, findings, skipped);

  const family = compareAll(byArm, receipt.spec.baseline, {
    seed: receipt.spec.seed ?? 12345,
    equivalenceMargin: receipt.spec.equivalenceMargin,
  });
  diverges("family", family, receipt.family, findings, skipped);

  // 3. Total spend must equal the sum of the per-trial cost-trees.
  const trialSum = receipt.trials.reduce((a, t) => a + t.cost.totalUsd, 0);
  if (!near(trialSum, receipt.totalSpendUsd)) {
    findings.push({
      field: "totalSpendUsd",
      message: `trial cost-trees sum to ${trialSum}, receipt claims ${receipt.totalSpendUsd}`,
    });
  }

  // 4. Node-level: totals must equal their nodes, and USD must re-derive from
  //    tokens when the pricing table is the bundled one.
  const canReprice = receipt.pricingTableVersion === DEFAULT_PRICING.version;
  if (!canReprice) {
    skipped.push(
      `usd-from-tokens recompute: receipt used pricing table ${receipt.pricingTableVersion}, this build bundles ${DEFAULT_PRICING.version}`,
    );
  }
  receipt.trials.forEach((t, i) => {
    const nodeSum = t.cost.nodes.reduce((a, n) => a + n.usd, 0);
    if (!near(nodeSum, t.cost.totalUsd)) {
      findings.push({ field: `trials[${i}].cost.totalUsd`, message: `nodes sum to ${nodeSum}, tree claims ${t.cost.totalUsd}` });
    }
    if (canReprice) {
      t.cost.nodes.forEach((n, j) => {
        if (n.cacheReadTokens === undefined || n.cacheWriteTokens === undefined) {
          skipped.push(`trials[${i}].nodes[${j}]: pre-cache-fields receipt; usd not recomputable`);
          return;
        }
        const usd = priceUsage(DEFAULT_PRICING, n.model, {
          inputTokens: n.inputTokens,
          outputTokens: n.outputTokens,
          cacheReadTokens: n.cacheReadTokens,
          cacheWriteTokens: n.cacheWriteTokens,
        });
        if (usd === null) {
          skipped.push(`trials[${i}].nodes[${j}]: model ${n.model} not in bundled pricing table`);
        } else if (!near(usd, n.usd)) {
          findings.push({
            field: `trials[${i}].cost.nodes[${j}].usd`,
            message: `tokens price to ${usd}, node claims ${n.usd}`,
          });
        }
      });
    }
  });

  return { ok: findings.length === 0, findings, skipped };
}

export function renderVerify(path: string, result: VerifyResult): string {
  const out: string[] = [];
  if (result.ok) {
    out.push(`VERIFIED: ${path}`);
    out.push(`  spec hash, summaries, comparison family, and cost totals all recompute from the raw trial rows`);
  } else {
    out.push(`MISMATCH: ${path} does not reproduce from its own raw rows`);
    for (const f of result.findings) out.push(`  ${f.field}: ${f.message}`);
  }
  for (const s of result.skipped) out.push(`  skipped: ${s}`);
  return out.join("\n");
}
