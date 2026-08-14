/**
 * CLI: `plzebo run <spec>`.
 *
 * Consent discipline: every run prints the cost estimate BEFORE any trial
 * executes, and a real run refuses to start without a budget (spec.budgetUsd
 * or --budget), which the gateway enforces as a hard kill switch. --estimate
 * stops after the estimate with zero side effects and zero tokens.
 *
 * Provider credentials come from the real environment (ANTHROPIC_API_KEY /
 * OPENAI_API_KEY); arms never see them - the gateway holds them and arms get
 * placebo keys. PLZEBO_ANTHROPIC_UPSTREAM / PLZEBO_OPENAI_UPSTREAM override
 * the provider endpoints (used by tests to run against a mock provider).
 */

import { join } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { loadSpec, SpecError } from "./spec.ts";
import { summarizeMixFidelity } from "./mixfidelity.ts";
import { runExperiment, extendExperiment, type Receipt, type RunSpec } from "./runner.ts";
import { estimateRun, renderEstimate, renderReceipt, fmtUsd } from "./report.ts";
import { verifyReceipt, renderVerify } from "./verify.ts";

const USAGE = `usage: plzebo run <spec.yaml|spec.json> [options]
       plzebo extend <receipt.json> --to-k <K> [options]
       plzebo verify <receipt.json>
       plzebo fidelity <receipt.json|run-dir> [--worker <pattern>]

run options:
  --estimate           print the cost estimate and exit; runs nothing, spends nothing
  --budget <usd>       budget in USD (overrides spec.budgetUsd); the gateway
                       stops the run once metered spend reaches it
  --receipt-root <dir> where receipts are written (default .plzebo/runs)
  --json               print the receipt JSON to stdout instead of the table

extend reuses a completed run's trials and adds pairs up to K under the
identical spec and seed, writing a new receipt that discloses the interim
look. The base receipt must verify first, and may be extended only once.
The budget applies to the NEW spend. Accepts run's options.

verify recomputes a receipt's stats, verdicts, and cost totals from its raw
trial rows and reports any divergence; exit 1 on mismatch.

fidelity groups each trial's cost-tree nodes by requested model (role) ->
resolved model and flags completed trials with zero worker-role calls: a
model-mix trial whose loop never delegated measured a solo run, not a mix.
Default --worker pattern: claude-sonnet-*. Exit 1 on any undelegated
completed trial.
`;

interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

interface RunFlags {
  specPath: string;
  estimate: boolean;
  budget?: number;
  receiptRoot?: string;
  json: boolean;
  toK?: number;
}

function parseRunArgs(args: string[]): RunFlags | string {
  let specPath: string | undefined;
  const flags: Omit<RunFlags, "specPath"> = { estimate: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--estimate") flags.estimate = true;
    else if (a === "--json") flags.json = true;
    else if (a === "--budget") {
      const v = Number(args[++i]);
      if (!Number.isFinite(v) || v <= 0) return `--budget requires a positive number`;
      flags.budget = v;
    } else if (a === "--receipt-root") {
      const v = args[++i];
      if (!v) return `--receipt-root requires a directory`;
      flags.receiptRoot = v;
    } else if (a === "--to-k") {
      const v = Number(args[++i]);
      if (!Number.isInteger(v) || v < 2) return `--to-k requires an integer >= 2`;
      flags.toK = v;
    } else if (a.startsWith("-")) return `unknown option: ${a}`;
    else if (specPath === undefined) specPath = a;
    else return `unexpected argument: ${a}`;
  }
  if (!specPath) return `missing path argument`;
  return { specPath, ...flags };
}

/** Provider-key consent gate shared by run and extend. */
function missingKeys(spec: RunSpec, env: NodeJS.ProcessEnv): boolean {
  const needsRealKeys = Object.values(spec.arms).some((a) => (a.auth ?? "placebo") === "placebo");
  return needsRealKeys && !env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY;
}

