/**
 * Arm execution: run one loop command to completion in a workspace, with a
 * SCRUBBED environment. The child sees only a minimal base env plus the
 * gateway credentials - never the user's real provider keys - so the only
 * route to a model is through the meter, and a component that ignores the
 * base URL fails loudly at the provider instead of billing invisibly.
 */

import { spawn } from "node:child_process";

/**
 * Env vars inherited from the host; everything else is dropped.
 * CLAUDE_CONFIG_DIR passes through so passthrough (subscription-auth) arms
 * find their login; placebo arms neutralize it in their own commands.
 */
const BASE_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "LANG", "TERM", "SHELL", "USER", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

export const MAX_DEPTH = 1;

/** Refuse to run inside another plzebo run: K x N recursion is a spend bomb. */
export function assertNotNested(env: NodeJS.ProcessEnv = process.env): void {
  const depth = Number(env.PLZEBO_DEPTH ?? "0");
  if (depth >= MAX_DEPTH) {
    throw new Error(
      `plzebo refuses to run inside another plzebo run (PLZEBO_DEPTH=${depth}); ` +
        `nested measurement multiplies spend K-fold per level`,
    );
  }
}

export interface ArmProcessOptions {
  /** Shell command; reads its task from $PLZEBO_TASK rather than argv, so no shell-quoting surface. */
  cmd: string;
  cwd: string;
  /** Gateway credentials + task context; merged over the scrubbed base env. */
  env: Record<string, string>;
  timeoutMs: number;
}

export interface ArmProcessResult {
  exitCode: number | null;
  timedOut: boolean;
  spawnFailed: boolean;
  wallMs: number;
  outputTail: string;
}

const TAIL = 4000;

export function runArmCommand(opts: ArmProcessOptions): Promise<ArmProcessResult> {
  const base: Record<string, string> = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    const v = process.env[key];
    if (v !== undefined) base[key] = v;
  }
  const childEnv = {
    ...base,
    ...opts.env,
    PLZEBO_DEPTH: String(Number(process.env.PLZEBO_DEPTH ?? "0") + 1),
  };

  return new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    let timedOut = false;
    const child = spawn("/bin/sh", ["-c", opts.cmd], {
      cwd: opts.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // Negative pid signals the whole process group is not portable here;
      // SIGTERM the shell and follow with SIGKILL if it lingers.
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, opts.timeoutMs);
    const capture = (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-TAIL);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({
        exitCode: null,
        timedOut: false,
        spawnFailed: true,
        wallMs: Date.now() - started,
        outputTail: out,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        spawnFailed: false,
        wallMs: Date.now() - started,
        outputTail: out,
      });
    });
  });
}
