/**
 * The trial orchestrator: runs N arms x K paired trials and writes the
 * receipt. Design invariants, each from the adversarial review:
 *
 * - PRE-REGISTRATION: the spec (timeout, K, arms, oracle, policy) is hashed
 *   BEFORE trial 1 and stamped into the receipt; a receipt whose config was
 *   chosen after seeing data is visibly a different receipt.
 * - INTERLEAVING: pairs run back-to-back with a seeded coin-flip order per
 *   pair (AB or BA), so provider drift lands inside pairs where the paired
 *   analysis absorbs it, and neither arm systematically goes first.
 * - CACHE-COLD: the gateway strips cache_control, and every trial's task
 *   carries a unique fixed-length nonce so byte-identical prompts cannot hit
 *   a provider cache warmed by an earlier trial or the other arm.
 * - CENSORING POLICY (pre-registered): timeout = graded failure, spend
 *   included. Spawn failure or zero metered calls = crashed (excluded from
 *   comparison, spend disclosed). Zero metered calls also flags suspected
 *   meter bypass.
 * - SCOPING: the receipt's claim text is generated, never free-typed, and
 *   names the fixture, the estimand, and the single-task limitation.
 */

import { randomBytes, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Gateway, type GatewayOptions, type TrialConfig } from "./gateway.ts";
import { createWorkspace, type FixtureSpec } from "./fixture.ts";
import { gradePristine, type OracleSpec, type OracleResult } from "./oracle.ts";
import { runArmCommand, assertNotNested } from "./arm.ts";
import { compareAll, summarizeArm, mulberry32 } from "./stats.ts";
import type { Trial, ArmSummary, FamilyResult } from "./types.ts";
import { DEFAULT_PRICING } from "./pricing.ts";