export async function cliMain(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    io.out(USAGE);
    return command ? 0 : 2;
  }
  if (command === "verify") {
    const receiptPath = rest[0];
    if (!receiptPath || rest.length > 1) {
      io.err(`verify takes exactly one receipt path\n\n${USAGE}`);
      return 2;
    }
    let receipt: Receipt;
    try {
      receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Receipt;
    } catch (err) {
      io.err(`could not read receipt ${receiptPath}: ${String(err)}`);
      return 1;
    }
    const result = verifyReceipt(receipt);
    io.out(renderVerify(receiptPath, result));
    return result.ok ? 0 : 1;
  }
  if (command === "fidelity") {
    let target: string | undefined;
    let worker = "claude-sonnet-*";
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--worker") {
        const v = rest[++i];
        if (!v) {
          io.err(`--worker requires a pattern\n\n${USAGE}`);
          return 2;
        }
        worker = v;
      } else if (a.startsWith("-")) {
        io.err(`unknown option: ${a}\n\n${USAGE}`);
        return 2;
      } else if (target === undefined) target = a;
      else {
        io.err(`unexpected argument: ${a}\n\n${USAGE}`);
        return 2;
      }
    }
    if (!target) {
      io.err(`fidelity takes a receipt path or run directory\n\n${USAGE}`);
      return 2;
    }
    let receipt: Receipt;
    try {
      let path = target;
      if ((await stat(target)).isDirectory()) path = join(target, "receipt.json");
      receipt = JSON.parse(await readFile(path, "utf8")) as Receipt;
    } catch (err) {
      io.err(`could not read receipt ${target}: ${String(err)}`);
      return 1;
    }
    const rows = summarizeMixFidelity(receipt.trials, worker);
    let undelegated = 0;
    for (const row of rows) {
      const crashed = row.status === "crashed";
      const flag = row.delegated ? "delegated" : crashed ? "no worker calls (crashed, excluded)" : "NO WORKER CALLS";
      io.out(`${row.arm} pair ${row.pairId}: ${row.workerCalls} worker call(s), ${flag}`);
      for (const e of row.edges) {
        io.out(
          `  ${e.role} -> ${e.model}  calls=${e.calls}  in=${e.inputTokens}  out=${e.outputTokens}  usd=${e.usd.toFixed(4)}`,
        );
      }
      if (!row.delegated && !crashed) undelegated += 1;
    }
    if (undelegated > 0) {
      io.err(`${undelegated} completed trial(s) never delegated (no roles matching ${worker})`);
      return 1;
    }
    return 0;
  }
  if (command === "extend") {
    const flags = parseRunArgs(rest);
    if (typeof flags === "string") {
      io.err(`${flags}\n\n${USAGE}`);
      return 2;
    }
    if (flags.toK === undefined) {
      io.err(`extend requires --to-k <K>\n\n${USAGE}`);
      return 2;
    }
    let base: Receipt;
    try {
      base = JSON.parse(await readFile(flags.specPath, "utf8")) as Receipt;
    } catch (err) {
      io.err(`could not read receipt ${flags.specPath}: ${String(err)}`);
      return 1;
    }
    // A receipt that does not reproduce from its own rows is not a base to
    // build more spend on.
    const check = verifyReceipt(base);
    if (!check.ok) {
      io.err(renderVerify(flags.specPath, check));
      io.err(`refusing to extend a receipt that does not reproduce from its raw rows`);
      return 1;
    }
    const spec = { ...base.spec, k: flags.toK };
    if (flags.budget !== undefined) spec.budgetUsd = flags.budget;

    const addedPairs = flags.toK - base.spec.k;
    const armNames = Object.keys(spec.arms);
    io.out(`extend - ${spec.name}: K=${base.spec.k} -> ${flags.toK} (+${addedPairs} pair(s), +${addedPairs * armNames.length} trial(s))`);
    for (const s of base.summaries) {
      if (Number.isFinite(s.meanCostUsd)) {
        io.out(`  ${s.arm}: ~${fmtUsd(s.meanCostUsd)}/trial x ${addedPairs} = ~${fmtUsd(s.meanCostUsd * addedPairs)} (from the base receipt)`);
      }
    }
    io.out(`  budget for the ADDED spend: ${spec.budgetUsd !== undefined ? fmtUsd(spec.budgetUsd) : "NOT SET"}`);
    io.out(`  (estimate from the base receipt; no tokens were spent)`);
    if (flags.estimate) return 0;

    if (spec.budgetUsd === undefined) {
      io.err(`refusing to extend without a budget: set --budget (it caps the added spend at the gateway)`);
      return 2;
    }
    if (missingKeys(spec, io.env)) {
      io.err(`no provider keys found: set ANTHROPIC_API_KEY and/or OPENAI_API_KEY, or use auth: passthrough arms`);
      return 2;
    }
    io.out("");
    const baseForRun = { ...base, spec: { ...spec, k: base.spec.k } };
    let result;
    try {
      result = await extendExperiment(baseForRun, flags.toK, {
        gatewayOptions: {
          upstreams: {
            anthropic: io.env.PLZEBO_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com",
            openai: io.env.PLZEBO_OPENAI_UPSTREAM ?? "https://api.openai.com",
          },
          keys: { anthropic: io.env.ANTHROPIC_API_KEY, openai: io.env.OPENAI_API_KEY },
        },
        receiptRoot: flags.receiptRoot ?? join(io.cwd, ".plzebo", "runs"),
      });
    } catch (err) {
      io.err(`extend failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (flags.json) {
      io.out(JSON.stringify({ receiptPath: result.path, receipt: result.receipt }, null, 2));
    } else {
      io.out(renderReceipt(result.receipt));
      io.out("");
      io.out(`receipt: ${result.path}`);
    }
    return 0;
  }
  if (command !== "run") {
    io.err(`unknown command: ${command}\n\n${USAGE}`);
    return 2;
  }

  const flags = parseRunArgs(rest);
  if (typeof flags === "string") {
    io.err(`${flags}\n\n${USAGE}`);
    return 2;
  }
  if (flags.toK !== undefined) {
    io.err(`--to-k belongs to the extend command\n\n${USAGE}`);
    return 2;
  }

  let spec;
  try {
    spec = await loadSpec(flags.specPath);
  } catch (err) {
    if (err instanceof SpecError) {
      io.err(`spec error: ${err.message}`);
      return 2;
    }
    io.err(`could not read spec ${flags.specPath}: ${String(err)}`);
    return 1;
  }
  if (flags.budget !== undefined) spec.budgetUsd = flags.budget;

  const receiptRoot = flags.receiptRoot ?? join(io.cwd, ".plzebo", "runs");

  // Estimate-before-run is mandatory: it doubles as consent.
  const estimate = await estimateRun(spec, receiptRoot);
  io.out(renderEstimate(spec, estimate));
  if (flags.estimate) return 0;

  if (spec.budgetUsd === undefined) {
    io.err(
      `refusing to run without a budget: set budgetUsd in the spec or pass --budget. ` +
        `The budget is enforced at the gateway as a kill switch.`,
    );
    return 2;
  }
  if (
    estimate.estTotalUsd !== null &&
    estimate.complete &&
    estimate.estTotalUsd > spec.budgetUsd
  ) {
    io.err(
      `estimated cost (~$${estimate.estTotalUsd.toFixed(2)}) exceeds the budget ($${spec.budgetUsd}); ` +
        `raise the budget or lower K. The gateway would cut the run off mid-flight, wasting the spend.`,
    );
    return 2;
  }

  const anthropicKey = io.env.ANTHROPIC_API_KEY;
  const openaiKey = io.env.OPENAI_API_KEY;
  if (missingKeys(spec, io.env)) {
    io.err(
      `no provider keys found: set ANTHROPIC_API_KEY and/or OPENAI_API_KEY, ` +
        `or use auth: passthrough arms (own-credential, e.g. a logged-in Claude Code subscription)`,
    );
    return 2;
  }

  io.out("");
  let result;
  try {
    result = await runExperiment(spec, {
      gatewayOptions: {
        upstreams: {
          anthropic: io.env.PLZEBO_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com",
          openai: io.env.PLZEBO_OPENAI_UPSTREAM ?? "https://api.openai.com",
        },
        keys: { anthropic: anthropicKey, openai: openaiKey },
      },
      receiptRoot,
    });
  } catch (err) {
    io.err(`run failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (flags.json) {
    io.out(JSON.stringify({ receiptPath: result.path, receipt: result.receipt }, null, 2));
  } else {
    io.out(renderReceipt(result.receipt));
    io.out("");
    io.out(`receipt: ${result.path}`);
  }
  return 0;
}

const invokedDirectly =
  process.argv[1]?.endsWith("/cli.ts") ||
  process.argv[1]?.endsWith("/plzebo") ||
  process.argv[1]?.endsWith("/plzebo.js");
if (invokedDirectly) {
  cliMain(process.argv.slice(2), {
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    env: process.env,
    cwd: process.cwd(),
  }).then(
    (code) => process.exit(code),
    (err) => {
      console.error(String(err));
      process.exit(1);
    },
  );
}
