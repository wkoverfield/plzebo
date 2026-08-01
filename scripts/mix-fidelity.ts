/**
 * Prints per-trial mix-fidelity for a receipt: cost-tree nodes grouped by
 * requested model (role) -> resolved model, plus a delegation flag per trial.
 * Exits 1 when any trial has zero worker-role calls, so a model-mix run whose
 * loop never delegated fails loudly instead of reading as a valid mix.
 *
 * Usage: tsx scripts/mix-fidelity.ts <receipt.json | run-dir> [workerPattern]
 * Default workerPattern: claude-sonnet-*
 */

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Trial } from "../src/types.ts";
import { summarizeMixFidelity } from "../src/mixfidelity.ts";

async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: tsx scripts/mix-fidelity.ts <receipt.json | run-dir> [workerPattern]");
    process.exit(2);
  }
  const workerPattern = process.argv[3] ?? "claude-sonnet-*";

  let path = target;
  if ((await stat(target)).isDirectory()) path = join(target, "receipt.json");
  const receipt = JSON.parse(await readFile(path, "utf8")) as { trials: Trial[] };

  const rows = summarizeMixFidelity(receipt.trials, workerPattern);
  let undelegated = 0;
  for (const row of rows) {
    const flag = row.delegated ? "delegated" : "NO WORKER CALLS";
    console.log(`${row.arm} pair ${row.pairId}: ${row.workerCalls} worker call(s), ${flag}`);
    for (const e of row.edges) {
      console.log(
        `  ${e.role} -> ${e.model}  calls=${e.calls}  in=${e.inputTokens}  out=${e.outputTokens}  usd=${e.usd.toFixed(4)}`,
      );
    }
    if (!row.delegated) undelegated += 1;
  }
  if (undelegated > 0) {
    console.error(`${undelegated} trial(s) never delegated (no roles matching ${workerPattern})`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(2);
});
