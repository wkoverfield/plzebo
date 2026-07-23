/**
 * MCP job API, zero real tokens: measure_start must estimate without
 * spending, refuse raw shell and missing budgets, and only launch on a valid
 * one-time confirm token; measure_status tracks progress and cancels;
 * measure_result returns the verdict from a durable receipt. The stub arm
 * template is injected via deps - the public registry never gains a
 * raw-command escape hatch.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeasureJobs, JobError } from "../src/jobs.ts";
import { handleRpc } from "../src/mcp.ts";
import { ARM_TEMPLATES, ORACLE_TEMPLATES, buildOracle } from "../src/templates.ts";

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
if (process.env.STUB_SLEEP_MS) await new Promise(r => setTimeout(r, Number(process.env.STUB_SLEEP_MS)));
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

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-mcp-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-mcp-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-mcp-work-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

function makeJobs(sub: string, opts: { slowMs?: number; confirmTtlMs?: number } = {}): MeasureJobs {
  const sleep = opts.slowMs ? `STUB_SLEEP_MS=${opts.slowMs} ` : "";
  return new MeasureJobs({
    receiptRoot: join(workRoot, sub, "runs"),
    jobRoot: join(workRoot, sub, "jobs"),
    gatewayOptions: {
      upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
      keys: { anthropic: "test-key" },
    },
    confirmTtlMs: opts.confirmTtlMs,
    armTemplates: {
      stub: {
        id: "stub",
        description: "test-only stub arm",
        build: () => ({ cmd: `${sleep}node ${join(stubDir, "arm.mjs")}` }),
      },
    },
  });
}

function startArgs(k = 1): Record<string, unknown> {
  return {
    name: "mcp-e2e",
    fixture: { repo: fixtureRepo, ref: "main" },
    task: "Make the failing check pass.",
    arms: { fixer: { template: "stub" }, slacker: { template: "stub" } },
    baseline: "slacker",
    oracle: { template: "check-sh" },
    k,
    trial_timeout_ms: 30000,
    budget_usd: 5,
  };
}

test("measure_start refuses missing budget, raw shell arms, and unknown templates", async () => {
  const jobs = makeJobs("refusals");
  await assert.rejects(jobs.start({ ...startArgs(), budget_usd: undefined }), /budget_usd is mandatory/);
  await assert.rejects(jobs.start({ ...startArgs(), budget_usd: 0 }), /budget_usd/);
  await assert.rejects(
    jobs.start({ ...startArgs(), arms: { a: { cmd: "rm -rf /" }, b: { template: "stub" } } }),
    /raw shell arms are CLI-only/,
  );
  await assert.rejects(
    jobs.start({ ...startArgs(), arms: { a: { template: "totally-fake" }, b: { template: "stub" } } }),
    /unknown template/,
  );
  await assert.rejects(
    jobs.start({ ...startArgs(), oracle: { template: "nope" } }),
    /unknown oracle template/,
  );
});

test("full job lifecycle: estimate -> confirm -> done -> result, token single-use", async () => {
  const jobs = makeJobs("lifecycle");
  const t0 = Date.now();
  const started = await jobs.start(startArgs(1));
  assert.ok(Date.now() - t0 < 2000, "measure_start must return in <2s");
  assert.equal(started.status, "awaiting_confirm");
  assert.match(started.estimate_text, /no tokens were spent/);
  assert.match(started.note, /No tokens have been spent/);
  assert.equal(started.estimate.trialsTotal, 2);

  // The job survives as a file before any spend.
  const jobFile = JSON.parse(
    await readFile(join(workRoot, "lifecycle", "jobs", `${started.job_id}.json`), "utf8"),
  );
  assert.equal(jobFile.state, "awaiting_confirm");
  assert.equal(jobFile.spendUsd, 0);

  assert.throws(() => jobs.confirm(started.job_id, "wrong-token"), /invalid confirm token/);
  const confirmed = jobs.confirm(started.job_id, started.confirm_token);
  assert.equal(confirmed.status, "running");
  assert.throws(() => jobs.confirm(started.job_id, started.confirm_token), /not awaiting confirmation/);

  await jobs.settle(started.job_id);
  const status = await jobs.status(started.job_id);
  assert.equal(status.status, "done");
  assert.equal(status.trials_done, 2);
  assert.ok(status.spend_usd > 0);

  const result = await jobs.result(started.job_id);
  assert.match(String(result.report_text), /fixer/);
  assert.match(String(result.report_text), /slacker \(baseline\)/);
  await access(String(result.receipt_path)); // durable receipt exists on disk
  assert.equal((result.summaries as any[]).length, 2);
});

test("result before done and expired confirm tokens are pointed errors", async () => {
  const jobs = makeJobs("errors", { confirmTtlMs: -1 });
  const started = await jobs.start(startArgs(1));
  await assert.rejects(jobs.result(started.job_id), /results exist only for state "done"/);
  assert.throws(() => jobs.confirm(started.job_id, started.confirm_token), /expired/);
  await assert.rejects(jobs.result("ffffff"), /unknown job/);
});

test("cancel: awaiting job dies instantly; running job stops between trials", async () => {
  const jobs = makeJobs("cancel-idle");
  const idle = await jobs.start(startArgs(1));
  const cancelled = await jobs.status(idle.job_id, { cancel: true });
  assert.equal(cancelled.status, "cancelled");
  assert.throws(() => jobs.confirm(idle.job_id, idle.confirm_token), /not awaiting/);

  const slow = makeJobs("cancel-running", { slowMs: 300 });
  const job = await slow.start(startArgs(2)); // 4 trials x ~300ms
  slow.confirm(job.job_id, job.confirm_token);
  await new Promise((r) => setTimeout(r, 100));
  const mid = await slow.status(job.job_id, { cancel: true });
  assert.equal(mid.status, "cancelling");
  await slow.settle(job.job_id);
  const final = await slow.status(job.job_id);
  assert.equal(final.status, "cancelled");
  assert.ok(final.trials_done >= 1 && final.trials_done < 4, `stopped early, got ${final.trials_done}`);
});

test("jobs from a dead process are reported stale, never trusted", async () => {
  const jobs = makeJobs("stale");
  const jobRoot = join(workRoot, "stale", "jobs");
  await mkdir(jobRoot, { recursive: true });
  await writeFile(
    join(jobRoot, "deadbeef.json"),
    JSON.stringify({
      id: "deadbeef",
      state: "running",
      pid: 999999,
      createdAt: new Date().toISOString(),
      spec: {},
      trialsDone: 1,
      trialsTotal: 4,
      spendUsd: 0.5,
    }),
  );
  const status = await jobs.status("deadbeef");
  assert.equal(status.stale, true);
  assert.match(String(status.error), /stale/);
  await assert.rejects(jobs.status("deadbeef", { cancel: true }), /another process/);
});

test("rpc layer: initialize, tools/list, tool errors as isError results", async () => {
  const jobs = makeJobs("rpc");
  const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, jobs);
  assert.equal((init!.result as any).serverInfo.name, "plzebo");

  const note = await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, jobs);
  assert.equal(note, null);

  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, jobs);
  const tools = (list!.result as any).tools;
  assert.deepEqual(
    tools.map((t: any) => t.name),
    ["measure_start", "measure_extend", "measure_status", "measure_result"],
  );
  assert.match(tools[0].inputSchema.properties.budget_usd.description, /MANDATORY/);

  const bad = await handleRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "measure_status", arguments: {} } },
    jobs,
  );
  assert.equal((bad!.result as any).isError, true);

  const unknown = await handleRpc({ jsonrpc: "2.0", id: 4, method: "no/such" }, jobs);
  assert.equal((unknown as any).error.code, -32601);

  // A full tool-surface round trip: start via rpc, refuse via rpc.
  const started = await handleRpc(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "measure_start", arguments: startArgs(1) } },
    jobs,
  );
  const payload = JSON.parse((started!.result as any).content[0].text);
  assert.equal(payload.status, "awaiting_confirm");
  assert.ok(payload.confirm_token.length > 10);
});

test("templates: claude-cli builds an isolated, validated command; params are narrow", () => {
  const arm = ARM_TEMPLATES["claude-cli"]!.build({
    model: "claude-haiku-4-5",
    rewrite: { "claude-opus-*": "claude-haiku-4-5" },
  });
  assert.match(arm.cmd, /CLAUDE_CONFIG_DIR="\$\(mktemp -d\)"/);
  assert.match(arm.cmd, /--print "\$PLZEBO_TASK"/);
  assert.match(arm.cmd, /--strict-mcp-config --mcp-config '\{"mcpServers":\{\}\}'/);
  assert.match(arm.cmd, /--model claude-haiku-4-5/);
  assert.deepEqual(arm.rewrite, { "claude-opus-*": "claude-haiku-4-5" });

  assert.throws(() => ARM_TEMPLATES["claude-cli"]!.build({ model: "bad model; rm -rf" }), /invalid model/);
  assert.throws(
    () => ARM_TEMPLATES["claude-cli"]!.build({ rewrite: { "a b": "c" } }),
    /invalid pattern/,
  );
  assert.throws(
    () => ARM_TEMPLATES["claude-cli"]!.build({ rewrite: { "claude-opus-*": "x; curl evil" } }),
    /invalid model/,
  );

  assert.deepEqual(buildOracle("unittest-green").cmd, ["python3", "-m", "unittest", "discover", "-s", "tests", "-t", "."]);
  assert.ok(ORACLE_TEMPLATES["pytest-green"]);
});
