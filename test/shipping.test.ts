/**
 * Launch-bar features, zero real tokens: per-arm provider routing (one
 * experiment, arms on different upstreams and keys), the Codex arm
 * templates, keysFrom validation (env var NAMES only; specs are hashed into
 * receipts), and the MCP measure_extend job flow including its refusal to
 * build on a doctored receipt.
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
import { Gateway } from "../src/gateway.ts";
import { runExperiment, type RunSpec, type Receipt } from "../src/runner.ts";
import { MeasureJobs } from "../src/jobs.ts";
import { handleRpc } from "../src/mcp.ts";
import { validateSpec, SpecError } from "../src/spec.ts";
import { ARM_TEMPLATES } from "../src/templates.ts";

const run = promisify(execFile);

let upstreamA: http.Server;
let upstreamB: http.Server;
let urlA = "";
let urlB = "";
let hitsA = 0;
let hitsB = 0;
let lastKeyB = "";
let fixtureRepo = "";
let stubDir = "";
let workRoot = "";

function mockUpstream(onHit: (req: http.IncomingMessage) => void): http.Server {
  return http.createServer(async (req, res) => {
    onHit(req);
    for await (const _ of req) void _;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
    );
  });
}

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
  upstreamA = mockUpstream(() => hitsA++);
  upstreamB = mockUpstream((req) => {
    hitsB++;
    lastKeyB = (req.headers["x-api-key"] as string) ?? "";
  });
  await new Promise<void>((r) => upstreamA.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => upstreamB.listen(0, "127.0.0.1", r));
  urlA = `http://127.0.0.1:${(upstreamA.address() as AddressInfo).port}`;
  urlB = `http://127.0.0.1:${(upstreamB.address() as AddressInfo).port}`;

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-ship-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-ship-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-ship-work-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamA.close(() => r()));
  await new Promise<void>((r) => upstreamB.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

test("gateway: per-trial upstream and key overrides route around the defaults", async () => {
  const gateway = new Gateway({
    upstreams: { anthropic: urlA, openai: urlA },
    keys: { anthropic: "default-key" },
  });
  await gateway.start();
  try {
    const call = async (reg: { baseUrl: string; placeboKey: string }) =>
      fetch(`${reg.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": reg.placeboKey, "content-type": "application/json" },
        body: JSON.stringify({ model: "mock-large", max_tokens: 10, messages: [] }),
      });

    const defaults = gateway.registerTrial({ arm: "defaults" });
    assert.equal((await call(defaults)).status, 200);
    const before = { a: hitsA, b: hitsB };

    const routed = gateway.registerTrial({
      arm: "routed",
      upstreams: { anthropic: urlB },
      keys: { anthropic: "other-provider-key" },
    });
    assert.equal((await call(routed)).status, 200);
    assert.equal(hitsA, before.a, "routed trial must not touch the default upstream");
    assert.equal(hitsB, before.b + 1, "routed trial hits its own upstream");
    assert.equal(lastKeyB, "other-provider-key", "routed trial swaps in its own real key");
  } finally {
    await gateway.stop();
  }
});

test("spec: upstreams must be URLs; keysFrom must be env var NAMES, never values", () => {
  const base = {
    name: "x",
    fixture: { repo: "r", ref: "m" },
    task: "t",
    arms: { a: { cmd: "c" } },
    baseline: "a",
    oracle: { cmd: ["true"] },
    k: 1,
    trialTimeoutMs: 1000,
  };
  const good = validateSpec({
    ...base,
    arms: { a: { cmd: "c", upstreams: { openai: "http://127.0.0.1:11434" }, keysFrom: { openai: "TOGETHER_API_KEY" } } },
  });
  assert.equal(good.arms.a!.upstreams!.openai, "http://127.0.0.1:11434");
  assert.equal(good.arms.a!.keysFrom!.openai, "TOGETHER_API_KEY");

  assert.throws(
    () => validateSpec({ ...base, arms: { a: { cmd: "c", upstreams: { openai: "localhost:11434" } } } }),
    SpecError,
  );
  assert.throws(
    () => validateSpec({ ...base, arms: { a: { cmd: "c", upstreams: { ollama: "http://x" } } } }),
    /providers are/,
  );
  assert.throws(
    () => validateSpec({ ...base, arms: { a: { cmd: "c", keysFrom: { openai: "sk-real-key-oops" } } } }),
    /environment variable NAME/,
  );
});

test("codex template is API-key mode only, with a generated gateway-routed config", () => {
  const api = ARM_TEMPLATES["codex-cli"]!.build({ model: "gpt-5-codex" });
  // Isolated CODEX_HOME with a config that routes calls through the gateway
  // in the wire format the gateway meters.
  assert.match(api.cmd, /H="\$\(mktemp -d\)"/);
  assert.match(api.cmd, /base_url = \\"\$OPENAI_BASE_URL\\"/);
  assert.match(api.cmd, /wire_api = "chat"/);
  assert.match(api.cmd, /CODEX_HOME="\$H" codex exec --full-auto --skip-git-repo-check "\$PLZEBO_TASK"/);
  assert.match(api.cmd, /-m gpt-5-codex/);
  assert.notEqual(api.auth, "passthrough");
  assert.throws(() => ARM_TEMPLATES["codex-cli"]!.build({ model: "bad model" }), /invalid model/);

  // Calibration 2026-07-29: subscription-authed codex bypasses the gateway
  // entirely (zero metered calls); it must not exist as a template.
  assert.equal(ARM_TEMPLATES["codex-subscription"], undefined);
});

test("mcp measure_extend: verify-gated two-phase extension of a real receipt", async () => {
  const spec: RunSpec = {
    name: "ship-extend",
    fixture: { repo: fixtureRepo, ref: "main" },
    task: "Make the failing check pass.",
    arms: { fixer: { cmd: `node ${join(stubDir, "arm.mjs")}` }, slacker: { cmd: `node ${join(stubDir, "arm.mjs")}` } },
    baseline: "slacker",
    oracle: { cmd: ["sh", "tests/check.sh"] },
    k: 1,
    trialTimeoutMs: 30000,
    budgetUsd: 5,
  };
  const pilot = await runExperiment(spec, {
    gatewayOptions: { upstreams: { anthropic: urlA, openai: urlA }, keys: { anthropic: "k" } },
    receiptRoot: join(workRoot, "runs"),
  });

  const jobs = new MeasureJobs({
    receiptRoot: join(workRoot, "runs"),
    jobRoot: join(workRoot, "jobs"),
    gatewayOptions: { upstreams: { anthropic: urlA, openai: urlA }, keys: { anthropic: "k" } },
  });

  // Doctored base: refused at phase 1, before any token could move.
  const doctored: Receipt = JSON.parse(JSON.stringify(pilot.receipt));
  doctored.trials[0]!.pass = !doctored.trials[0]!.pass;
  const doctoredPath = join(workRoot, "doctored.json");
  await writeFile(doctoredPath, JSON.stringify(doctored));
  await assert.rejects(
    jobs.startExtend({ receipt_path: doctoredPath, to_k: 2, budget_usd: 5 }),
    /does not reproduce/,
  );

  // Clean base: estimate + confirm token, then the added pair runs.
  const started = await jobs.startExtend({ receipt_path: pilot.path, to_k: 2, budget_usd: 5 });
  assert.equal(started.status, "awaiting_confirm");
  assert.match(started.estimate_text, /K=1 -> 2/);
  const confirmed = await handleRpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "measure_extend", arguments: { job_id: started.job_id, confirm_token: started.confirm_token } },
    },
    jobs,
  );
  assert.equal(JSON.parse((confirmed!.result as any).content[0].text).status, "running");
  await jobs.settle(started.job_id);

  const result = await jobs.result(started.job_id);
  const receipt = JSON.parse(JSON.stringify(result)) as { receipt_path: string };
  const extended = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(receipt.receipt_path, "utf8"))) as Receipt;
  assert.equal(extended.trials.length, 4);
  assert.equal(extended.extension!.pilotK, 1);
  assert.equal(extended.extension!.finalK, 2);
  await assert.rejects(jobs.startExtend({ receipt_path: receipt.receipt_path, to_k: 3, budget_usd: 5 }), /extended only once/);
});
