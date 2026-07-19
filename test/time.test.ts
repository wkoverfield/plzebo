/**
 * Time as a co-headline metric, zero tokens: time-per-success and its paired
 * bootstrap delta must come out of the same machinery as cost, degrade to
 * null (never fabricate) when trials predate time capture, and receipts
 * written before time existed must verify with a disclosed skip, not a false
 * mismatch.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { compareArm, compareAll, summarizeArm } from "../src/stats.ts";
import { verifyReceipt } from "../src/verify.ts";
import { canonicalHash, type Receipt, type RunSpec } from "../src/runner.ts";
import type { Trial } from "../src/types.ts";

function trial(arm: string, pairId: number, pass: boolean, usd: number, wallMs?: number): Trial {
  const node = {
    role: "m",
    model: "mock-large",
    inputTokens: 800,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status: 200,
    usageSource: "reported" as const,
    usd,
  };
  return { arm, pairId, status: "completed", pass, cost: { nodes: [node], totalUsd: usd, totalTokens: 1000 }, wallMs };
}

test("time-per-success mirrors cost-per-success and its delta gets a CI", () => {
  const fast: Trial[] = [];
  const slow: Trial[] = [];
  for (let p = 0; p < 8; p++) {
    fast.push(trial("fast", p, true, 1.0, 10_000 + p * 200));
    slow.push(trial("slow", p, true, 1.1, 30_000 + p * 300));
  }
  const s = summarizeArm("fast", fast);
  assert.ok(Math.abs(s.meanWallMs! - 10_700) < 1);
  assert.ok(Math.abs(s.timePerSuccessMs! - 10_700) < 1);

  const cmp = compareArm("fast", "slow", fast, slow, { seed: 7 });
  assert.ok(cmp.timePerSuccessDelta, "time delta exists when all trials carry wallMs");
  assert.ok(cmp.timePerSuccessDelta!.point < -19_000, "fast arm saves ~20s per success");
  assert.ok(cmp.timePerSuccessDelta!.hi < 0, "the CI excludes zero for a real gap");
  assert.ok(cmp.timeParityPct! < -0.6, "roughly 65% less time per success");
});

test("missing wallMs on any trial degrades time metrics to null, never a guess", () => {
  const a = [trial("a", 0, true, 1, 5000), trial("a", 1, true, 1, undefined)];
  const b = [trial("b", 0, true, 2, 6000), trial("b", 1, true, 2, 7000)];
  const s = summarizeArm("a", a);
  assert.equal(s.meanWallMs, null);
  assert.equal(s.timePerSuccessMs, null);
  const cmp = compareArm("a", "b", a, b, { seed: 7 });
  assert.equal(cmp.timePerSuccessDelta, null);
  assert.equal(cmp.timeParityPct, null);
});

test("receipts from before time capture verify with a skip, not a mismatch", () => {
  const spec: RunSpec = {
    name: "old",
    fixture: { repo: "r", ref: "m" },
    task: "t",
    arms: { a: { cmd: "c" }, b: { cmd: "c" } },
    baseline: "b",
    oracle: { cmd: ["true"] },
    k: 2,
    trialTimeoutMs: 1000,
  };
  const trials = [
    { ...trial("a", 0, true, 1, 1000), order: 0 },
    { ...trial("b", 0, true, 2, 1000), order: 1 },
    { ...trial("a", 1, true, 1, 1000), order: 0 },
    { ...trial("b", 1, false, 2, 1000), order: 1 },
  ] as Receipt["trials"];
  const byArm = new Map([["a", trials.filter((t) => t.arm === "a")], ["b", trials.filter((t) => t.arm === "b")]]);
  const family = compareAll(byArm, "b", { seed: 12345 });
  const summaries = ["a", "b"].map((n) => summarizeArm(n, byArm.get(n)!));
  const receipt: Receipt = {
    plzeboVersion: "0.0.0",
    spec,
    specHash: canonicalHash(spec),
    pricingTableVersion: "1999-01-01",
    policy: { censoring: "", cacheMode: "", interleaving: "", auth: "" },
    estimand: "",
    startedAt: "",
    finishedAt: "",
    trials,
    summaries,
    family,
    totalSpendUsd: trials.reduce((acc, t) => acc + t.cost.totalUsd, 0),
  };
  // Simulate an older receipt: strip the time fields this build now computes.
  for (const s of receipt.summaries) {
    delete (s as Partial<typeof s>).meanWallMs;
    delete (s as Partial<typeof s>).timePerSuccessMs;
  }
  for (const c of receipt.family.comparisons) {
    delete (c as Partial<typeof c>).timePerSuccessDelta;
    delete (c as Partial<typeof c>).timeParityPct;
  }
  const result = verifyReceipt(receipt);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.ok, true);
  assert.ok(result.skipped.some((s) => s.includes("absent from receipt")));
});
