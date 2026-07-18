/**
 * Passthrough (own-credential) auth, zero real tokens: the gateway must
 * forward the arm's credential untouched and never leak a real provider key
 * into a passthrough trial; the runner must withhold placebo keys from
 * passthrough arms (a client preferring env keys over its login would 401
 * upstream); receipts must disclose the imputed-pricing regime; and the CLI
 * must allow keyless runs when every arm brings its own credential.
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
import { runExperiment, type RunSpec } from "../src/runner.ts";
import { cliMain } from "../src/cli.ts";
import { validateSpec, SpecError } from "../src/spec.ts";
import { ARM_TEMPLATES } from "../src/templates.ts";

const run = promisify(execFile);

let upstreamServer: http.Server;
let upstreamUrl = "";
let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
let fixtureRepo = "";
let stubDir = "";
let workRoot = "";

/** Stub subscription client: authenticates with a bearer token, no x-api-key. */
const STUB_SUBSCRIPTION_ARM = `
const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
  method: "POST",
  headers: { "authorization": "Bearer fake-oauth-token", "content-type": "application/json" },
  body: JSON.stringify({ model: "mock-large", max_tokens: 50, messages: [] }),
});
if (res.status !== 200) { console.error("gateway refused", res.status); process.exit(1); }
if (process.env.ANTHROPIC_API_KEY) { console.error("placebo key leaked into passthrough arm"); process.exit(1); }
const fs = await import("node:fs/promises");
if (process.env.PLZEBO_ARM === "fixer") await fs.writeFile("src/answer.txt", "right\\n");
`;

