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
import { readFile } from "node:fs/promises";
import { loadSpec, SpecError } from "./spec.ts";
import { runExperiment, type Receipt } from "./runner.ts";
import { estimateRun, renderEstimate, renderReceipt } from "./report.ts";
import { verifyReceipt, renderVerify } from "./verify.ts";

const USAGE = `usage: plzebo run <spec.yaml|spec.json> [options]
       plzebo verify <receipt.json>

run options:
  --estimate           print the cost estimate and exit; runs nothing, spends nothing
  --budget <usd>       budget in USD (overrides spec.budgetUsd); the gateway
                       stops the run once metered spend reaches it
  --receipt-root <dir> where receipts are written (default .plzebo/runs)
  --json               print the receipt JSON to stdout instead of the table

verify recomputes a receipt's stats, verdicts, and cost totals from its raw
trial rows and reports any divergence; exit 1 on mismatch.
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
    } else if (a.startsWith("-")) return `unknown option: ${a}`;
    else if (specPath === undefined) specPath = a;
    else return `unexpected argument: ${a}`;
  }
  if (!specPath) return `missing spec path`;
  return { specPath, ...flags };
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
  if (command !== "run") {
    io.err(`unknown command: ${command}\n\n${USAGE}`);
    return 2;
  }

  const flags = parseRunArgs(rest);
  if (typeof flags === "string") {
    io.err(`${flags}\n\n${USAGE}`);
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
  const needsRealKeys = Object.values(spec.arms).some((a) => (a.auth ?? "placebo") === "placebo");
  if (needsRealKeys && !anthropicKey && !openaiKey) {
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
  process.argv[1]?.endsWith("/cli.ts") || process.argv[1]?.endsWith("/plzebo");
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
