/**
 * Validates the stats/cost engine against injected ground truth, with zero
 * model calls. Several cases are named after review findings: they encode the
 * exact scenarios where an earlier version of this engine issued a wrong or
 * overclaimed verdict, and must never pass again.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Trial, CostTree } from "../src/types.ts";
import {
  summarizeArm,
  compareArm,
  compareAll,
  mcnemarExactP,
  MIN_SUCCESSES_FOR_COST_RULING,
} from "../src/stats.ts";

function tree(usd: number): CostTree {
  return { nodes: [], totalUsd: usd, totalTokens: 0 };
}

function makeArm(
  arm: string,
  passes: boolean[],
  costPerRun: number,
  status?: Trial["status"],
): Trial[] {
  return passes.map((pass, i) => ({
    arm,
    pairId: i,
    pass,
    cost: tree(costPerRun),
    ...(status ? { status } : {}),
  }));
}

test("mcnemar exact p matches hand-computed binomial tails", () => {
  // b=8, c=1: m=9 discordant, two-sided exact p = 2*P(X>=8 | Bin(9,1/2))
  // = 2*(C(9,8)+C(9,9))/2^9 = 2*10/512 = 0.0390625
  assert.ok(Math.abs(mcnemarExactP(8, 1) - 0.0390625) < 1e-9);
  assert.equal(mcnemarExactP(3, 3), 1); // symmetric evidence
  assert.equal(mcnemarExactP(0, 0), 1); // no discordant pairs, no information
  assert.ok(mcnemarExactP(2, 0) > 0.05); // b+c=2 can never reach significance
});

test("cost-per-success divides total spend by successes, not by runs", () => {
  const s = summarizeArm("a", makeArm("a", [true, true, true, false], 1.0));
  assert.equal(s.successes, 3);
  assert.ok(Math.abs(s.costPerSuccess! - 4 / 3) < 1e-9);
});

test("cost-per-success is null when an arm never succeeds", () => {
  const s = summarizeArm("a", makeArm("a", [false, false], 2.0));
  assert.equal(s.costPerSuccess, null);
});

test("recovers a strong success lift via the exact gate", () => {
  const armA = makeArm("a", Array(20).fill(true), 1.0);
  const armB = makeArm("b", Array(20).fill(false), 1.0);
  const c = compareArm("a", "b", armA, armB, { seed: 1 });
  assert.ok(Math.abs(c.successLift.point - 1.0) < 1e-9);
  assert.ok(c.mcnemarP < 0.001, "20 discordant pairs all one way is decisive");
  assert.equal(c.verdict, "better_success");
});

test("names no difference when the arms are identical", () => {
  const pattern = [true, false, true, true, false, true, false, false, true, false];
  const c = compareArm("a", "b", makeArm("a", pattern, 1.0), makeArm("b", pattern, 1.0), {
    seed: 2,
  });
  assert.equal(c.mcnemarP, 1);
  assert.ok(Math.abs(c.successLift.point) < 1e-9);
  assert.equal(c.verdict, "inconclusive_need_more"); // equal success AND equal cost
});

test("REVIEW stats-C1: a failed significance test is never sold as parity", () => {
  // Arm is 20 points worse on success (21/30 vs 27/30) but 10x cheaper.
  // The old engine called this "cheaper_at_parity". The lift CI crosses zero
  // but is nowhere near inside a +/-10pt equivalence margin, so the only
  // honest cost verdict is one that says success is unresolved.
  const armPasses = Array(30).fill(false).map((_, i) => i < 21);
  const basePasses = Array(30).fill(false).map((_, i) => i < 27);
  // Shuffle deterministically so discordance isn't perfectly aligned.
  const armA = makeArm("a", armPasses, 0.1);
  const armB = makeArm("b", basePasses, 1.0);
  const c = compareArm("a", "b", armA, armB, { seed: 3 });
  assert.notEqual(c.verdict, "cheaper_at_parity");
  assert.ok(
    c.verdict === "cheaper_but_success_unresolved" || c.verdict === "worse_success",
    `got ${c.verdict}`,
  );
  assert.ok(c.doNotClaim.includes("success parity between the arms"));
});

test("parity is earned: equivalent success + real cost gap = cheaper_at_parity", () => {
  // 29/30 vs 29/30 with a large K keeps the lift CI inside +/-0.10.
  const passes = Array(30).fill(true).map((_, i) => i !== 7);
  const c = compareArm("a", "b", makeArm("a", passes, 0.5), makeArm("b", passes, 1.0), {
    seed: 4,
  });
  assert.ok(c.successLift.lo >= -0.1 && c.successLift.hi <= 0.1, "within margin");
  assert.equal(c.verdict, "cheaper_at_parity");
  assert.ok(Math.abs(c.costParityPct! - -0.5) < 1e-9);
});

test("REVIEW stats-C2: no cost ruling when an arm has too few successes", () => {
  // Arm succeeds twice out of 30 at pennies; baseline always succeeds.
  // The truncated bootstrap used to hand the flaky arm a tight, flattering
  // cost CI. Now: below the success floor there is no cost verdict at all.
  const armPasses = Array(30).fill(false).map((_, i) => i < 2);
  const c = compareArm(
    "a",
    "b",
    makeArm("a", armPasses, 0.01),
    makeArm("b", Array(30).fill(true), 1.0),
    { seed: 5 },
  );
  assert.ok(c.verdict === "worse_success" || c.verdict === "inconclusive_need_more");
  assert.notEqual(c.verdict, "cheaper_at_parity");
  assert.notEqual(c.verdict, "cheaper_but_success_unresolved");
  assert.ok(
    c.doNotClaim.some((d) => d.includes("cost-per-success")),
    "receipt must forbid cost claims below the success floor",
  );
  assert.ok(c.costResamplesRetained <= 1, "retained fraction is reported");
});

test("a cheap-but-flaky arm cannot launder flakiness into parity at small K", () => {
  // 5/10 vs 10/10: five discordant pairs all favor the baseline, but the
  // exact two-sided p is 2/32 = 0.0625 — K=10 cannot certify the deficit.
  // And with a 50%-flaky success denominator the cost ratio's own CI spans
  // zero, so the engine refuses BOTH claims. What it must never do is emit
  // any parity verdict.
  const armA = makeArm("a", Array(10).fill(false).map((_, i) => i % 2 === 0), 0.2);
  const armB = makeArm("b", Array(10).fill(true), 0.6);
  const c = compareArm("a", "b", armA, armB, { seed: 6 });
  assert.ok(Math.abs(c.mcnemarP - 0.0625) < 1e-9);
  assert.ok(
    c.verdict === "inconclusive_need_more" || c.verdict === "cheaper_but_success_unresolved",
    `got ${c.verdict}`,
  );
  assert.notEqual(c.verdict, "cheaper_at_parity");
  assert.ok(c.doNotClaim.includes("success parity between the arms"));
});

test("REVIEW stats-7: unmatched and incomplete trials are counted, never silent", () => {
  const armA = makeArm("a", Array(10).fill(true), 1.0);
  const armB = makeArm("b", Array(8).fill(true), 1.0); // pairs 8,9 missing
  armA[3] = { ...armA[3]!, status: "crashed" }; // completed partner lost too
  const c = compareArm("a", "b", armA, armB, { seed: 7 });
  assert.equal(c.pairsUsed, 7);
  assert.ok(c.droppedPairs >= 3);
  const s = summarizeArm("a", armA);
  assert.equal(s.excludedTrials, 1);
  assert.ok(s.excludedSpendUsd > 0, "crashed spend is reported, not vanished");
});

test("REVIEW stats-6: the resolvable-lift floor is reported", () => {
  const pattern = Array(10).fill(true).map((_, i) => i % 2 === 0);
  const c = compareArm("a", "b", makeArm("a", pattern, 1), makeArm("b", pattern, 1), {
    seed: 8,
  });
  assert.ok(Number.isFinite(c.resolvableLift));
  assert.ok(c.resolvableLift > 0.05, "K=10 cannot resolve small lifts and must say so");
});

test("REVIEW stats-4: Holm correction blocks a borderline family fish", () => {
  // Arm 'edge' has b=8,c=1 vs baseline: raw p=0.039, significant alone.
  // In a family of three comparisons Holm multiplies the smallest p by 3.
  const basePasses = Array(30).fill(false).map((_, i) => i < 15);
  // Discordance requires flipping where the base differs: base FAILS at
  // i>=15, so passes there create b; one flip where base passes creates c.
  const edgePasses = basePasses.map((p, i) => (i >= 15 && i < 23 ? true : i === 0 ? false : p));
  const byArm = new Map<string, Trial[]>([
    ["base", makeArm("base", basePasses, 1.0)],
    ["edge", makeArm("edge", edgePasses, 1.0)],
    ["same1", makeArm("same1", basePasses, 1.0)],
    ["same2", makeArm("same2", basePasses, 1.0)],
  ]);
  const fam = compareAll(byArm, "base", { seed: 9 });
  assert.equal(fam.familySize, 3);
  const edge = fam.comparisons.find((c) => c.arm === "edge")!;
  assert.ok(edge.mcnemarP < 0.05, `raw p should be significant, got ${edge.mcnemarP}`);
  assert.ok(edge.adjustedP > edge.mcnemarP, "Holm must inflate the family p");
  if (edge.adjustedP >= 0.05) {
    assert.notEqual(edge.verdict, "better_success");
  }
});

test("floor constant is what the receipts document", () => {
  assert.equal(MIN_SUCCESSES_FOR_COST_RULING, 5);
});
