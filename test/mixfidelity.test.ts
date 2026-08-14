import { test } from "node:test";
import assert from "node:assert/strict";
import type { CostNode, Trial } from "../src/types.ts";
import { summarizeMixFidelity } from "../src/mixfidelity.ts";

function node(role: string, model: string, usd = 0.1): CostNode {
  return {
    role,
    model,
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status: 200,
    usageSource: "reported",
    usd,
  };
}

function trial(arm: string, pairId: number, nodes: CostNode[]): Trial {
  return {
    arm,
    pairId,
    pass: true,
    cost: {
      nodes,
      totalUsd: nodes.reduce((a, n) => a + n.usd, 0),
      totalTokens: nodes.reduce((a, n) => a + n.inputTokens + n.outputTokens, 0),
    },
  };
}

test("counts nodes per requested->resolved edge and flags delegation", () => {
  const trials = [
    trial("mixed", 0, [
      node("claude-opus-4-7", "claude-opus-4-7", 1.0),
      node("claude-opus-4-7", "claude-opus-4-7", 0.8),
      node("claude-sonnet-5", "claude-sonnet-5", 0.2),
      node("claude-sonnet-5", "claude-sonnet-5", 0.15),
      node("claude-haiku-4-5", "claude-opus-4-7", 0.05),
    ]),
  ];
  const [row] = summarizeMixFidelity(trials, "claude-sonnet-*");
  assert.equal(row!.delegated, true);
  assert.equal(row!.workerCalls, 2);
  assert.equal(row!.edges.length, 3);
  const opus = row!.edges.find((e) => e.role === "claude-opus-4-7")!;
  assert.equal(opus.calls, 2);
  assert.equal(opus.inputTokens, 2000);
  // Edges sort by spend, most expensive first.
  assert.equal(row!.edges[0]!.role, "claude-opus-4-7");
});

test("a trial with no worker-role calls is flagged undelegated", () => {
  const trials = [
    trial("mixed", 0, [node("claude-opus-4-7", "claude-opus-4-7")]),
    trial("mixed", 1, [node("claude-opus-4-7", "claude-opus-4-7"), node("claude-sonnet-5", "claude-sonnet-5")]),
  ];
  const rows = summarizeMixFidelity(trials, "claude-sonnet-*");
  assert.equal(rows[0]!.delegated, false);
  assert.equal(rows[1]!.delegated, true);
});

test("worker pattern matches on the REQUESTED model even when rewrite resolved it elsewhere", () => {
  // In an all-opus arm the same loop still requests sonnet for workers; the
  // rewrite resolves those calls to opus. Fidelity must count them as worker
  // calls: delegation happened, and the mix is visible in the role field.
  const trials = [
    trial("all_opus", 0, [
      node("claude-opus-4-7", "claude-opus-4-7"),
      node("claude-sonnet-5", "claude-opus-4-7"),
    ]),
  ];
  const [row] = summarizeMixFidelity(trials, "claude-sonnet-*");
  assert.equal(row!.delegated, true);
  assert.equal(row!.workerCalls, 1);
  assert.equal(row!.edges.find((e) => e.role === "claude-sonnet-5")!.model, "claude-opus-4-7");
});

test("cli fidelity: reads a run dir, tolerates crashed trials, fails on undelegated completed ones", async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { cliMain } = await import("../src/cli.ts");

  const dir = await mkdtemp(join(tmpdir(), "plzebo-fidelity-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runDir = join(dir, "run-1");
  await mkdir(runDir);

  const makeIo = () => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {}, cwd: dir },
    };
  };

  // A crashed zero-call trial must not fail fidelity; it was never a mix measurement.
  await writeFile(
    join(runDir, "receipt.json"),
    JSON.stringify({
      trials: [
        trial("mixed", 0, [node("claude-opus-4-7", "claude-opus-4-7"), node("claude-sonnet-5", "claude-sonnet-5")]),
        { ...trial("mixed", 1, []), status: "crashed" },
      ],
    }),
  );
  const ok = makeIo();
  assert.equal(await cliMain(["fidelity", runDir], ok.io), 0, ok.err.join("\n"));
  assert.match(ok.out.join("\n"), /crashed, excluded/);

  // A COMPLETED trial with no worker calls is the failure the command exists to catch.
  await writeFile(
    join(runDir, "receipt.json"),
    JSON.stringify({ trials: [trial("mixed", 0, [node("claude-opus-4-7", "claude-opus-4-7")])] }),
  );
  const bad = makeIo();
  assert.equal(await cliMain(["fidelity", runDir], bad.io), 1);
  assert.match(bad.err.join("\n"), /never delegated/);
});

test("exact (non-wildcard) worker pattern requires equality", () => {
  const trials = [trial("mixed", 0, [node("claude-sonnet-5-20260101", "claude-sonnet-5-20260101")])];
  assert.equal(summarizeMixFidelity(trials, "claude-sonnet-5")[0]!.delegated, false);
  assert.equal(summarizeMixFidelity(trials, "claude-sonnet-*")[0]!.delegated, true);
});
