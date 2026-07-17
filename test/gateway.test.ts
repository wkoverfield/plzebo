/**
 * Gateway invariants proven against a mock upstream, zero real tokens:
 * placebo-key swap, trial-token scoping, model rewrite + clamp, cache-strip,
 * Anthropic and OpenAI streaming usage capture (chunks split mid-line on
 * purpose), usage-frame suppression, and the budget kill switch.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Gateway } from "../src/gateway.ts";

interface SeenRequest {
  path: string;
  auth: string | undefined;
  body: Record<string, any>;
}

const seen: SeenRequest[] = [];
let upstreamServer: http.Server;
let upstreamUrl = "";
let gateway: Gateway;

/** Write an SSE body in chunks deliberately split at awkward byte offsets. */
function writeSseInSplits(res: http.ServerResponse, events: string[]): void {
  const full = events.join("");
  res.writeHead(200, { "content-type": "text/event-stream" });
  let i = 0;
  const step = 7; // prime-ish stride to split lines mid-token
  const tick = () => {
    if (i >= full.length) {
      res.end();
      return;
    }
    res.write(full.slice(i, i + step));
    i += step;
    setImmediate(tick);
  };
  tick();
}

before(async () => {
  upstreamServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    seen.push({
      path: req.url ?? "",
      auth: (req.headers["x-api-key"] as string) ?? req.headers.authorization,
      body,
    });

    if (req.url === "/v1/messages" && !body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model,
          content: [{ type: "text", text: "ok" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 100,
          },
        }),
      );
      return;
    }
    if (req.url === "/v1/messages" && body.stream) {
      writeSseInSplits(res, [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { model: body.model, usage: { input_tokens: 800, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { text: "hel" } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 42 } })}\n\n`,
      ]);
      return;
    }
    if (req.url === "/v1/chat/completions" && body.stream) {
      const events = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: null })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "!" } }], usage: null })}\n\n`,
      ];
      if (body.stream_options?.include_usage) {
        events.push(
          `data: ${JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 600, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 100 } },
          })}\n\n`,
        );
      }
      events.push("data: [DONE]\n\n");
      writeSseInSplits(res, events);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

  gateway = new Gateway({
    upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
    keys: { anthropic: "sk-real-anthropic", openai: "sk-real-openai" },
    budgetUsd: 10,
  });
  await gateway.start();
});

after(async () => {
  await gateway.stop();
  await new Promise<void>((r) => upstreamServer.close(() => r()));
});

test("meters an anthropic call, swaps keys, prices cache tokens distinctly", async () => {
  const trial = gateway.registerTrial({ arm: "a" });
  const res = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", max_tokens: 100, messages: [] }),
  });
  assert.equal(res.status, 200);
  const tree = gateway.endTrial(trial.token);
  assert.equal(tree.nodes.length, 1);
  // 1000 in * $10/M + 500 out * $20/M + 2000 cacheRead * $1/M + 100 cacheWrite * $12.5/M
  const expected = (1000 * 10 + 500 * 20 + 2000 * 1 + 100 * 12.5) / 1e6;
  assert.ok(Math.abs(tree.totalUsd - expected) < 1e-9);
  assert.equal(tree.totalTokens, 1000 + 500 + 2000 + 100);
  const upstreamCall = seen.at(-1)!;
  assert.equal(upstreamCall.auth, "sk-real-anthropic", "real key swapped in upstream");
});

test("rejects any credential that is not the trial's placebo key", async () => {
  const trial = gateway.registerTrial({ arm: "a" });
  const res = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": "sk-real-anthropic-leaked", "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", messages: [] }),
  });
  assert.equal(res.status, 401);
  const body = (await res.json()) as any;
  assert.equal(body.error.type, "bad_placebo_key");
});