export const PLZEBO_VERSION = (() => {
  // package.json sits one level above both src/ (checkout) and dist/ (published).
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export interface ArmSpec {
  /** Shell command; receives the task via $PLZEBO_TASK. */
  cmd: string;
  /** Model rewrite rules applied at the gateway for this arm. */
  rewrite?: Record<string, string>;
  cacheMode?: "cold" | "passthrough";
  /**
   * Per-arm provider endpoints. Any OpenAI-compatible server works as the
   * openai upstream (Ollama, vLLM, OpenRouter, Together, ...), which is how
   * one experiment holds arms on different providers.
   */
  upstreams?: Partial<{ anthropic: string; openai: string }>;
  /**
   * Per-arm real-key sources, as ENVIRONMENT VARIABLE NAMES resolved at run
   * time. Specs are committed and hashed into receipts, so they carry key
   * names, never key values.
   */
  keysFrom?: Partial<{ anthropic: string; openai: string }>;
  /**
   * "placebo" (default): arm gets a placebo key, gateway swaps the real
   * provider key. "passthrough": arm authenticates with its own credential
   * (e.g. a logged-in Claude Code subscription); the gateway forwards it and
   * meters as usual. USD for passthrough arms is imputed at pricing-table
   * rates; the marginal cost to a subscription is $0 and tokens are the
   * ground truth.
   */
  auth?: "placebo" | "passthrough";
}

export interface RunSpec {
  name: string;
  fixture: FixtureSpec;
  task: string;
  arms: Record<string, ArmSpec>;
  baseline: string;
  oracle: OracleSpec;
  k: number;
  trialTimeoutMs: number;
  budgetUsd?: number;
  equivalenceMargin?: number;
  /** Seeds pair-order coin flips and the cost bootstrap; defaults to 12345. */
  seed?: number;
}

export interface TrialRow extends Trial {
  order: number;
  reason: OracleResult["reason"] | "arm_timeout" | "spawn_failed" | "zero_metered_calls" | "rate_limited";
  meteredCalls: number;
  armExitCode: number | null;
  /** Tails of the arm's combined stdout/stderr and the oracle command's
   * output: a failed trial must be diagnosable from the receipt alone. */
  armOutputTail: string;
  oracleOutputTail: string;
  /** Every path the agent changed (derived artifacts excluded) and which of
   * them violated the protected list; a protected_path_modified verdict must
   * name its evidence in the receipt. */
  changedPaths: string[];
  protectedViolations: string[];
}

/**
 * Provenance of a pilot-then-extend run. Extending after looking at pilot
 * results is an interim look; fixed-n intervals are still reported, so the
 * look is DISCLOSED here rather than hidden, and a receipt may be extended
 * only once (chained extensions multiply interim looks into p-hacking;
 * anytime-valid sequential bounds are future work).
 */
export interface ExtensionMeta {
  baseSpecHash: string;
  baseReceiptHash: string;
  pilotK: number;
  finalK: number;
  baseSpendUsd: number;
  disclosure: string;
}

export interface Receipt {
  plzeboVersion: string;
  spec: RunSpec;
  specHash: string;
  extension?: ExtensionMeta;
  pricingTableVersion: string;
  policy: {
    censoring: string;
    cacheMode: string;
    interleaving: string;
    auth: string;
  };
  estimand: string;
  startedAt: string;
  finishedAt: string;
  trials: TrialRow[];
  summaries: ArmSummary[];
  family: FamilyResult;
  totalSpendUsd: number;
}

export interface RunnerDeps {
  gatewayOptions: Omit<GatewayOptions, "budgetUsd" | "pricing"> & Pick<GatewayOptions, "pricing">;
  /** Where receipts land; defaults to .plzebo/runs under cwd. */
  receiptRoot?: string;
  /** Progress hook, called after every graded trial. */
  onTrial?: (done: number, total: number, spendUsd: number) => void;
  /**
   * Cooperative cancellation, checked between trials only: a trial in flight
   * always completes and is paid for, so cancellation never truncates a
   * trial into an ambiguous state.
   */
  signal?: AbortSignal;
}

export class RunCancelledError extends Error {
  readonly trialsCompleted: number;
  readonly spendUsd: number;

  constructor(trialsCompleted: number, spendUsd: number) {
    super(`run cancelled after ${trialsCompleted} trial(s), $${spendUsd.toFixed(4)} spent`);
    this.trialsCompleted = trialsCompleted;
    this.spendUsd = spendUsd;
  }
}

export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

interface ResumeState {
  priorTrials: TrialRow[];
  pilotK: number;
  baseSpendUsd: number;
  extension: ExtensionMeta;
}

export async function runExperiment(
  spec: RunSpec,
  deps: RunnerDeps,
  resume?: ResumeState,
): Promise<{ receipt: Receipt; path: string }> {
  assertNotNested();
  if (!spec.arms[spec.baseline]) throw new Error(`baseline arm missing from arms: ${spec.baseline}`);
  if (spec.k < 1) throw new Error("k must be >= 1");
  const startPair = resume?.pilotK ?? 0;

  // Pre-registration: hash the spec before any trial runs.
  const specHash = canonicalHash(spec);
  const startedAt = new Date().toISOString();
  const seed = spec.seed ?? 12345;
  const orderRng = mulberry32(seed ^ 0x5eed);

  const gateway = new Gateway({
    ...deps.gatewayOptions,
    pricing: deps.gatewayOptions.pricing ?? DEFAULT_PRICING,
    budgetUsd: spec.budgetUsd,
  });
  await gateway.start();

  const trials: TrialRow[] = resume ? [...resume.priorTrials] : [];
  const armNames = Object.keys(spec.arms);

  try {
    for (let pairId = 0; pairId < spec.k; pairId++) {
      // Seeded Fisher-Yates per pair: neither arm systematically runs first.
      const order = [...armNames];
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(orderRng() * (i + 1));
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
      // Resumed pairs already ran in the base receipt; the shuffle above
      // still consumed the rng, so an extended run's schedule is exactly
      // what a de-novo run at the final K would have produced.
      if (pairId < startPair) continue;

      for (let idx = 0; idx < order.length; idx++) {
        if (deps.signal?.aborted) {
          throw new RunCancelledError(trials.length, gateway.totalSpendUsd);
        }
        const armName = order[idx]!;
        const arm = spec.arms[armName]!;
        const trialCfg: TrialConfig = {
          arm: armName,
          rewrite: arm.rewrite,
          cacheMode: arm.cacheMode ?? "cold",
          auth: arm.auth ?? "placebo",
        };
        if (arm.upstreams) trialCfg.upstreams = arm.upstreams;
        if (arm.keysFrom) {
          const keys: Partial<{ anthropic: string; openai: string }> = {};
          for (const provider of ["anthropic", "openai"] as const) {
            const envName = arm.keysFrom[provider];
            if (!envName) continue;
            const value = process.env[envName];
            if (value === undefined) {
              throw new Error(`arm ${armName}: keysFrom.${provider} names env var ${envName}, which is not set`);
            }
            keys[provider] = value;
          }
          trialCfg.keys = keys;
        }
        const reg = gateway.registerTrial(trialCfg);
        const ws = await createWorkspace(spec.fixture);
        // Fixed-length nonce busts provider prompt caches across trials/arms.
        const nonce = randomBytes(6).toString("hex");
        const armEnv: Record<string, string> = {
          ANTHROPIC_BASE_URL: reg.baseUrl,
          OPENAI_BASE_URL: `${reg.baseUrl}/v1`,
          PLZEBO_TASK: `[trial:${nonce}] ${spec.task}`,
          PLZEBO_ARM: armName,
          PLZEBO_PAIR: String(pairId),
        };
        if ((arm.auth ?? "placebo") === "placebo") {
          // Passthrough arms must NOT get these: a client that prefers an
          // env API key over its own login would send the placebo key
          // upstream and 401.
          armEnv.ANTHROPIC_API_KEY = reg.placeboKey;
          armEnv.OPENAI_API_KEY = reg.placeboKey;
        }
        try {
          const proc = await runArmCommand({
            cmd: arm.cmd,
            cwd: ws.dir,
            timeoutMs: spec.trialTimeoutMs,
            env: armEnv,
          });
          const calls = gateway.callsFor(reg.token);
          const meteredCalls = calls.length;
          // Provider throttling observed at the meter: objective infra
          // evidence, usable for the pre-registered infra-failure class.
          const sawRateLimit = calls.some((c) => c.status === 429 || c.status === 529);
          const cost = gateway.endTrial(reg.token);

          let status: Trial["status"];
          let pass = false;
          let reason: TrialRow["reason"];
          let oracleOutputTail = "";
          let changedPaths: string[] = [];
          let protectedViolations: string[] = [];
          if (proc.spawnFailed) {
            status = "crashed";
            reason = "spawn_failed";
          } else if (proc.timedOut) {
            if (sawRateLimit) {
              // The classic throttled shape: the arm stalls in retry loops
              // until the trial clock runs out. Infra, not the loop.
              status = "crashed";
              reason = "rate_limited";
            } else {
              // Pre-registered: timeout is a graded failure, spend included.
              status = "timeout";
              reason = "arm_timeout";
            }
          } else if (meteredCalls === 0) {
            // Suspected meter bypass or a loop that never ran; either way the
            // trial cannot be compared honestly.
            status = "crashed";
            reason = "zero_metered_calls";
          } else {
            const graded = await gradePristine(spec.fixture, ws.dir, spec.oracle);
            if (!graded.pass && sawRateLimit) {
              // A loss with provider throttling in its call log is an infra
              // failure, not evidence about the loop: excluded from the
              // comparison, spend disclosed. A PASS despite throttling
              // stands - surviving infra adversity is still a success, and
              // its (inflated) cost is real usage.
              status = "crashed";
              reason = "rate_limited";
            } else {
              status = "completed";
              pass = graded.pass;
              reason = graded.reason;
            }
            oracleOutputTail = graded.outputTail;
            changedPaths = graded.changed.map((c) => c.path);
            protectedViolations = graded.protectedViolations;
          }

          trials.push({
            arm: armName,
            pairId,
            order: idx,
            status,
            pass,
            reason,
            cost,
            meteredCalls,
            armExitCode: proc.exitCode,
            armOutputTail: proc.outputTail,
            oracleOutputTail,
            changedPaths,
            protectedViolations,
            wallMs: proc.wallMs,
          });
          deps.onTrial?.(trials.length, spec.k * armNames.length, gateway.totalSpendUsd);
        } finally {
          await ws.cleanup();
        }
      }
    }
  } finally {
    await gateway.stop();
  }

  const passthroughArms = armNames.filter((n) => (spec.arms[n]!.auth ?? "placebo") === "passthrough");
  const byArm = new Map<string, Trial[]>();
  for (const name of armNames) byArm.set(name, trials.filter((t) => t.arm === name));
  const family = compareAll(byArm, spec.baseline, {
    seed,
    equivalenceMargin: spec.equivalenceMargin,
  });
  const summaries = armNames.map((name) => summarizeArm(name, byArm.get(name)!));

  const receipt: Receipt = {
    plzeboVersion: PLZEBO_VERSION,
    spec,
    specHash,
    pricingTableVersion: (deps.gatewayOptions.pricing ?? DEFAULT_PRICING).version,
    policy: {
      censoring:
        "pre-registered: timeout = graded failure with spend included; spawn failure, zero metered calls, " +
        "or a non-pass with provider throttling (429/529) observed at the meter = crashed, excluded from comparison, spend disclosed",
      cacheMode: "cold (gateway strips cache_control; per-trial nonce in task)",
      interleaving: "pairs run back-to-back, seeded coin-flip arm order per pair",
      auth:
        passthroughArms.length === 0
          ? "placebo-key metering on all arms"
          : `placebo-key metering; passthrough (own-credential) arms: ${passthroughArms.join(", ")} - ` +
            `USD imputed at pricing-table rates, marginal cost to a subscription is $0, tokens are the ground truth`,
    },
    estimand:
      `Measures the cost and success of the configured loop commands under their model mappings ` +
      `on fixture ${spec.fixture.repo}@${spec.fixture.ref} (n=${spec.k} pairs). ` +
      `Single-task result: it does not generalize to other tasks and is not a model-capability comparison; ` +
      `loop configurations were not tuned per-arm.` +
      (passthroughArms.length > 0
        ? ` USD on arm(s) ${passthroughArms.join(", ")} is imputed at pricing-table rates from metered tokens, not billed spend.`
        : ""),
    startedAt,
    finishedAt: new Date().toISOString(),
    trials,
    summaries,
    family,
    totalSpendUsd: gateway.totalSpendUsd + (resume?.baseSpendUsd ?? 0),
  };
  if (resume) receipt.extension = resume.extension;

  const root = deps.receiptRoot ?? join(process.cwd(), ".plzebo", "runs");
  const dir = join(root, `${spec.name}-${startedAt.replace(/[:.]/g, "-")}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "receipt.json");
  await writeFile(path, JSON.stringify(receipt, null, 2));
  return { receipt, path };
}

/**
 * Extend a completed run to a larger K, reusing its trials. The added pairs
 * run under the identical spec and seed, so the combined schedule is what a
 * de-novo run at the final K would have produced; the interim look this
 * implies is disclosed in the receipt's extension block. spec.budgetUsd (the
 * gateway kill switch) applies to the NEW spend only. Callers should verify
 * the base receipt before extending; this function refuses only structural
 * problems (k not larger, already-extended base).
 */
export async function extendExperiment(
  base: Receipt,
  toK: number,
  deps: RunnerDeps,
): Promise<{ receipt: Receipt; path: string }> {
  if (base.extension) {
    throw new Error(
      `this receipt is already an extension (K=${base.extension.pilotK} -> ${base.extension.finalK}); ` +
        `a receipt may be extended once - chained extensions multiply interim looks`,
    );
  }
  if (!Number.isInteger(toK) || toK <= base.spec.k) {
    throw new Error(`extension K must be an integer greater than the base run's k (${base.spec.k})`);
  }
  const spec: RunSpec = { ...base.spec, k: toK };
  return runExperiment(spec, deps, {
    priorTrials: base.trials,
    pilotK: base.spec.k,
    baseSpendUsd: base.totalSpendUsd,
    extension: {
      baseSpecHash: base.specHash,
      baseReceiptHash: canonicalHash(base),
      pilotK: base.spec.k,
      finalK: toK,
      baseSpendUsd: base.totalSpendUsd,
      disclosure:
        `extended once from K=${base.spec.k} to K=${toK} after an interim look at the pilot; ` +
        `fixed-n intervals are reported with the look disclosed (anytime-valid sequential bounds are future work)`,
    },
  });
}
