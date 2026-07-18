/**
 * plzebo verify, zero real tokens: a genuine receipt must reproduce from its
 * own raw rows; edits to outcomes, stats, costs, or the spec must each be
 * caught and named. The receipt is only a citable artifact because this
 * recompute exists.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExperiment, type Receipt, type RunSpec } from "../src/runner.ts";
import { verifyReceipt } from "../src/verify.ts";
import { cliMain } from "../src/cli.ts";

const run = promisify(execFile);

let upstreamServer: http.Server;
let upstreamUrl = "";
let fixtureRepo = "";
let stubDir = "";
let workRoot = "";
let receipt: Receipt;
let receiptPath = "";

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

function clone(r: Receipt): Receipt {
  return JSON.parse(JSON.stringify(r)) as Receipt;
}

before(async () => {
  upstreamServer = http.createServer(async (req, res) => {
    for await (const _ of req) void _;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-verify-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-verify-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-verify-work-"));

  const spec: RunSpec = {
    name: "verify-e2e",
    fixture: { repo: fixtureRepo, ref: "main" },
    task: "Make the failing check pass.",
    arms: {
      fixer: { cmd: `node ${join(stubDir, "arm.mjs")}` },
      slacker: { cmd: `node ${join(stubDir, "arm.mjs")}` },
    },
    baseline: "slacker",
    oracle: { cmd: ["sh", "tests/check.sh"] },
    k: 2,
    trialTimeoutMs: 30000,
    budgetUsd: 5,
  };
  const result = await runExperiment(spec, {
    gatewayOptions: {
      upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
      keys: { anthropic: "test-key" },
    },
    receiptRoot: join(workRoot, "runs"),
  });
  receipt = result.receipt;
  receiptPath = result.path;
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

test("a genuine receipt verifies clean, including usd-from-tokens with cache counts", () => {
  const result = verifyReceipt(receipt);
  assert.deepEqual(result.findings, []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.skipped, []);
  // The receipt really carries cache token counts per node now.
  const node = receipt.trials[0]!.cost.nodes[0]!;
  assert.equal(node.cacheReadTokens, 40);
  assert.equal(node.cacheWriteTokens, 10);
  // And per-call status plus output tails: failures diagnose from the receipt alone.
  assert.equal(node.status, 200);
  assert.equal(node.usageSource, "reported");
  assert.equal(typeof receipt.trials[0]!.armOutputTail, "string");
  assert.ok(receipt.trials.some((t) => t.oracleOutputTail !== undefined));
});

test("each class of tampering is caught and named", () => {
  // Flip an outcome: summaries and family both diverge.
  const flipped = clone(receipt);
  flipped.trials.find((t) => t.arm === "fixer")!.pass = false;
  const r1 = verifyReceipt(flipped);
  assert.equal(r1.ok, false);
  assert.ok(r1.findings.some((f) => f.field.startsWith("summaries")));
  assert.ok(r1.findings.some((f) => f.field.startsWith("family")));

  // Edit the spec after the fact: pre-registration hash breaks.
  const respecced = clone(receipt);
  respecced.spec.k = 30;
  const r2 = verifyReceipt(respecced);
  assert.ok(r2.findings.some((f) => f.field === "specHash"));

  // Deflate a node's cost: node usd, tree total, and grand total all diverge.
  const discounted = clone(receipt);
  const node = discounted.trials[0]!.cost.nodes[0]!;
  node.usd = node.usd / 2;
  const r3 = verifyReceipt(discounted);
  assert.ok(r3.findings.some((f) => f.field.includes("nodes[0].usd")));
  assert.ok(r3.findings.some((f) => f.field.includes("cost.totalUsd")));

  // Inflate the claimed verdict family directly.
  const juiced = clone(receipt);
  juiced.family.comparisons[0]!.verdict = "cheaper_at_parity";
  const r4 = verifyReceipt(juiced);
  assert.ok(r4.findings.some((f) => f.field.includes("verdict")));
});

test("unknown pricing tables and pre-cache receipts degrade to disclosure, not failure", () => {
  const foreign = clone(receipt);
  foreign.pricingTableVersion = "1999-01-01";
  const r = verifyReceipt(foreign);
  assert.equal(r.ok, true, "a different pricing table is a skip, not a mismatch");
  assert.ok(r.skipped.some((s) => s.includes("1999-01-01")));

  const legacy = clone(receipt);
  for (const t of legacy.trials) {
    for (const n of t.cost.nodes) {
      delete (n as Partial<typeof n>).cacheReadTokens;
      delete (n as Partial<typeof n>).cacheWriteTokens;
    }
  }
  const r2 = verifyReceipt(legacy);
  assert.equal(r2.ok, true);
  assert.ok(r2.skipped.some((s) => s.includes("pre-cache-fields")));
});

test("cli: plzebo verify exits 0 on a clean receipt, 1 on a doctored one", async () => {
  const out: string[] = [];
  const io = {
    out: (s: string) => out.push(s),
    err: (s: string) => out.push(s),
    env: {},
    cwd: workRoot,
  };
  assert.equal(await cliMain(["verify", receiptPath], io), 0);
  assert.match(out.join("\n"), /VERIFIED/);

  const doctored = clone(receipt);
  doctored.trials.find((t) => t.arm === "slacker")!.pass = true;
  const doctoredPath = join(workRoot, "doctored.json");
  await writeFile(doctoredPath, JSON.stringify(doctored));
  assert.equal(await cliMain(["verify", doctoredPath], io), 1);
  assert.match(out.join("\n"), /MISMATCH/);

  assert.equal(await cliMain(["verify"], io), 2);
  assert.equal(await cliMain(["verify", join(workRoot, "nope.json")], io), 1);
});
