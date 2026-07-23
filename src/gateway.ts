/**
 * The metering gateway: a local HTTP proxy every model call in a trial must
 * transit. It is the enforcement point for four invariants:
 *
 * 1. PLACEBO KEYS - the loop under test only ever holds `sk-placebo-<token>`;
 *    the gateway swaps in the real provider key on forward. A call that
 *    bypasses the gateway therefore fails loudly at the provider (401)
 *    instead of silently billing unmetered, and a real key arriving here is
 *    rejected as a leak.
 * 2. TRIAL IDENTITY IN THE URL - `/t/<token>/...` scopes every request to a
 *    registered trial; stragglers from a finished trial can't poison the
 *    next one.
 * 3. MODEL REWRITE - per-arm rules ("claude-opus-*" -> "claude-haiku-4-5")
 *    substitute models with zero loop changes; `max_tokens` is clamped to
 *    the target's cap; both requested and resolved models are recorded.
 * 4. HONEST USAGE - tokens come from provider-reported usage wherever it
 *    lives (Anthropic: message_start + cumulative message_delta; OpenAI:
 *    injected stream_options.include_usage, final chunk eaten unless the
 *    client asked for it). On client abort the upstream is drained so the
 *    billed usage is still captured. `cache_control` is stripped in cold
 *    cache mode (per-trial prompt nonces are the runner's job).
 *
 * Budget enforcement lives here too: once metered spend crosses budgetUsd,
 * further calls get 402 rather than more of the user's money.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import type { CostNode, CostTree } from "./types.ts";
import { DEFAULT_PRICING, priceUsage, findPrice, type PricingTable, type UsageCounts } from "./pricing.ts";

export interface GatewayOptions {
  upstreams: { anthropic: string; openai: string };
  keys: { anthropic?: string; openai?: string };
  pricing?: PricingTable;
  budgetUsd?: number;
}

export interface TrialConfig {
  arm: string;
  /** Rewrite rules: pattern ("claude-opus-*" or exact) -> concrete model. */
  rewrite?: Record<string, string>;
  cacheMode?: "cold" | "passthrough";
  /**
   * Per-trial provider overrides: route this trial's calls to different
   * upstreams (an OpenAI-compatible local model, another vendor) and/or
   * swap in different real keys than the gateway defaults. This is what
   * lets one experiment hold arms on different providers.
   */
  upstreams?: Partial<{ anthropic: string; openai: string }>;
  keys?: Partial<{ anthropic: string; openai: string }>;
  /**
   * "placebo" (default): the arm holds only a placebo key; the gateway swaps
   * in the real provider key on forward. "passthrough": the arm authenticates
   * with its own credential (subscription OAuth, e.g. a logged-in Claude
   * Code) and the gateway forwards it untouched. Metering, rewrite, and
   * budget behave identically; USD on passthrough arms is imputed at
   * pricing-table rates (marginal cost to a subscription is $0; tokens stay
   * the ground truth). Passthrough trades away the fail-loud bypass
   * guarantee: the arm's credential also works against the provider
   * directly, so coverage rests on the base-URL redirect plus the
   * zero-metered-calls guard.
   */
  auth?: "placebo" | "passthrough";
}

export interface RegisteredTrial {
  token: string;
  placeboKey: string;
  baseUrl: string;
}

interface MeteredCall extends CostNode {
  requestedModel: string;
  status: number;
  usageSource: "reported" | "estimated" | "absent";
  cacheReadTokens: number;
  cacheWriteTokens: number;
  startedAt: number;
  endedAt: number;
}

interface TrialState {
  config: TrialConfig;
  calls: MeteredCall[];
  active: boolean;
}

const MAX_BODY = 20 * 1024 * 1024;

function matchRewrite(rules: Record<string, string> | undefined, model: string): string | null {
  if (!rules) return null;
  const exact = rules[model];
  if (exact) return exact;
  for (const [pattern, target] of Object.entries(rules)) {
    if (pattern.endsWith("*") && model.startsWith(pattern.slice(0, -1))) return target;
  }
  return null;
}

/** Recursively drop `cache_control` so no arm can warm or read provider caches. */
function stripCacheControl(value: unknown): void {
  if (Array.isArray(value)) {
    for (const v of value) stripCacheControl(v);
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    delete obj["cache_control"];
    for (const v of Object.values(obj)) stripCacheControl(v);
  }
}

/**
 * Incremental SSE scanner: feed chunks, get back complete lines (with their
 * terminators) so the proxy can forward or suppress per-line, plus the parsed
 * `data:` payload when the line carries one. Partial lines are held until
 * their newline arrives.
 */
