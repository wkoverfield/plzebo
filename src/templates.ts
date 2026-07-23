/**
 * Templates: the only way MCP callers get arms and oracles. Raw shell arms
 * are CLI-only; an agent calling measure_start picks a template id plus
 * narrowly validated parameters, and every command string here is fixed at
 * authoring time. Parameters are interpolated only after validation against
 * strict character classes, so no caller-controlled string reaches the shell
 * unchecked. Tasks travel via $PLZEBO_TASK (env, expanded by the shell), so
 * task text is never part of the command line either.
 */

import type { ArmSpec } from "./runner.ts";
import type { OracleSpec } from "./oracle.ts";

/** Model names / rewrite patterns: letters, digits, dot, dash, colon, star. */
const MODEL_RE = /^[A-Za-z0-9*.:_-]+$/;

export interface ArmTemplate {
  id: string;
  description: string;
  /** Throws with a pointed message on invalid params. */
  build(params: Record<string, unknown>): ArmSpec;
}

function validatedRewrite(raw: unknown, path: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path} must be a mapping of pattern -> model`);
  const out: Record<string, string> = {};
  for (const [pattern, model] of Object.entries(raw as Record<string, unknown>)) {
    if (!MODEL_RE.test(pattern)) throw new Error(`${path}: invalid pattern "${pattern}"`);
    if (typeof model !== "string" || !MODEL_RE.test(model)) throw new Error(`${path}: invalid model for "${pattern}"`);
    out[pattern] = model;
  }
  return out;
}

/**
 * The claude-cli arm: Claude Code headless in a throwaway workspace.
 * CLAUDE_CONFIG_DIR points at a fresh temp dir so the CLI cannot pick up the
 * user's logged-in subscription and route around the meter; the only
 * credential in the environment is the placebo key, so every call either
 * transits the gateway or fails loudly. Validated by the calibration trial.
 */
const claudeCli: ArmTemplate = {
  id: "claude-cli",
  description:
    "Claude Code in headless print mode on the trial task. Params: model (optional model name), rewrite (optional pattern->model mapping applied at the gateway).",
  build(params) {
    const model = params.model;
    if (model !== undefined && (typeof model !== "string" || !MODEL_RE.test(model))) {
      throw new Error(`claude-cli: invalid model`);
    }
    const rewrite = validatedRewrite(params.rewrite, "claude-cli.rewrite");
    const arm: ArmSpec = {
      cmd:
        `CLAUDE_CONFIG_DIR="$(mktemp -d)" claude --print "$PLZEBO_TASK" --dangerously-skip-permissions` +
        ` --strict-mcp-config --mcp-config '{"mcpServers":{}}'` +
        (model ? ` --model ${model}` : ""),
    };
    if (rewrite) arm.rewrite = rewrite;
    return arm;
  },
};

/**
 * The claude-subscription arm: Claude Code headless on the user's own
 * logged-in subscription. No API credits are spent; the gateway meters
 * tokens through the base-URL redirect and forwards the login credential
 * untouched (passthrough auth), so USD in the receipt is imputed at
 * pricing-table rates. The real budget consumed is the plan's usage window.
 */
const claudeSubscription: ArmTemplate = {
  id: "claude-subscription",
  description:
    "Claude Code in headless print mode on the user's logged-in subscription (no API credits; USD imputed from metered tokens). Params: model (optional), rewrite (optional pattern->model mapping applied at the gateway).",
  build(params) {
    const model = params.model;
    if (model !== undefined && (typeof model !== "string" || !MODEL_RE.test(model))) {
      throw new Error(`claude-subscription: invalid model`);
    }
    const rewrite = validatedRewrite(params.rewrite, "claude-subscription.rewrite");
    // --strict-mcp-config with an empty set: the user's login travels with
    // CLAUDE_CONFIG_DIR, but their MCP servers must not - tool definitions
    // from a personal config inflated a calibration call to ~223k input
    // tokens, and uncontrolled user tooling is a confound between arms.
    const arm: ArmSpec = {
      cmd:
        `claude --print "$PLZEBO_TASK" --dangerously-skip-permissions` +
        ` --strict-mcp-config --mcp-config '{"mcpServers":{}}'` +
        (model ? ` --model ${model}` : ""),
      auth: "passthrough",
    };
    if (rewrite) arm.rewrite = rewrite;
    return arm;
  },
};

/**
 * Codex CLI arms mirror the Claude pair: an API-key mode with an isolated
 * CODEX_HOME (placebo keys, fail-loud metering) and a subscription mode on
 * the user's ChatGPT login (passthrough, imputed USD). Codex speaks the
 * OpenAI wire format, which the gateway already meters; the base-URL
 * redirect is the same calibration-validated pattern as claude-cli. A
 * component that ignores OPENAI_BASE_URL is caught by the
 * zero-metered-calls guard rather than billing invisibly.
 */
const codexCli: ArmTemplate = {
  id: "codex-cli",
  description:
    "Codex CLI headless (codex exec) on the trial task with an isolated CODEX_HOME, API-key auth via the placebo key. Params: model (optional), rewrite (optional pattern->model mapping applied at the gateway).",
  build(params) {
    const model = params.model;
    if (model !== undefined && (typeof model !== "string" || !MODEL_RE.test(model))) {
      throw new Error(`codex-cli: invalid model`);
    }
    const rewrite = validatedRewrite(params.rewrite, "codex-cli.rewrite");
    const arm: ArmSpec = {
      cmd:
        `CODEX_HOME="$(mktemp -d)" codex exec --full-auto --skip-git-repo-check "$PLZEBO_TASK"` +
        (model ? ` -m ${model}` : ""),
    };
    if (rewrite) arm.rewrite = rewrite;
    return arm;
  },
};

const codexSubscription: ArmTemplate = {
  id: "codex-subscription",
  description:
    "Codex CLI headless on the user's logged-in ChatGPT subscription (no API credits; USD imputed from metered tokens). Params: model (optional), rewrite (optional).",
  build(params) {
    const model = params.model;
    if (model !== undefined && (typeof model !== "string" || !MODEL_RE.test(model))) {
      throw new Error(`codex-subscription: invalid model`);
    }
    const rewrite = validatedRewrite(params.rewrite, "codex-subscription.rewrite");
    const arm: ArmSpec = {
      cmd: `codex exec --full-auto --skip-git-repo-check "$PLZEBO_TASK"` + (model ? ` -m ${model}` : ""),
      auth: "passthrough",
    };
    if (rewrite) arm.rewrite = rewrite;
    return arm;
  },
};

export const ARM_TEMPLATES: Record<string, ArmTemplate> = {
  [claudeCli.id]: claudeCli,
  [claudeSubscription.id]: claudeSubscription,
  [codexCli.id]: codexCli,
  [codexSubscription.id]: codexSubscription,
};

/**
 * Oracle templates: fixed command strings; the substance (the tests) lives in
 * the fixture, which the protected-path filter already guards.
 */
export interface OracleTemplate {
  id: string;
  description: string;
  cmd: string[];
}

export const ORACLE_TEMPLATES: Record<string, OracleTemplate> = {
  "pytest-green": {
    id: "pytest-green",
    description: "python3 -m pytest -q exits 0 in the pristine tree",
    cmd: ["python3", "-m", "pytest", "-q"],
  },
  "unittest-green": {
    id: "unittest-green",
    description: "python3 -m unittest discover -s tests -t . exits 0 in the pristine tree",
    cmd: ["python3", "-m", "unittest", "discover", "-s", "tests", "-t", "."],
  },
  "check-sh": {
    id: "check-sh",
    description: "sh tests/check.sh exits 0 in the pristine tree",
    cmd: ["sh", "tests/check.sh"],
  },
};

export function buildOracle(
  templateId: string,
  opts: { protectedPaths?: string[]; timeoutMs?: number } = {},
): OracleSpec {
  const t = ORACLE_TEMPLATES[templateId];
  if (!t) {
    throw new Error(
      `unknown oracle template "${templateId}"; available: ${Object.keys(ORACLE_TEMPLATES).join(", ")}`,
    );
  }
  const oracle: OracleSpec = { cmd: [...t.cmd] };
  if (opts.protectedPaths) oracle.protectedPaths = opts.protectedPaths;
  if (opts.timeoutMs) oracle.timeoutMs = opts.timeoutMs;
  return oracle;
}
