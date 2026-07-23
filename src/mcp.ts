/**
 * MCP server: measure_start / measure_status / measure_result over stdio
 * (newline-delimited JSON-RPC 2.0, the MCP stdio transport). Hand-rolled so
 * the tool keeps zero runtime dependencies; only the small protocol surface
 * these three tools need is implemented.
 *
 * Tool-level failures (bad args, unknown job, unconfirmed budget) are
 * returned as tool results with isError, per MCP convention, so the calling
 * agent sees the message; JSON-RPC errors are reserved for protocol misuse.
 */

import { createInterface } from "node:readline";
import { join } from "node:path";
import { MeasureJobs, JobError } from "./jobs.ts";
import { ARM_TEMPLATES, ORACLE_TEMPLATES } from "./templates.ts";
import { PLZEBO_VERSION } from "./runner.ts";

const PROTOCOL_VERSION = "2025-06-18";

const START_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "run name; names the receipt directory" },
    fixture: {
      type: "object",
      properties: { repo: { type: "string" }, ref: { type: "string" } },
      required: ["repo", "ref"],
    },
    task: { type: "string", description: "the task given to every arm (a per-trial nonce is added automatically)" },
    arms: {
      type: "object",
      description: `arm name -> {template, params}. Templates only; raw shell arms are CLI-only. Available: ${Object.keys(ARM_TEMPLATES).join(", ")}`,
      additionalProperties: {
        type: "object",
        properties: { template: { type: "string" }, params: { type: "object" } },
        required: ["template"],
      },
    },
    baseline: { type: "string" },
    oracle: {
      type: "object",
      description: `oracle template id. Available: ${Object.keys(ORACLE_TEMPLATES).join(", ")}`,
      properties: {
        template: { type: "string" },
        protected_paths: { type: "array", items: { type: "string" } },
        timeout_ms: { type: "number" },
      },
      required: ["template"],
    },
    k: { type: "integer", minimum: 1, description: "paired trials per arm" },
    trial_timeout_ms: { type: "number" },
    budget_usd: {
      type: "number",
      description: "MANDATORY. Hard spend ceiling enforced at the metering gateway.",
    },
    equivalence_margin: { type: "number" },
    seed: { type: "number" },
    job_id: { type: "string", description: "with confirm_token: launch a previously estimated job" },
    confirm_token: { type: "string", description: "one-time token from the estimate phase" },
  },
} as const;

const TOOLS = [
  {
    name: "measure_start",
    description:
      "Start a plzebo measurement. First call (spec, no confirm_token): validates, returns a cost " +
      "estimate and a one-time confirm token, spends nothing. Second call ({job_id, confirm_token}): " +
      "launches the trials in the background, spending real tokens up to budget_usd.",
    inputSchema: START_SCHEMA,
  },
  {
    name: "measure_extend",
    description:
      "Extend a completed measurement to a larger K, reusing its trials. First call ({receipt_path, to_k, budget_usd}): " +
      "verifies the base receipt, returns an estimate and a one-time confirm token, spends nothing. Second call " +
      "({job_id, confirm_token}): runs the added trials. A receipt may be extended only once; the interim look is disclosed.",
    inputSchema: {
      type: "object",
      properties: {
        receipt_path: { type: "string", description: "path to the completed run's receipt.json" },
        to_k: { type: "integer", description: "final total K (must exceed the base run's k)" },
        budget_usd: { type: "number", description: "caps the ADDED spend at the gateway; defaults to the base spec's budget" },
        job_id: { type: "string", description: "with confirm_token: launch a previously estimated extension" },
        confirm_token: { type: "string" },
      },
    },
  },
  {
    name: "measure_status",
    description: "Progress of a measure job: state, trials done, metered spend. Pass cancel:true to cancel (a trial in flight completes first).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string" },
        cancel: { type: "boolean" },
      },
      required: ["job_id"],
    },
  },
  {
    name: "measure_result",
    description: "Final verdict of a completed measure job: receipt path, per-arm summaries, comparisons with CIs and do-not-claim lists.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
    },
  },
];

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

function toolText(value: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    isError,
  };
}

export async function handleRpc(msg: RpcMessage, jobs: MeasureJobs): Promise<Record<string, unknown> | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0" as const, id: msg.id ?? null, result });
  const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0" as const, id: msg.id ?? null, error: { code, message } });

  if (msg.method?.startsWith("notifications/")) return null;
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "plzebo", version: PLZEBO_VERSION },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        switch (name) {
          case "measure_start": {
            if (typeof args.job_id === "string" || typeof args.confirm_token === "string") {
              if (typeof args.job_id !== "string" || typeof args.confirm_token !== "string") {
                throw new JobError(`confirming requires both job_id and confirm_token`);
              }
              return reply(toolText(jobs.confirm(args.job_id, args.confirm_token)));
            }
            return reply(toolText(await jobs.start(args)));
          }
          case "measure_extend": {
            if (typeof args.job_id === "string" || typeof args.confirm_token === "string") {
              if (typeof args.job_id !== "string" || typeof args.confirm_token !== "string") {
                throw new JobError(`confirming requires both job_id and confirm_token`);
              }
              return reply(toolText(jobs.confirm(args.job_id, args.confirm_token)));
            }
            return reply(toolText(await jobs.startExtend(args)));
          }
          case "measure_status": {
            if (typeof args.job_id !== "string") throw new JobError(`job_id is required`);
            return reply(toolText(await jobs.status(args.job_id, { cancel: args.cancel === true })));
          }
          case "measure_result": {
            if (typeof args.job_id !== "string") throw new JobError(`job_id is required`);
            return reply(toolText(await jobs.result(args.job_id)));
          }
          default:
            return rpcError(-32602, `unknown tool: ${String(name)}`);
        }
      } catch (err) {
        if (err instanceof JobError) return reply(toolText(err.message, true));
        return reply(toolText(`internal error: ${err instanceof Error ? err.message : String(err)}`, true));
      }
    }
    default:
      return rpcError(-32601, `method not found: ${msg.method}`);
  }
}

export function serveStdio(jobs: MeasureJobs): void {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(text) as RpcMessage;
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n",
      );
      return;
    }
    void handleRpc(msg, jobs).then((response) => {
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    });
  });
}

const invokedDirectly =
  process.argv[1]?.endsWith("/mcp.ts") ||
  process.argv[1]?.endsWith("/plzebo-mcp") ||
  process.argv[1]?.endsWith("/plzebo-mcp.js");
if (invokedDirectly) {
  const cwd = process.cwd();
  const jobs = new MeasureJobs({
    receiptRoot: join(cwd, ".plzebo", "runs"),
    jobRoot: join(cwd, ".plzebo", "jobs"),
    gatewayOptions: {
      upstreams: {
        anthropic: process.env.PLZEBO_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com",
        openai: process.env.PLZEBO_OPENAI_UPSTREAM ?? "https://api.openai.com",
      },
      keys: { anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY },
    },
  });
  serveStdio(jobs);
}
