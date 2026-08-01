/**
 * Rendering: receipt -> ranked console table, and spec -> pre-run estimate.
 * Pure string builders, no I/O, so every line the user sees is testable.
 *
 * The estimate is built only from prior receipts on disk (matching arm
 * configurations); it never calls a provider. When no prior data exists the
 * honest output is "unknown, run a K=1 calibration", not a guess.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Receipt, RunSpec, ArmSpec, TrialRow } from "./runner.ts";
import type { ArmComparison, ArmSummary } from "./types.ts";

export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "$0";
  const abs = Math.abs(v);
  const digits = abs >= 100 ? 0 : abs >= 1 ? 2 : 4;
  return `${v < 0 ? "-" : ""}$${abs.toFixed(digits)}`;
}

export function fmtSecs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "n/a";
  const s = ms / 1000;
  const body = Math.abs(s) >= 100 ? Math.abs(s).toFixed(0) : Math.abs(s).toFixed(1);
  return `${s < 0 ? "-" : ""}${body}s`;
}

export function fmtPts(v: number): string {
  const pts = v * 100;
  const s = Math.abs(pts) >= 10 ? pts.toFixed(0) : pts.toFixed(1);
  return `${pts > 0 ? "+" : ""}${s}`;
}

function fmtRate(rate: number): string {
  return `${(rate * 100).toFixed(0)}%`;
}

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [line(header), sep, ...rows.map(line)].join("\n");
}

/** Sort arms for display: best $/success first, no-success arms last. */
export function rankArms(summaries: ArmSummary[]): ArmSummary[] {
  return [...summaries].sort((a, b) => {
    if (a.costPerSuccess === null && b.costPerSuccess === null) return a.arm.localeCompare(b.arm);
    if (a.costPerSuccess === null) return 1;
    if (b.costPerSuccess === null) return -1;
    return a.costPerSuccess - b.costPerSuccess;
  });
}

