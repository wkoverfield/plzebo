/**
 * The measure job manager behind the MCP tools (amendment: MCP = job API).
 *
 * Consent protocol: measure_start NEVER spends. It validates, estimates from
 * local receipts only, and returns a one-time confirm token; a second call
 * presenting {job_id, confirm_token} is what launches trials. The token is
 * single-use and expires, so a stale or replayed confirmation cannot start a
 * paid run. budget_usd is mandatory and lands in the spec, where the gateway
 * enforces it as a kill switch.
 *
 * Durability: every state transition is persisted to .plzebo/jobs/<id>.json,
 * and receipts live under the receipt root as usual, so a future session can
 * read verdicts without this process. A job found on disk in state "running"
 * whose owning pid is gone is reported stale, never silently trusted.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  runExperiment,
  extendExperiment,
  RunCancelledError,
  type RunSpec,
  type Receipt,
  type RunnerDeps,
} from "./runner.ts";
import { verifyReceipt } from "./verify.ts";
import { validateSpec, SpecError } from "./spec.ts";
import { estimateRun, renderEstimate, renderReceipt, type RunEstimate } from "./report.ts";
import { ARM_TEMPLATES, buildOracle, type ArmTemplate } from "./templates.ts";

export type JobState = "awaiting_confirm" | "running" | "cancelling" | "done" | "failed" | "cancelled";

export interface JobRecord {
  id: string;
  state: JobState;
  pid: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  spec: RunSpec;
  trialsDone: number;
  trialsTotal: number;
  spendUsd: number;
  receiptPath?: string;
  error?: string;
}

interface LiveJob {
  record: JobRecord;
  confirmToken: string | null;
  confirmExpiresAt: number;
  abort: AbortController | null;
  receipt: Receipt | null;
  settled: Promise<void> | null;
  /** For extend jobs: the (budget-patched) base receipt to build on. */
  extendBase: Receipt | null;
}

export interface JobsDeps {
  receiptRoot: string;
  jobRoot: string;
  gatewayOptions: RunnerDeps["gatewayOptions"];
  /** Extra arm templates (tests inject a zero-token stub here). */
  armTemplates?: Record<string, ArmTemplate>;
  confirmTtlMs?: number;
}

export class JobError extends Error {}

const CONFIRM_TTL_MS = 10 * 60 * 1000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface StartResult {
  job_id: string;
  status: JobState;
  estimate: RunEstimate;
  estimate_text: string;
  confirm_token: string;
  confirm_expires_at: string;
  note: string;
}

export interface ConfirmResult {
  job_id: string;
  status: JobState;
  trials_total: number;
}

export interface StatusResult {
  job_id: string;
  status: JobState;
  trials_done: number;
  trials_total: number;
  spend_usd: number;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  error?: string;
  stale?: boolean;
}

export class MeasureJobs {
  private jobs = new Map<string, LiveJob>();
  private templates: Record<string, ArmTemplate>;
  private deps: JobsDeps;

  // No TS parameter properties anywhere: the published CLI runs through
  // Node's strip-only mode, which rejects non-erasable syntax.
  constructor(deps: JobsDeps) {
    this.deps = deps;
    this.templates = { ...ARM_TEMPLATES, ...deps.armTemplates };
  }