class SseScanner {
  private buf = "";
  feed(chunk: string): Array<{ raw: string; payload: string | null }> {
    this.buf += chunk;
    const out: Array<{ raw: string; payload: string | null }> = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, idx + 1);
      this.buf = this.buf.slice(idx + 1);
      const line = raw.replace(/\r?\n$/, "");
      out.push({
        raw,
        payload: line.startsWith("data:") ? line.slice(5).trim() : null,
      });
    }
    return out;
  }
}

export class Gateway {
  private server: http.Server | null = null;
  private trials = new Map<string, TrialState>();
  private opts: GatewayOptions;
  private pricing: PricingTable;
  private spentUsd = 0;
  port = 0;

  constructor(opts: GatewayOptions) {
    this.opts = opts;
    this.pricing = opts.pricing ?? DEFAULT_PRICING;
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "gateway_error", message: String(err) } }));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server!.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
  }

  get totalSpendUsd(): number {
    return this.spentUsd;
  }

  registerTrial(config: TrialConfig): RegisteredTrial {
    const token = randomBytes(8).toString("hex");
    this.trials.set(token, { config, calls: [], active: true });
    return {
      token,
      placeboKey: `sk-placebo-${token}`,
      baseUrl: `http://127.0.0.1:${this.port}/t/${token}`,
    };
  }

  /** Close out a trial and return its summed cost-tree. */
  endTrial(token: string): CostTree {
    const state = this.trials.get(token);
    if (!state) throw new Error(`unknown trial token: ${token}`);
    state.active = false;
    const nodes: CostNode[] = state.calls.map((c) => ({
      role: c.role,
      model: c.model,
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      cacheReadTokens: c.cacheReadTokens,
      cacheWriteTokens: c.cacheWriteTokens,
      status: c.status,
      usageSource: c.usageSource,
      usd: c.usd,
    }));
    return {
      nodes,
      totalUsd: nodes.reduce((a, n) => a + n.usd, 0),
      totalTokens: state.calls.reduce(
        (a, c) => a + c.inputTokens + c.outputTokens + c.cacheReadTokens + c.cacheWriteTokens,
        0,
      ),
    };
  }

  callsFor(token: string): MeteredCall[] {
    return this.trials.get(token)?.calls ?? [];
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "";
    const m = /^\/t\/([0-9a-f]+)(\/.*)$/.exec(url);
    if (!m) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found", message: "expected /t/<trial-token>/..." } }));
      return;
    }
    const [, token, path] = m as unknown as [string, string, string];
    const state = this.trials.get(token);
    if (!state || !state.active) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "unknown_trial", message: "trial token not registered or already ended" } }));
      return;
    }

    const placeboKey = `sk-placebo-${token}`;
    const provider: "anthropic" | "openai" = path.startsWith("/v1/messages") ? "anthropic" : "openai";
    const authMode = state.config.auth ?? "placebo";
    const presentedApiKey = req.headers["x-api-key"] as string | undefined;
    const presentedBearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || undefined;
    if (authMode === "placebo") {
      // Placebo-key enforcement: the only credential this gateway accepts for
      // the trial is its own issued key; anything else is a leak or a stray.
      const presented = provider === "anthropic" ? presentedApiKey : presentedBearer;
      if (presented !== placeboKey) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "bad_placebo_key", message: "request must authenticate with this trial's placebo key" } }));
        return;
      }
    } else {
      // Passthrough: the arm must present its OWN credential; a placebo key
      // arriving here is a misconfigured arm, not a meterable call.
      const any = presentedApiKey ?? presentedBearer;
      if (!any) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "missing_credential", message: "passthrough trial requires the arm's own credential" } }));
        return;
      }
      if (any.startsWith("sk-placebo-")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "placebo_key_in_passthrough", message: "passthrough trial got a placebo key; the arm has no real credential" } }));
        return;
      }
    }

    if (this.opts.budgetUsd !== undefined && this.spentUsd >= this.opts.budgetUsd) {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "budget_exceeded", message: `metered spend reached budget ($${this.opts.budgetUsd})` } }));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    let body: Record<string, unknown> | null = null;
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    } catch {
      body = null; // non-JSON bodies pass through untouched
    }

    const requestedModel = typeof body?.model === "string" ? (body.model as string) : "";
    const resolved = matchRewrite(state.config.rewrite, requestedModel) ?? requestedModel;
    let clientWantsUsage = false;
    let injectedUsage = false;

    if (body) {
      body.model = resolved;
      if ((state.config.cacheMode ?? "cold") === "cold") stripCacheControl(body);
      const cap = findPrice(this.pricing, resolved)?.maxOutput;
      if (cap && typeof body.max_tokens === "number" && body.max_tokens > cap) {
        body.max_tokens = cap;
      }
      if (provider === "openai" && body.stream === true) {
        const so = (body.stream_options ?? {}) as Record<string, unknown>;
        clientWantsUsage = so.include_usage === true;
        if (!clientWantsUsage) {
          so.include_usage = true;
          body.stream_options = so;
          injectedUsage = true;
        }
      }
    }

    const upstreamBase =
      state.config.upstreams?.[provider] ??
      (provider === "anthropic" ? this.opts.upstreams.anthropic : this.opts.upstreams.openai);
    const realKey =
      state.config.keys?.[provider] ??
      (provider === "anthropic" ? this.opts.keys.anthropic : this.opts.keys.openai);
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && !["host", "content-length", "x-api-key", "authorization", "accept-encoding"].includes(k)) {
        headers[k] = v;
      }
    }
    if (authMode === "passthrough") {
      // Forward the arm's credential exactly as presented (subscription
      // OAuth arrives as an Authorization bearer, API keys as x-api-key).
      if (typeof req.headers["x-api-key"] === "string") headers["x-api-key"] = req.headers["x-api-key"];
      if (typeof req.headers.authorization === "string") headers.authorization = req.headers.authorization;
    } else if (provider === "anthropic") {
      headers["x-api-key"] = realKey ?? "";
    } else {
      headers.authorization = `Bearer ${realKey ?? ""}`;
    }
    const outBody = body ? JSON.stringify(body) : rawBody;
    if (outBody) headers["content-type"] = "application/json";

    const startedAt = Date.now();
    const upstream = await fetch(`${upstreamBase}${path}`, {
      method: req.method ?? "POST",
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : outBody,
    });

    const usage: UsageCounts = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let usageSource: MeteredCall["usageSource"] = "absent";
    const isStream = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");

    const record = () => {
      if (!requestedModel) return; // non-model calls (count_tokens etc.) pass unmetered
      const usd = priceUsage(this.pricing, resolved, usage) ?? 0;
      this.spentUsd += usd;
      state.calls.push({
        role: requestedModel,
        model: resolved,
        requestedModel,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        usd,
        status: upstream.status,
        usageSource,
        startedAt,
        endedAt: Date.now(),
      });
    };

    if (!isStream) {
      const text = await upstream.text();
      try {
        const json = JSON.parse(text) as Record<string, any>;
        const u = json.usage;
        if (u) {
          usageSource = "reported";
          if (provider === "anthropic") {
            usage.inputTokens = u.input_tokens ?? 0;
            usage.outputTokens = u.output_tokens ?? 0;
            usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
            usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
          } else {
            const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
            usage.inputTokens = (u.prompt_tokens ?? 0) - cached;
            usage.outputTokens = u.completion_tokens ?? 0;
            usage.cacheReadTokens = cached;
          }
        }
      } catch {
        /* non-JSON upstream response: pass through, usage stays absent */
      }
      record();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(text);
      return;
    }

    // Streaming: forward chunks while scanning for usage. On client abort we
    // keep draining upstream so billed usage is still captured.
    res.writeHead(upstream.status, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    let clientOpen = true;
    res.on("close", () => {
      clientOpen = false;
    });
    const scanner = new SseScanner();
    const decoder = new TextDecoder();
    const reader = upstream.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const textChunk = decoder.decode(value, { stream: true });
      for (const { raw, payload } of scanner.feed(textChunk)) {
        let forward = true;
        if (payload !== null && payload !== "[DONE]") {
          try {
            const evt = JSON.parse(payload) as Record<string, any>;
            if (provider === "anthropic") {
              if (evt.type === "message_start" && evt.message?.usage) {
                const u = evt.message.usage;
                usage.inputTokens = u.input_tokens ?? 0;
                usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
                usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
                usageSource = "reported";
              } else if (evt.type === "message_delta" && evt.usage) {
                // Cumulative totals: always take the latest value, never sum.
                usage.outputTokens = evt.usage.output_tokens ?? usage.outputTokens;
                usageSource = "reported";
              }
            } else if (evt.usage) {
              const u = evt.usage;
              const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
              usage.inputTokens = (u.prompt_tokens ?? 0) - cached;
              usage.outputTokens = u.completion_tokens ?? 0;
              usage.cacheReadTokens = cached;
              usageSource = "reported";
              // The usage-bearing frame (empty choices) exists because we
              // injected the option; a client that never asked must not see
              // a chunk shape it can't handle.
              if (injectedUsage && Array.isArray(evt.choices) && evt.choices.length === 0) {
                forward = false;
              }
            }
          } catch {
            /* keep-alives and partial frames are not ours to judge */
          }
        }
        if (clientOpen && forward) res.write(raw);
      }
    }
    record();
    if (clientOpen) res.end();
  }
}