export function renderReceipt(receipt: Receipt): string {
  const { spec, family, summaries } = receipt;
  const byArm = new Map(family.comparisons.map((c) => [c.arm, c] as [string, ArmComparison]));
  const ranked = rankArms(summaries);

  const rows = ranked.map((s) => {
    const cmp = byArm.get(s.arm);
    const isBaseline = s.arm === spec.baseline;
    return [
      isBaseline ? `${s.arm} (baseline)` : s.arm,
      String(s.n),
      `${s.successes}/${s.n} (${fmtRate(s.successRate)})`,
      fmtUsd(s.meanCostUsd),
      fmtUsd(s.costPerSuccess),
      fmtSecs(s.timePerSuccessMs),
      cmp
        ? cmp.costPerSuccessDelta
          ? `${fmtUsd(cmp.costPerSuccessDelta.point)} [${fmtUsd(cmp.costPerSuccessDelta.lo)}, ${fmtUsd(cmp.costPerSuccessDelta.hi)}]`
          : "n/a"
        : "-",
      cmp ? `${fmtPts(cmp.successLift.point)} [${fmtPts(cmp.successLift.lo)}, ${fmtPts(cmp.successLift.hi)}]` : "-",
      cmp ? cmp.verdict : "-",
    ];
  });

  const out: string[] = [];
  out.push(`plzebo ${receipt.plzeboVersion} - ${spec.name}`);
  out.push("");
  out.push(
    table(
      ["arm", "n", "success", "$/run", "$/success", "time/succ", "d$/success vs base [95% CI]", "lift pts [95% CI]", "verdict"],
      rows,
    ),
  );

  for (const cmp of family.comparisons) {
    if (cmp.timePerSuccessDelta) {
      const d = cmp.timePerSuccessDelta;
      out.push(
        `time (${cmp.arm}): d time/success vs base ${fmtSecs(d.point)} [${fmtSecs(d.lo)}, ${fmtSecs(d.hi)}] ` +
          `(wall-clock, paired; noisier than tokens on a shared machine)`,
      );
    }
  }

  const excluded = summaries.filter((s) => s.excludedTrials > 0);
  if (excluded.length > 0) {
    out.push("");
    for (const s of excluded) {
      out.push(
        `excluded: ${s.arm} had ${s.excludedTrials} crashed trial(s) (${fmtUsd(s.excludedSpendUsd)} spent); excluded from comparison, never hidden`,
      );
    }
  }

  for (const cmp of family.comparisons) {
    const notes: string[] = [];
    if (cmp.droppedPairs > 0) notes.push(`${cmp.droppedPairs} unmatched pair(s) dropped`);
    if (cmp.costResamplesRetained < 1 && cmp.costPerSuccessDelta) {
      notes.push(`cost CI from ${(cmp.costResamplesRetained * 100).toFixed(0)}% of resamples`);
    }
    if (notes.length > 0) out.push(`note (${cmp.arm}): ${notes.join("; ")}`);
    for (const claim of cmp.doNotClaim) out.push(`do not claim (${cmp.arm}): ${claim}`);
  }

  const summariesByArm = new Map(summaries.map((s) => [s.arm, s]));
  for (const cmp of family.comparisons) {
    if (cmp.confirmK === null) continue;
    const added = cmp.confirmK - cmp.pairsUsed;
    const armMean = summariesByArm.get(cmp.arm)?.meanCostUsd;
    const baseMean = summariesByArm.get(cmp.baseline)?.meanCostUsd;
    const estCost =
      armMean !== undefined && baseMean !== undefined && Number.isFinite(armMean) && Number.isFinite(baseMean)
        ? ` (est +${fmtUsd((armMean + baseMean) * added)})`
        : "";
    out.push(
      `to confirm (${cmp.arm}): if observed rates hold, K=${cmp.confirmK} resolves the ` +
        `±${(cmp.equivalenceMargin * 100).toFixed(0)}pt margin - plzebo extend <receipt.json> --to-k ${cmp.confirmK}${estCost}`,
    );
  }

  const floors = family.comparisons
    .map((c) => c.resolvableLift)
    .filter((f) => Number.isFinite(f));
  if (floors.length > 0) {
    out.push("");
    out.push(`resolution: this run resolves success lifts larger than ~${(Math.max(...floors) * 100).toFixed(0)} pts`);
  }

  out.push("");
  out.push(`total metered spend: ${fmtUsd(receipt.totalSpendUsd)} (pricing table ${receipt.pricingTableVersion}; tokens are ground truth)`);
  out.push(`estimand: ${receipt.estimand}`);
  return out.join("\n");
}

/* ---------------------------- estimation ---------------------------- */

export interface ArmEstimate {
  arm: string;
  /** Mean metered cost per trial from prior receipts; null = no data. */
  estCostPerTrialUsd: number | null;
  estCostUsd: number | null;
  priorTrials: number;
  sameFixture: boolean;
}

export interface RunEstimate {
  trialsTotal: number;
  arms: ArmEstimate[];
  /** Sum over arms with data; null when NO arm has data. */
  estTotalUsd: number | null;
  /** True when every arm has prior data, so the total is not a floor. */
  complete: boolean;
  estWallMsSerial: number | null;
  receiptsScanned: number;
}

function armConfigKey(arm: ArmSpec): string {
  return JSON.stringify({
    cmd: arm.cmd,
    rewrite: arm.rewrite ?? null,
    cacheMode: arm.cacheMode ?? "cold",
    auth: arm.auth ?? "placebo",
    upstreams: arm.upstreams ?? null,
    keysFrom: arm.keysFrom ?? null,
  });
}

async function readReceipts(receiptRoot: string): Promise<Receipt[]> {
  let entries: string[];
  try {
    entries = await readdir(receiptRoot);
  } catch {
    return [];
  }
  const receipts: Receipt[] = [];
  for (const entry of entries) {
    try {
      const text = await readFile(join(receiptRoot, entry, "receipt.json"), "utf8");
      receipts.push(JSON.parse(text) as Receipt);
    } catch {
      /* not a receipt dir; skip */
    }
  }
  return receipts;
}

/**
 * Estimate a run's cost from prior receipts. An arm matches prior data when
 * its full configuration (cmd + rewrite + cacheMode) is identical; same-
 * fixture data is preferred over cross-fixture data.
 */
