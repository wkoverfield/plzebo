/**
 * Validates the stats/cost engine against injected ground truth, with zero
 * model calls. If the CI cannot recover an effect we planted, or claims one we
 * did not, the whole product's credibility is void, so this is the gate.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Trial, CostTree } from "../src/types.ts";
import { summarizeArm, compareArm } from "../src/stats.ts";

function tree(usd: number): CostTree {
  return { nodes: [], totalUsd: usd, totalTokens: 0 };
}

/** Fabricate an arm's trials from an explicit pass pattern and a per-run cost. */
function makeArm(arm: string, passes: boolean[], costPerRun: number): Trial[] {
  return passes.map((pass, i) => ({ arm, pairId: i, pass, cost: tree(costPerRun) }));
}

test("cost-per-success divides total spend by successes, not by runs", () => {
  const arm = makeArm("a", [true, true, true, false], 1.0);
  const s = summarizeArm("a", arm);
  assert.equal(s.successes, 3);
  assert.equal(s.meanCostUsd, 1.0);
  assert.ok(Math.abs(s.costPerSuccess! - 4 / 3) < 1e-9); // 4 runs spent, 3 delivered
});

test("cost-per-success is null when an arm never succeeds", () => {
  const s = summarizeArm("a", makeArm("a", [false, false], 2.0));
  assert.equal(s.costPerSuccess, null);
});

test("recovers a strong success lift and its interval excludes zero", () => {
  const armA = makeArm("a", Array(20).fill(true), 1.0); // always passes
  const armB = makeArm("b", Array(20).fill(false), 1.0); // always fails
  const c = compareArm("a", "b", armA, armB, { seed: 1 });
  assert.ok(Math.abs(c.successLift.point - 1.0) < 1e-9);
  assert.ok(c.successLift.lo > 0, "CI should exclude zero for a total effect");
  assert.equal(c.verdict, "better_success");
});

test("names no difference when the arms are identical (CI includes zero)", () => {
  const pattern = [true, false, true, true, false, true, false, false, true, false];
  const armA = makeArm("a", pattern, 1.0);
  const armB = makeArm("b", pattern, 1.0); // same passes, same cost
  const c = compareArm("a", "b", armA, armB, { seed: 2 });
  assert.ok(Math.abs(c.successLift.point) < 1e-9);
  assert.ok(c.successLift.lo <= 0 && c.successLift.hi >= 0, "CI must include zero");
  assert.equal(c.verdict, "inconclusive_need_more"); // equal success, equal cost
});

test("calls cheaper-at-parity when success matches but the arm costs less", () => {
  const armA = makeArm("a", Array(20).fill(true), 0.5); // same success, half the cost
  const armB = makeArm("b", Array(20).fill(true), 1.0);
  const c = compareArm("a", "b", armA, armB, { seed: 3 });
  assert.ok(c.successLift.lo <= 0 && c.successLift.hi >= 0, "success at parity");
  assert.ok(c.costPerSuccessDelta.hi < 0, "cost interval excludes zero, arm cheaper");
  assert.ok(Math.abs(c.costParityPct! - -0.5) < 1e-9); // 50% cheaper per success
  assert.equal(c.verdict, "cheaper_at_parity");
});

test("a cheap-but-flaky arm is punished by $/success, not rewarded by $/run", () => {
  // Arm A: cheap per run ($0.20) but only succeeds half the time -> $0.40/success.
  // Arm B: pricier per run ($0.60) but always succeeds -> $0.60/success... still
  // higher, but the gap is far smaller than raw per-run cost suggests, and the
  // flaky arm loses on success, which dominates the verdict.
  const armA = makeArm("a", [true, false, true, false, true, false, true, false, true, false], 0.2);
  const armB = makeArm("b", Array(10).fill(true), 0.6);
  const a = summarizeArm("a", armA);
  const b = summarizeArm("b", armB);
  assert.ok(Math.abs(a.costPerSuccess! - 0.4) < 1e-9);
  assert.ok(Math.abs(b.costPerSuccess! - 0.6) < 1e-9);
  const c = compareArm("a", "b", armA, armB, { seed: 4 });
  assert.equal(c.verdict, "worse_success"); // flaky loses on the thing that matters
});
