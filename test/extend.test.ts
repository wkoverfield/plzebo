/**
 * Pilot-then-extend, zero real tokens: an extended run must reuse the pilot's
 * trials, schedule its added pairs exactly as a de-novo run at the final K
 * would have, disclose the interim look in the receipt, refuse doctored
 * bases and chained extensions, and verify end to end. Plus the confirm-K
 * projection that prices the extension.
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
import { runExperiment, extendExperiment, type RunSpec, type Receipt, type RunnerDeps } from "../src/runner.ts";
import { verifyReceipt } from "../src/verify.ts";
import { suggestConfirmK } from "../src/stats.ts";
import { renderReceipt } from "../src/report.ts";
import { cliMain } from "../src/cli.ts";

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
await fs.writeFile("src/answer.txt", "right\\n"); // both arms always fix: all-green pairs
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

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-ext-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-ext-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-ext-work-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

function baseSpec(k: number): RunSpec {
  const armCmd = `node ${join(stubDir, "arm.mjs")}`;
  return {
    name: "extend-e2e",
    fixture: { repo: fixtureRepo, ref: "main" },
    task: "Make the failing check pass.",
    arms: { alpha: { cmd: armCmd }, beta: { cmd: armCmd } },
    baseline: "beta",
    oracle: { cmd: ["sh", "tests/check.sh"] },
    k,
    trialTimeoutMs: 30000,
    budgetUsd: 5,
    seed: 777,
  };
}

function deps(sub: string): RunnerDeps {
  return {
    gatewayOptions: {
      upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
      keys: { anthropic: "test-key" },
    },
    receiptRoot: join(workRoot, sub),
  };
}

test("extend reuses pilot trials and schedules added pairs like a de-novo run", async () => {
  const pilot = await runExperiment(baseSpec(2), deps("pilot"));
  assert.equal(pilot.receipt.trials.length, 4);

  const extended = await extendExperiment(pilot.receipt, 4, deps("extended"));
  const r = extended.receipt;
  assert.equal(r.trials.length, 8);
  assert.equal(r.spec.k, 4);

  // Pilot trials are carried over verbatim.
  assert.deepEqual(r.trials.slice(0, 4), pilot.receipt.trials);

  // Provenance disclosed: the interim look is in the receipt, not hidden.
  assert.equal(r.extension!.pilotK, 2);
  assert.equal(r.extension!.finalK, 4);
  assert.equal(r.extension!.baseSpecHash, pilot.receipt.specHash);
  assert.match(r.extension!.disclosure, /interim look/);

  // Spend accounts for both phases and still reconciles with the trial rows.
  const trialSum = r.trials.reduce((a, t) => a + t.cost.totalUsd, 0);
  assert.ok(Math.abs(r.totalSpendUsd - trialSum) < 1e-9);

  // The extended schedule equals a de-novo K=4 run's schedule (same seed):
  // identical (arm, pairId, order) triples for every trial.
  const denovo = await runExperiment(baseSpec(4), deps("denovo"));
  const key = (t: { arm: string; pairId: number; order: number }) => `${t.pairId}:${t.order}:${t.arm}`;
  assert.deepEqual(r.trials.map(key), denovo.receipt.trials.map(key));

  // The extended receipt verifies like any other.
  const check = verifyReceipt(r);
  assert.deepEqual(check.findings, []);

  // All-green at K=4 still refuses parity; the receipt prices the fix.
  const cmp = r.family.comparisons[0]!;
  assert.equal(cmp.confirmK, 19);
  assert.match(renderReceipt(r), /plzebo extend <receipt\.json> --to-k 19/);
});

test("extend refuses chained extensions and non-increasing K", async () => {
  const pilot = await runExperiment(baseSpec(1), deps("refuse"));
  await assert.rejects(extendExperiment(pilot.receipt, 1, deps("refuse")), /greater than/);
  const once = await extendExperiment(pilot.receipt, 2, deps("refuse"));
  await assert.rejects(extendExperiment(once.receipt, 3, deps("refuse")), /extended once/);
});

test("cli extend: verifies the base first and refuses a doctored receipt", async () => {
  const pilot = await runExperiment(baseSpec(1), deps("cli"));
  const doctored: Receipt = JSON.parse(JSON.stringify(pilot.receipt));
  doctored.trials[0]!.pass = false;
  const doctoredPath = join(workRoot, "doctored-base.json");
  await writeFile(doctoredPath, JSON.stringify(doctored));

  const err: string[] = [];
  const out: string[] = [];
  const io = {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    cwd: workRoot,
  };
  const code = await cliMain(["extend", doctoredPath, "--to-k", "3"], io);
  assert.equal(code, 1);
  assert.match(err.join("\n"), /refusing to extend a receipt that does not reproduce/);

  // A clean base passes the gate; --estimate prices the added pairs and stops.
  const cleanPath = join(workRoot, "clean-base.json");
  await writeFile(cleanPath, JSON.stringify(pilot.receipt));
  const est = await cliMain(["extend", cleanPath, "--to-k", "5", "--estimate"], io);
  assert.equal(est, 0);
  assert.match(out.join("\n"), /K=1 -> 5 \(\+4 pair\(s\), \+8 trial\(s\)\)/);
  assert.match(out.join("\n"), /no tokens were spent/);

  const noK = await cliMain(["extend", cleanPath], io);
  assert.equal(noK, 2);
});

test("suggestConfirmK: all-green projects K=20; a real difference projects null", () => {
  const green = Array.from({ length: 3 }, () => ({ passA: 1, passB: 1, costA: 1, costB: 5, timeA: null, timeB: null }));
  assert.equal(suggestConfirmK(green as never, 0.1), 19);
  const split = Array.from({ length: 6 }, (_, i) => ({ passA: 1, passB: i < 2 ? 1 : 0, costA: 1, costB: 5, timeA: null, timeB: null }));
  assert.equal(suggestConfirmK(split as never, 0.1), null);
});