export async function estimateRun(spec: RunSpec, receiptRoot: string): Promise<RunEstimate> {
  const receipts = await readReceipts(receiptRoot);
  const armNames = Object.keys(spec.arms);
  const trialsTotal = spec.k * armNames.length;

  const arms: ArmEstimate[] = [];
  const wallSamples: number[] = [];
  for (const name of armNames) {
    const key = armConfigKey(spec.arms[name]!);
    const matches: { trial: TrialRow; sameFixture: boolean }[] = [];
    for (const receipt of receipts) {
      for (const [priorName, priorArm] of Object.entries(receipt.spec.arms)) {
        if (armConfigKey(priorArm) !== key) continue;
        const sameFixture =
          receipt.spec.fixture.repo === spec.fixture.repo && receipt.spec.fixture.ref === spec.fixture.ref;
        for (const trial of receipt.trials) {
          // Crashed trials never priced a full loop run (a spawn failure or
          // auth error can record $0), so they would drag the estimate toward
          // zero and defeat estimate-as-consent. Timeouts keep their spend and
          // stay: they are graded failures that paid full price.
          if (trial.arm === priorName && trial.status !== "crashed") matches.push({ trial, sameFixture });
        }
      }
    }
    const preferred = matches.some((m) => m.sameFixture) ? matches.filter((m) => m.sameFixture) : matches;
    if (preferred.length === 0) {
      arms.push({ arm: name, estCostPerTrialUsd: null, estCostUsd: null, priorTrials: 0, sameFixture: false });
      continue;
    }
    const perTrial =
      preferred.reduce((a, m) => a + m.trial.cost.totalUsd, 0) / preferred.length;
    for (const m of preferred) if (m.trial.wallMs !== undefined) wallSamples.push(m.trial.wallMs);
    arms.push({
      arm: name,
      estCostPerTrialUsd: perTrial,
      estCostUsd: perTrial * spec.k,
      priorTrials: preferred.length,
      sameFixture: preferred[0]!.sameFixture,
    });
  }

  const withData = arms.filter((a) => a.estCostUsd !== null);
  const meanWall = wallSamples.length > 0 ? wallSamples.reduce((a, b) => a + b, 0) / wallSamples.length : null;
  return {
    trialsTotal,
    arms,
    estTotalUsd: withData.length > 0 ? withData.reduce((a, x) => a + x.estCostUsd!, 0) : null,
    complete: withData.length === arms.length,
    estWallMsSerial: meanWall !== null ? meanWall * trialsTotal : null,
    receiptsScanned: receipts.length,
  };
}

function fmtDuration(ms: number): string {
  if (ms < 90_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function renderEstimate(spec: RunSpec, est: RunEstimate): string {
  const out: string[] = [];
  const armCount = Object.keys(spec.arms).length;
  out.push(`estimate - ${spec.name}`);
  out.push(`  ${armCount} arm(s) x K=${spec.k} pair(s) = ${est.trialsTotal} trials`);
  for (const a of est.arms) {
    if (a.estCostPerTrialUsd === null) {
      out.push(`  ${a.arm}: no prior cost data for this arm configuration`);
    } else {
      const src = `${a.priorTrials} prior trial(s)${a.sameFixture ? ", same fixture" : ", DIFFERENT fixture"}`;
      out.push(
        `  ${a.arm}: ~${fmtUsd(a.estCostPerTrialUsd)}/trial x ${spec.k} = ~${fmtUsd(a.estCostUsd)} (${src})`,
      );
    }
  }
  if (est.estTotalUsd === null) {
    out.push(`  estimated total: unknown - no prior receipts match any arm; run a K=1 calibration first`);
  } else {
    const qualifier = est.complete ? "" : " PLUS unknown spend for the arms without data";
    out.push(`  estimated total: ~${fmtUsd(est.estTotalUsd)}${qualifier}`);
  }
  out.push(`  budget: ${spec.budgetUsd !== undefined ? fmtUsd(spec.budgetUsd) + " (gateway kill switch)" : "NOT SET"}`);
  if (est.estWallMsSerial !== null) out.push(`  est wall-clock (serial): ~${fmtDuration(est.estWallMsSerial)}`);
  out.push(`  (estimate built from ${est.receiptsScanned} local receipt(s); no tokens were spent)`);
  return out.join("\n");
}