before(async () => {
  upstreamServer = http.createServer(async (req, res) => {
    lastUpstreamHeaders = req.headers;
    for await (const _ of req) void _;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
    );
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-pt-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await run("git", ["-C", fixtureRepo, "config", "user.email", "fixture@plzebo.test"]);
  await run("git", ["-C", fixtureRepo, "config", "user.name", "fixture"]);
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(join(fixtureRepo, "tests", "check.sh"), '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n');
  await run("git", ["-C", fixtureRepo, "add", "-A"]);
  await run("git", ["-C", fixtureRepo, "commit", "-q", "-m", "seed: failing fixture"]);

  stubDir = await mkdtemp(join(tmpdir(), "plzebo-pt-stub-"));
  await writeFile(join(stubDir, "arm.mjs"), STUB_SUBSCRIPTION_ARM);
  workRoot = await mkdtemp(join(tmpdir(), "plzebo-pt-work-"));
});

after(async () => {
  await new Promise<void>((r) => upstreamServer.close(() => r()));
  for (const dir of [fixtureRepo, stubDir, workRoot]) await rm(dir, { recursive: true, force: true });
});

test("gateway passthrough: forwards the arm's bearer untouched, meters usage, rejects placebo keys", async () => {
  const gateway = new Gateway({
    upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
    keys: { anthropic: "real-api-key-must-not-leak" },
  });
  await gateway.start();
  try {
    const reg = gateway.registerTrial({ arm: "sub", auth: "passthrough" });

    // No credential at all: refused.
    const bare = await fetch(`${reg.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-large", messages: [] }),
    });
    assert.equal(bare.status, 401);

    // A placebo key in a passthrough trial is a misconfigured arm: refused.
    const placebo = await fetch(`${reg.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": reg.placeboKey, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-large", messages: [] }),
    });
    assert.equal(placebo.status, 401);

    // The arm's own bearer goes through untouched; the real key stays home.
    const ok = await fetch(`${reg.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { authorization: "Bearer my-oauth-token", "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-large", max_tokens: 50, messages: [] }),
    });
    assert.equal(ok.status, 200);
    assert.equal(lastUpstreamHeaders.authorization, "Bearer my-oauth-token");
    assert.equal(lastUpstreamHeaders["x-api-key"], undefined);

    const tree = gateway.endTrial(reg.token);
    assert.equal(tree.nodes.length, 1);
    assert.ok(tree.totalUsd > 0, "usage is metered and priced (imputed)");
  } finally {
    await gateway.stop();
  }
});

test("runner + cli: keyless passthrough run completes and the receipt discloses imputed pricing", async () => {
  const specPath = join(workRoot, "sub-spec.yaml");
  await writeFile(
    specPath,
    `
name: sub-e2e
fixture:
  repo: ${fixtureRepo}
  ref: main
task: "Make the failing check pass."
arms:
  fixer:
    cmd: node ${join(stubDir, "arm.mjs")}
    auth: passthrough
  slacker:
    cmd: node ${join(stubDir, "arm.mjs")}
    auth: passthrough
baseline: slacker
oracle:
  cmd: [sh, tests/check.sh]
k: 1
trialTimeoutMs: 30000
budgetUsd: 5
`,
  );
  const out: string[] = [];
  const err: string[] = [];
  const code = await cliMain(["run", specPath, "--receipt-root", join(workRoot, "runs"), "--json"], {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    // No ANTHROPIC_API_KEY / OPENAI_API_KEY anywhere: subscription-only run.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PLZEBO_ANTHROPIC_UPSTREAM: upstreamUrl, PLZEBO_OPENAI_UPSTREAM: upstreamUrl },
    cwd: workRoot,
  });
  assert.equal(code, 0, err.join("\n") + out.join("\n"));
  const payload = JSON.parse(out.find((s) => s.trimStart().startsWith("{"))!);
  const receipt = payload.receipt;
  assert.match(receipt.policy.auth, /passthrough .* fixer, slacker/);
  assert.match(receipt.estimand, /imputed at pricing-table rates/);
  assert.equal(receipt.trials.length, 2);
  assert.ok(receipt.totalSpendUsd > 0);
});

test("cli still demands keys when any arm uses placebo auth", async () => {
  const specPath = join(workRoot, "mixed-spec.yaml");
  await writeFile(
    specPath,
    `
name: mixed
fixture:
  repo: ${fixtureRepo}
  ref: main
task: "t"
arms:
  a:
    cmd: node ${join(stubDir, "arm.mjs")}
    auth: passthrough
  b:
    cmd: node ${join(stubDir, "arm.mjs")}
baseline: b
oracle:
  cmd: [sh, tests/check.sh]
k: 1
trialTimeoutMs: 30000
budgetUsd: 5
`,
  );
  const err: string[] = [];
  const code = await cliMain(["run", specPath], {
    out: () => {},
    err: (s) => err.push(s),
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    cwd: workRoot,
  });
  assert.equal(code, 2);
  assert.match(err.join("\n"), /no provider keys found/);
});

test("spec + templates: auth is validated; claude-subscription builds a passthrough arm", () => {
  assert.throws(
    () =>
      validateSpec({
        name: "x",
        fixture: { repo: "r", ref: "m" },
        task: "t",
        arms: { a: { cmd: "c", auth: "subscription" } },
        baseline: "a",
        oracle: { cmd: ["true"] },
        k: 1,
        trialTimeoutMs: 1000,
      }),
    SpecError,
  );

  const arm = ARM_TEMPLATES["claude-subscription"]!.build({ model: "claude-sonnet-5" });
  assert.equal(arm.auth, "passthrough");
  assert.match(arm.cmd, /--model claude-sonnet-5/);
  assert.ok(!arm.cmd.includes("CLAUDE_CONFIG_DIR"), "subscription arm must keep the user's login reachable");
  assert.match(
    arm.cmd,
    /--strict-mcp-config --mcp-config '\{"mcpServers":\{\}\}'/,
    "user MCP servers are a cost confound and must not load into arms",
  );
  assert.throws(() => ARM_TEMPLATES["claude-subscription"]!.build({ model: "bad model" }), /invalid model/);
});
