/**
 * Rate-limit censoring, zero real tokens: a trial that fails with provider
 * throttling (429/529) in its metered call log is an infra failure - crashed,
 * excluded from the comparison, spend disclosed - never a counted loss
 * against the arm. Without this, running near a plan's usage limit would
 * bias results against whichever arm was mid-flight when the window died.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExperiment, type RunSpec } from "../src/runner.ts";

const run = promisify(execFile);

let upstreamServer: http.Server;
let upstreamUrl = "";
let fixtureRepo = "";
let stubDir = "";
let receiptRoot = "";
let throttleArm = ""; // arm name whose calls the upstream 429s

/** Fails when throttled (like a CLI whose retries run dry); fixes otherwise. */
const STUB_ARM = `
const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST",
  headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "content-type": "application/json" },
  body: JSON.stringify({ model: "mock-large", max_tokens: 50, messages: [], metadata: { user_id: process.env.PLZEBO_ARM } }),
});
if (res.status !== 200) process.exit(1);
const fs = await import("node:fs/promises");
await fs.writeFile("src/answer.txt", "right\\n");
`;

before(async () => {
  upstreamServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const arm = (JSON.parse(body) as { metadata?: { user_id?: string } }).metadata?.user_id;
    if (arm === throttleArm) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", message: "throttled" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
    );
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-rl-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-rl-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  receiptRoot = await mkdtemp(join(tmpdir(), "plzebo-rl-receipts-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, receiptRoot]) await rm(dir, { recursive: true, force: true });
});

test("a throttled loss is excluded infra, not a counted failure against the arm", async () => {
  throttleArm = "victim";
  const armCmd = `node ${join(stubDir, "arm.mjs")}`;
  const spec: RunSpec = {
    name: "rl-e2e",
    fixture: { repo: fixtureRepo, ref: "main" },
    task: "Make the failing check pass.",
    arms: { victim: { cmd: armCmd }, healthy: { cmd: armCmd } },
    baseline: "healthy",
    oracle: { cmd: ["sh", "tests/check.sh"] },
    k: 2,
    trialTimeoutMs: 30000,
    budgetUsd: 5,
  };
  const { receipt } = await runExperiment(spec, {
    gatewayOptions: { upstreams: { anthropic: upstreamUrl, openai: upstreamUrl }, keys: { anthropic: "k" } },
    receiptRoot,
  });

  const victimTrials = receipt.trials.filter((t) => t.arm === "victim");
  assert.ok(victimTrials.every((t) => t.status === "crashed" && t.reason === "rate_limited"), JSON.stringify(victimTrials.map((t) => t.reason)));

  // Excluded and disclosed: the victim arm shows 0 comparable trials, its
  // spend surfaces in excludedSpendUsd, and the healthy arm is untouched.
  const victimSummary = receipt.summaries.find((s) => s.arm === "victim")!;
  assert.equal(victimSummary.n, 0);
  assert.equal(victimSummary.excludedTrials, 2);
  const healthySummary = receipt.summaries.find((s) => s.arm === "healthy")!;
  assert.equal(healthySummary.successes, 2);
  assert.match(receipt.policy.censoring, /429\/529/);

  // No completed pairs -> the comparison honestly collapses to inconclusive
  // with dropped pairs disclosed, rather than scoring throttled losses.
  const cmp = receipt.family.comparisons[0]!;
  assert.equal(cmp.pairsUsed, 0);
  assert.equal(cmp.verdict, "inconclusive_need_more");
});