test("rejects unknown and ended trial tokens", async () => {
  const bad = await fetch(`http://127.0.0.1:${gateway.port}/t/deadbeef00000000/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": "sk-placebo-deadbeef00000000" },
    body: "{}",
  });
  assert.equal(bad.status, 401);
  const trial = gateway.registerTrial({ arm: "a" });
  gateway.endTrial(trial.token);
  const after = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey },
    body: JSON.stringify({ model: "mock-large", messages: [] }),
  });
  assert.equal(after.status, 401);
});

test("rewrites models per arm, clamps max_tokens, records both identities", async () => {
  const trial = gateway.registerTrial({
    arm: "mixed",
    rewrite: { "claude-opus-*": "mock-small" },
  });
  await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-4-8", max_tokens: 99999, messages: [] }),
  });
  const upstreamCall = seen.at(-1)!;
  assert.equal(upstreamCall.body.model, "mock-small", "upstream sees the rewritten model");
  assert.equal(upstreamCall.body.max_tokens, 1000, "clamped to the target model's cap");
  const calls = gateway.callsFor(trial.token);
  assert.equal(calls[0]!.requestedModel, "claude-opus-4-8");
  assert.equal(calls[0]!.model, "mock-small");
  gateway.endTrial(trial.token);
});

test("strips cache_control in cold mode so no arm warms provider caches", async () => {
  const trial = gateway.registerTrial({ arm: "a", cacheMode: "cold" });
  await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({
      model: "mock-large",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
    }),
  });
  const upstreamCall = seen.at(-1)!;
  assert.equal(JSON.stringify(upstreamCall.body).includes("cache_control"), false);
  gateway.endTrial(trial.token);
});

test("captures anthropic streaming usage across split chunks, cumulative not summed", async () => {
  const trial = gateway.registerTrial({ arm: "a" });
  const res = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", stream: true, messages: [] }),
  });
  const text = await res.text();
  assert.ok(text.includes("content_block_delta"), "content forwarded to client");
  const tree = gateway.endTrial(trial.token);
  const call = gateway.callsFor(trial.token)[0]!;
  assert.equal(call.inputTokens, 800);
  assert.equal(call.outputTokens, 42, "last cumulative value, not 3+42");
  assert.equal(call.usageSource, "reported");
  assert.ok(tree.totalUsd > 0);
});

test("injects include_usage for openai streams and eats the frame the client never asked for", async () => {
  const trial = gateway.registerTrial({ arm: "a" });
  const res = await fetch(`${trial.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${trial.placeboKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", stream: true, messages: [] }),
  });
  const text = await res.text();
  const upstreamCall = seen.at(-1)!;
  assert.equal(upstreamCall.body.stream_options.include_usage, true, "injected upstream");
  assert.ok(!text.includes('"prompt_tokens"'), "usage frame suppressed for the client");
  assert.ok(text.includes("[DONE]"), "stream terminator still forwarded");
  const call = gateway.callsFor(trial.token)[0]!;
  assert.equal(call.inputTokens, 500, "prompt minus cached");
  assert.equal(call.cacheReadTokens, 100);
  assert.equal(call.outputTokens, 60);
  gateway.endTrial(trial.token);
});

test("forwards the usage frame untouched when the client asked for it", async () => {
  const trial = gateway.registerTrial({ arm: "a" });
  const res = await fetch(`${trial.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${trial.placeboKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", stream: true, stream_options: { include_usage: true }, messages: [] }),
  });
  const text = await res.text();
  assert.ok(text.includes('"prompt_tokens"'), "client opted in, frame passes through");
  gateway.endTrial(trial.token);
});

test("budget kill switch returns 402 once metered spend crosses the cap", async () => {
  const tight = new Gateway({
    upstreams: { anthropic: upstreamUrl, openai: upstreamUrl },
    keys: { anthropic: "sk-real-anthropic" },
    budgetUsd: 0.00001,
  });
  await tight.start();
  const trial = tight.registerTrial({ arm: "a" });
  const first = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", messages: [] }),
  });
  assert.equal(first.status, 200, "first call passes, spend not yet known");
  const second = await fetch(`${trial.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": trial.placeboKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-large", messages: [] }),
  });
  assert.equal(second.status, 402);
  const body = (await second.json()) as any;
  assert.equal(body.error.type, "budget_exceeded");
  await tight.stop();
});
