/**
 * CLI end-to-end against a mock provider, zero real tokens: --estimate spends
 * nothing and reads prior receipts honestly; a real run demands a budget,
 * prints the estimate first, and renders the ranked table from a genuine
 * receipt. Also pins the report renderer's ranking rules on a fabricated
 * receipt (no-success arms sort last, baseline is labeled).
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
import { cliMain } from "../src/cli.ts";
import { rankArms, fmtUsd, estimateRun } from "../src/report.ts";
import { validateSpec } from "../src/spec.ts";
import type { ArmSummary } from "../src/types.ts";

const run = promisify(execFile);

let upstreamServer: http.Server;
let upstreamUrl = "";
let fixtureRepo = "";
let stubDir = "";
let workRoot = "";

const STUB_ARM = `
const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST",
  headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "content-type": "application/json" },
  body: JSON.stringify({ model: "mock-large", max_tokens: 50, messages: [] }),
});
if (res.status !== 200) process.exit(1);
const fs = await import("node:fs/promises");
if (process.env.PLZEBO_ARM === "fixer") await fs.writeFile("src/answer.txt", "right\\n");
`;

before(async () => {
  upstreamServer = http.createServer(async (req, res) => {
    for await (const _ of req) void _;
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

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-cli-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-cli-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-cli-work-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

interface Captured {
  out: string[];
  err: string[];
  io: Parameters<typeof cliMain>[1];
}

function makeIo(env: NodeJS.ProcessEnv = {}): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      cwd: workRoot,
    },
  };
}

function specYaml(k: number, budgetLine = "budgetUsd: 5"): string {
  return `
name: cli-e2e
fixture:
  repo: ${fixtureRepo}
  ref: main
task: "Make the failing check pass."
arms:
  fixer:
    cmd: node ${join(stubDir, "arm.mjs")}
  slacker:
    cmd: node ${join(stubDir, "arm.mjs")}
baseline: slacker
oracle:
  cmd: [sh, tests/check.sh]
k: ${k}
trialTimeoutMs: 30000
${budgetLine}
`;
}

test("cli: run executes trials, prints estimate then ranked table, writes receipt", async () => {
  const specPath = join(workRoot, "spec.yaml");
  await writeFile(specPath, specYaml(2));
  const receiptRoot = join(workRoot, "runs");
  const { out, io } = makeIo({
    ANTHROPIC_API_KEY: "test-key",
    PLZEBO_ANTHROPIC_UPSTREAM: upstreamUrl,
    PLZEBO_OPENAI_UPSTREAM: upstreamUrl,
  });

  const code = await cliMain(["run", specPath, "--receipt-root", receiptRoot], io);
  const text = out.join("\n");
  assert.equal(code, 0, text);
  // Estimate is printed before any trial and admits it has no prior data.
  assert.match(text, /estimate - cli-e2e/);
  assert.match(text, /no prior cost data/);
  assert.match(text, /no tokens were spent/);
  // The table ranks fixer (only succeeding arm) first and labels the baseline.
  assert.match(text, /fixer[\s\S]*slacker \(baseline\)/);
  assert.match(text, /2\/2 \(100%\)/);
  assert.match(text, /0\/2 \(0%\)/);
  assert.match(text, /receipt: /);
  assert.match(text, /estimand:/);
});

test("cli: --estimate uses prior receipts for matching arm configs and spends nothing", async () => {
  // The previous test's receipt exists under workRoot/runs with identical arm configs.
  const specPath = join(workRoot, "spec-estimate.yaml");
  await writeFile(specPath, specYaml(10));
  const receiptRoot = join(workRoot, "runs");
  const { out, io } = makeIo();

  const code = await cliMain(["run", specPath, "--estimate", "--receipt-root", receiptRoot], io);
  const text = out.join("\n");
  assert.equal(code, 0, text);
  assert.match(text, /2 arm\(s\) x K=10 pair\(s\) = 20 trials/);
  // Both arms share one config, so each matches all 4 prior trials from the K=2 run.
  assert.match(text, /fixer: ~\$[\d.]+\/trial x 10/);
  assert.match(text, /4 prior trial\(s\), same fixture/);
  assert.match(text, /estimated total: ~\$/);

  // The estimate honestly separates same-fixture from cross-fixture data.
  const est = await estimateRun(
    validateSpec({
      name: "other-fixture",
      fixture: { repo: "/some/other/repo", ref: "main" },
      task: "t",
      arms: { fixer: { cmd: `node ${join(stubDir, "arm.mjs")}` } },
      baseline: "fixer",
      oracle: { cmd: ["true"] },
      k: 1,
      trialTimeoutMs: 1000,
    }),
    receiptRoot,
  );
  assert.equal(est.arms[0]!.sameFixture, false);
  assert.ok(est.arms[0]!.priorTrials > 0);
});

test("cli: crashed trials never serve as cost priors", async () => {
  // A crashed trial can record $0 (spawn failure, auth error before any model
  // call); using it as a prior would print a near-zero estimate for a run
  // that costs real money, gutting estimate-as-consent.
  const receiptRoot = await mkdtemp(join(tmpdir(), "plzebo-est-crash-"));
  const arm = { cmd: "some-loop-cmd" };
  const spec = validateSpec({
    name: "crash-prior",
    fixture: { repo: "/repo", ref: "main" },
    task: "t",
    arms: { only: arm },
    baseline: "only",
    oracle: { cmd: ["true"] },
    k: 1,
    trialTimeoutMs: 1000,
  });
  const trial = (status: "completed" | "crashed", totalUsd: number) => ({
    arm: "only",
    pairId: 0,
    status,
    pass: status === "completed",
    cost: { nodes: [], totalUsd, totalTokens: 0 },
    wallMs: 1000,
  });
  await mkdir(join(receiptRoot, "run-1"));
  await writeFile(
    join(receiptRoot, "run-1", "receipt.json"),
    JSON.stringify({ spec, trials: [trial("crashed", 0), trial("completed", 10)] }),
  );
  try {
    const est = await estimateRun(spec, receiptRoot);
    assert.equal(est.arms[0]!.priorTrials, 1);
    assert.equal(est.arms[0]!.estCostPerTrialUsd, 10);

    // All priors crashed = no prior data, not a $0 estimate.
    await writeFile(
      join(receiptRoot, "run-1", "receipt.json"),
      JSON.stringify({ spec, trials: [trial("crashed", 0)] }),
    );
    const none = await estimateRun(spec, receiptRoot);
    assert.equal(none.arms[0]!.priorTrials, 0);
    assert.equal(none.arms[0]!.estCostPerTrialUsd, null);
  } finally {
    await rm(receiptRoot, { recursive: true, force: true });
  }
});

test("cli: refuses a real run without a budget; --estimate still works", async () => {
  const specPath = join(workRoot, "spec-nobudget.yaml");
  await writeFile(specPath, specYaml(1, ""));
  const est = makeIo();
  assert.equal(await cliMain(["run", specPath, "--estimate"], est.io), 0);

  const real = makeIo({ ANTHROPIC_API_KEY: "k" });
  const code = await cliMain(["run", specPath], real.io);
  assert.equal(code, 2);
  assert.match(real.err.join("\n"), /refusing to run without a budget/);
});

test("cli: refuses when the estimate exceeds the budget", async () => {
  const specPath = join(workRoot, "spec-overbudget.yaml");
  // Prior data: ~$0.014/trial (1000 in x $10/M + 200 out x $20/M). K=1000 x 2 arms >> $0.05.
  await writeFile(specPath, specYaml(1000, "budgetUsd: 0.05"));
  const { err, io } = makeIo({ ANTHROPIC_API_KEY: "k" });
  const code = await cliMain(["run", specPath, "--receipt-root", join(workRoot, "runs")], io);
  assert.equal(code, 2);
  assert.match(err.join("\n"), /exceeds the budget/);
});

test("cli: bad specs and bad usage exit 2 with pointed errors", async () => {
  const badSpec = join(workRoot, "bad.yaml");
  await writeFile(badSpec, "name: x\n");
  const a = makeIo();
  assert.equal(await cliMain(["run", badSpec], a.io), 2);
  assert.match(a.err.join("\n"), /spec error:/);

  const b = makeIo();
  assert.equal(await cliMain(["frobnicate"], b.io), 2);
  const c = makeIo();
  assert.equal(await cliMain(["run"], c.io), 2);
  const d = makeIo();
  assert.equal(await cliMain(["run", "x.yaml", "--budget", "-3"], d.io), 2);
});

test("report: no-success arms rank last, fmtUsd scales digits", () => {
  const mk = (arm: string, costPerSuccess: number | null): ArmSummary => ({
    arm,
    n: 4,
    successes: costPerSuccess === null ? 0 : 2,
    successRate: costPerSuccess === null ? 0 : 0.5,
    meanCostUsd: 1,
    costPerSuccess,
    meanWallMs: 20_000,
    timePerSuccessMs: costPerSuccess === null ? null : 40_000,
    excludedTrials: 0,
    excludedSpendUsd: 0,
  });
  const ranked = rankArms([mk("never", null), mk("pricey", 9.5), mk("cheap", 0.4)]);
  assert.deepEqual(ranked.map((s) => s.arm), ["cheap", "pricey", "never"]);

  assert.equal(fmtUsd(123.4), "$123");
  assert.equal(fmtUsd(9.5), "$9.50");
  assert.equal(fmtUsd(0.0042), "$0.0042");
  assert.equal(fmtUsd(-0.5), "-$0.5000");
  assert.equal(fmtUsd(null), "n/a");
});