  /** Build a RunSpec from template-only MCP arguments. Throws JobError. */
  private specFromArgs(args: Record<string, unknown>): RunSpec {
    const budget = args.budget_usd;
    if (typeof budget !== "number" || !(budget > 0)) {
      throw new JobError(`budget_usd is mandatory and must be a positive number; it is enforced at the gateway as a kill switch`);
    }
    if (!isRecord(args.arms)) throw new JobError(`arms must be a mapping of arm name -> {template, params}`);
    const arms: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(args.arms)) {
      if (!isRecord(raw) || typeof raw.template !== "string") {
        throw new JobError(`arms.${name} must be {template: string, params?: object}; raw shell arms are CLI-only`);
      }
      const template = this.templates[raw.template];
      if (!template) {
        throw new JobError(`arms.${name}: unknown template "${raw.template}"; available: ${Object.keys(this.templates).join(", ")}`);
      }
      const params = raw.params;
      if (params !== undefined && !isRecord(params)) throw new JobError(`arms.${name}.params must be an object`);
      try {
        arms[name] = template.build(params ?? {});
      } catch (err) {
        throw new JobError(`arms.${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!isRecord(args.oracle) || typeof args.oracle.template !== "string") {
      throw new JobError(`oracle must be {template: string, protected_paths?, timeout_ms?}`);
    }
    const protectedPaths = args.oracle.protected_paths;
    if (protectedPaths !== undefined && (!Array.isArray(protectedPaths) || !protectedPaths.every((p) => typeof p === "string"))) {
      throw new JobError(`oracle.protected_paths must be an array of strings`);
    }
    let oracle;
    try {
      oracle = buildOracle(args.oracle.template, {
        protectedPaths: protectedPaths as string[] | undefined,
        timeoutMs: typeof args.oracle.timeout_ms === "number" ? args.oracle.timeout_ms : undefined,
      });
    } catch (err) {
      throw new JobError(err instanceof Error ? err.message : String(err));
    }

    const raw: Record<string, unknown> = {
      name: args.name,
      fixture: args.fixture,
      task: args.task,
      arms,
      baseline: args.baseline,
      oracle: { cmd: oracle.cmd, protectedPaths: oracle.protectedPaths, timeoutMs: oracle.timeoutMs },
      k: args.k,
      trialTimeoutMs: args.trial_timeout_ms,
      budgetUsd: budget,
    };
    if (typeof args.equivalence_margin === "number") raw.equivalenceMargin = args.equivalence_margin;
    if (typeof args.seed === "number") raw.seed = args.seed;
    try {
      return validateSpec(raw);
    } catch (err) {
      if (err instanceof SpecError) throw new JobError(err.message);
      throw err;
    }
  }

  /** Phase 1: validate + estimate. Fast, zero tokens, zero side effects beyond the job file. */
  async start(args: Record<string, unknown>): Promise<StartResult> {
    const spec = this.specFromArgs(args);
    const estimate = await estimateRun(spec, this.deps.receiptRoot);
    const id = randomBytes(6).toString("hex");
    const token = randomBytes(16).toString("hex");
    const ttl = this.deps.confirmTtlMs ?? CONFIRM_TTL_MS;
    const record: JobRecord = {
      id,
      state: "awaiting_confirm",
      pid: process.pid,
      createdAt: new Date().toISOString(),
      spec,
      trialsDone: 0,
      trialsTotal: spec.k * Object.keys(spec.arms).length,
      spendUsd: 0,
    };
    const job: LiveJob = {
      record,
      confirmToken: token,
      confirmExpiresAt: Date.now() + ttl,
      abort: null,
      receipt: null,
      settled: null,
      extendBase: null,
    };
    this.jobs.set(id, job);
    await this.persist(job);
    return {
      job_id: id,
      status: record.state,
      estimate,
      estimate_text: renderEstimate(spec, estimate),
      confirm_token: token,
      confirm_expires_at: new Date(job.confirmExpiresAt).toISOString(),
      note:
        `No tokens have been spent. Calling measure_start again with {job_id, confirm_token} ` +
        `will run ${record.trialsTotal} trial(s) spending real tokens up to the $${spec.budgetUsd} budget.`,
    };
  }

  /**
   * Phase 1 of an extension: load and VERIFY the base receipt, estimate the
   * added pairs from its own trial rows, and hand back a confirm token.
   * Nothing runs until the token comes back.
   */
  async startExtend(args: Record<string, unknown>): Promise<StartResult> {
    const receiptPath = args.receipt_path;
    if (typeof receiptPath !== "string") throw new JobError(`receipt_path is required`);
    const toK = args.to_k;
    if (typeof toK !== "number" || !Number.isInteger(toK)) throw new JobError(`to_k must be an integer`);
    let base: Receipt;
    try {
      base = JSON.parse(await readFile(receiptPath, "utf8")) as Receipt;
    } catch (err) {
      throw new JobError(`could not read receipt ${receiptPath}: ${String(err)}`);
    }
    if (base.extension) {
      throw new JobError(`that receipt is already an extension; a receipt may be extended only once`);
    }
    if (toK <= base.spec.k) throw new JobError(`to_k must be greater than the base run's k (${base.spec.k})`);
    const check = verifyReceipt(base);
    if (!check.ok) {
      throw new JobError(
        `refusing to extend a receipt that does not reproduce from its raw rows: ` +
          check.findings.map((f) => `${f.field}: ${f.message}`).join("; "),
      );
    }
    const budget = typeof args.budget_usd === "number" && args.budget_usd > 0 ? args.budget_usd : base.spec.budgetUsd;
    if (budget === undefined) {
      throw new JobError(`budget_usd is mandatory (it caps the ADDED spend at the gateway)`);
    }
    const patchedBase: Receipt = { ...base, spec: { ...base.spec, budgetUsd: budget } };
    const spec: RunSpec = { ...patchedBase.spec, k: toK };

    const addedPairs = toK - base.spec.k;
    const armNames = Object.keys(spec.arms);
    const estimate = await estimateRun(spec, this.deps.receiptRoot);
    const lines = [
      `extend - ${spec.name}: K=${base.spec.k} -> ${toK} (+${addedPairs} pair(s), +${addedPairs * armNames.length} trial(s))`,
    ];
    for (const s of base.summaries) {
      if (Number.isFinite(s.meanCostUsd)) {
        lines.push(`  ${s.arm}: ~$${s.meanCostUsd.toFixed(2)}/trial x ${addedPairs} = ~$${(s.meanCostUsd * addedPairs).toFixed(2)} (from the base receipt)`);
      }
    }
    lines.push(`  budget for the ADDED spend: $${budget}`);
    lines.push(`  (estimate from the base receipt; no tokens were spent)`);

    const id = randomBytes(6).toString("hex");
    const token = randomBytes(16).toString("hex");
    const ttl = this.deps.confirmTtlMs ?? CONFIRM_TTL_MS;
    const record: JobRecord = {
      id,
      state: "awaiting_confirm",
      pid: process.pid,
      createdAt: new Date().toISOString(),
      spec,
      trialsDone: base.trials.length,
      trialsTotal: toK * armNames.length,
      spendUsd: base.totalSpendUsd,
    };
    const job: LiveJob = {
      record,
      confirmToken: token,
      confirmExpiresAt: Date.now() + ttl,
      abort: null,
      receipt: null,
      settled: null,
      extendBase: patchedBase,
    };
    this.jobs.set(id, job);
    await this.persist(job);
    return {
      job_id: id,
      status: record.state,
      estimate,
      estimate_text: lines.join("\n"),
      confirm_token: token,
      confirm_expires_at: new Date(job.confirmExpiresAt).toISOString(),
      note:
        `No tokens have been spent. Confirming with {job_id, confirm_token} runs the ` +
        `${addedPairs * armNames.length} added trial(s), spending up to the $${budget} budget.`,
    };
  }

  /** Phase 2: confirm token -> launch trials in the background. */
  confirm(jobId: string, token: string): ConfirmResult {
    const job = this.jobs.get(jobId);
    if (!job) throw new JobError(`unknown job "${jobId}" (confirm must go to the same server process that estimated)`);
    const rec = job.record;
    if (rec.state !== "awaiting_confirm") throw new JobError(`job ${jobId} is ${rec.state}, not awaiting confirmation`);
    if (!job.confirmToken || token !== job.confirmToken) throw new JobError(`invalid confirm token for job ${jobId}`);
    if (Date.now() > job.confirmExpiresAt) {
      job.confirmToken = null;
      throw new JobError(`confirm token for job ${jobId} expired; call measure_start again for a fresh estimate`);
    }
    job.confirmToken = null; // single-use
    rec.state = "running";
    rec.startedAt = new Date().toISOString();
    job.abort = new AbortController();

    const runnerDeps: RunnerDeps = {
      gatewayOptions: this.deps.gatewayOptions,
      receiptRoot: this.deps.receiptRoot,
      signal: job.abort.signal,
      onTrial: (done, total, spendUsd) => {
        rec.trialsDone = done;
        rec.trialsTotal = total;
        rec.spendUsd = job.extendBase ? job.extendBase.totalSpendUsd + spendUsd : spendUsd;
        void this.persist(job);
      },
    };
    job.settled = (job.extendBase
      ? extendExperiment(job.extendBase, rec.spec.k, runnerDeps)
      : runExperiment(rec.spec, runnerDeps)
    ).then(
      async ({ receipt, path }) => {
        job.receipt = receipt;
        rec.receiptPath = path;
        rec.spendUsd = receipt.totalSpendUsd;
        rec.state = "done";
        rec.finishedAt = new Date().toISOString();
        await this.persist(job);
      },
      async (err) => {
        if (err instanceof RunCancelledError) {
          rec.state = "cancelled";
          rec.trialsDone = err.trialsCompleted;
          rec.spendUsd = err.spendUsd;
        } else {
          rec.state = "failed";
          rec.error = err instanceof Error ? err.message : String(err);
        }
        rec.finishedAt = new Date().toISOString();
        await this.persist(job);
      },
    );
    return { job_id: jobId, status: rec.state, trials_total: rec.trialsTotal };
  }

  async status(jobId: string, opts: { cancel?: boolean } = {}): Promise<StatusResult> {
    const job = this.jobs.get(jobId);
    if (job) {
      const rec = job.record;
      if (opts.cancel) {
        if (rec.state === "awaiting_confirm") {
          rec.state = "cancelled";
          rec.finishedAt = new Date().toISOString();
          job.confirmToken = null;
          await this.persist(job);
        } else if (rec.state === "running") {
          rec.state = "cancelling";
          job.abort?.abort();
          // The runner notices between trials; the settled handler records the
          // terminal state. A trial in flight completes and is paid for.
        }
      }
      return this.snapshot(rec);
    }
    const disk = await this.loadFromDisk(jobId);
    if (!disk) throw new JobError(`unknown job "${jobId}"`);
    if (opts.cancel) throw new JobError(`job ${jobId} belongs to another process (pid ${disk.pid}); cannot cancel from here`);
    const stale = (disk.state === "running" || disk.state === "cancelling" || disk.state === "awaiting_confirm") && !pidAlive(disk.pid);
    const snap = this.snapshot(disk);
    if (stale) {
      snap.stale = true;
      snap.error = `owning process (pid ${disk.pid}) is gone; state "${disk.state}" is stale and the run is dead`;
    }
    return snap;
  }

  async result(jobId: string): Promise<Record<string, unknown>> {
    const job = this.jobs.get(jobId);
    const rec = job?.record ?? (await this.loadFromDisk(jobId));
    if (!rec) throw new JobError(`unknown job "${jobId}"`);
    if (rec.state !== "done") {
      throw new JobError(`job ${jobId} is ${rec.state}; results exist only for state "done" (use measure_status to poll)`);
    }
    let receipt = job?.receipt ?? null;
    if (!receipt && rec.receiptPath) {
      receipt = JSON.parse(await readFile(rec.receiptPath, "utf8")) as Receipt;
    }
    if (!receipt) throw new JobError(`job ${jobId} has no readable receipt`);
    return {
      job_id: jobId,
      receipt_path: rec.receiptPath,
      total_spend_usd: receipt.totalSpendUsd,
      summaries: receipt.summaries,
      comparisons: receipt.family.comparisons,
      estimand: receipt.estimand,
      report_text: renderReceipt(receipt),
    };
  }

  /** Wait for a running job to settle (tests; not exposed as a tool). */
  async settle(jobId: string): Promise<void> {
    await this.jobs.get(jobId)?.settled;
  }

  private snapshot(rec: JobRecord): StatusResult {
    const out: StatusResult = {
      job_id: rec.id,
      status: rec.state,
      trials_done: rec.trialsDone,
      trials_total: rec.trialsTotal,
      spend_usd: rec.spendUsd,
      created_at: rec.createdAt,
    };
    if (rec.startedAt) out.started_at = rec.startedAt;
    if (rec.finishedAt) out.finished_at = rec.finishedAt;
    if (rec.error) out.error = rec.error;
    return out;
  }

  private async persist(job: LiveJob): Promise<void> {
    await mkdir(this.deps.jobRoot, { recursive: true });
    await writeFile(join(this.deps.jobRoot, `${job.record.id}.json`), JSON.stringify(job.record, null, 2));
  }

  private async loadFromDisk(jobId: string): Promise<JobRecord | null> {
    if (!/^[0-9a-f]+$/.test(jobId)) return null;
    try {
      return JSON.parse(await readFile(join(this.deps.jobRoot, `${jobId}.json`), "utf8")) as JobRecord;
    } catch {
      return null;
    }
  }
}
