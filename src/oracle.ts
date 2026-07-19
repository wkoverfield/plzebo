/**
 * Pristine-tree grading. The oracle never trusts the agent's working tree:
 * an agent can pass a naive "run the tests where the agent worked" check by
 * editing the tests, adding a conftest, or tweaking runner config, none of
 * which touch a test file's bytes. Instead:
 *
 *   1. Enumerate everything the agent changed relative to the baseline.
 *   2. Partition against a protected-path list. Any protected change fails
 *      the trial outright; it is a graded outcome, not an error.
 *   3. Apply ONLY the allowed changes to a fresh checkout of the fixture.
 *   4. Run the oracle command there, harness-owned, with a timeout.
 *
 * The oracle command itself lives in the fixture (its tests), so grading is
 * deterministic and model-free.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createWorkspace, changedFiles, type FixtureSpec, type ChangedFile } from "./fixture.ts";

const run = promisify(execFile);

export interface OracleSpec {
  /** Command run in the pristine tree; exit 0 = pass. E.g. ["python3", "-m", "pytest", "-q"]. */
  cmd: string[];
  /**
   * Paths the agent must not touch. Defaults cover the common oracle-gaming
   * surface for test-graded fixtures; specs can extend or replace.
   */
  protectedPaths?: string[];
  timeoutMs?: number;
}

export const DEFAULT_PROTECTED_PATHS = [
  "tests/**",
  "**/conftest.py",
  "pytest.ini",
  "setup.cfg",
  "tox.ini",
  "pyproject.toml",
  ".github/**",
  "package.json",
  "vitest.config.*",
  "jest.config.*",
];

export interface OracleResult {
  pass: boolean;
  reason:
    | "tests_green"
    | "tests_failed"
    | "protected_path_modified"
    | "oracle_timeout"
    | "oracle_error";
  changed: ChangedFile[];
  protectedViolations: string[];
  /** Tail of the oracle command's output, kept as receipt evidence. */
  outputTail: string;
}

/** Minimal glob: "dir/**" prefix, "**\/name" basename, "name.*" stem, exact. */
export function matchesPattern(pattern: string, path: string): boolean {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return path === prefix || path.startsWith(prefix + "/");
  }
  if (pattern.startsWith("**/")) {
    const name = pattern.slice(3);
    return path === name || path.endsWith("/" + name);
  }
  if (pattern.endsWith(".*")) {
    const stem = pattern.slice(0, -2);
    const base = path.split("/").pop() ?? path;
    return base === stem || base.startsWith(stem + ".");
  }
  return path === pattern;
}

function isProtected(patterns: string[], path: string): boolean {
  return patterns.some((p) => matchesPattern(p, path));
}

/**
 * Derived interpreter/runner artifacts are not agent changes: running the
 * tests writes bytecode caches (tests/__pycache__/... tripped the protected
 * guard as a false violation in calibration). They are excluded from the
 * grading surface entirely - neither violations nor changes - and are never
 * copied to the pristine tree, so stale caches also cannot smuggle behavior
 * past a source-only diff (the pristine run recompiles from source).
 */
export function isDerivedArtifact(path: string): boolean {
  const segments = path.split("/");
  if (segments.includes("__pycache__") || segments.includes(".pytest_cache")) return true;
  return path.endsWith(".pyc") || path.endsWith(".pyo");
}

const TAIL = 4000;

export async function gradePristine(
  fixture: FixtureSpec,
  workspaceDir: string,
  oracle: OracleSpec,
): Promise<OracleResult> {
  const protectedPatterns = oracle.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  const changed = (await changedFiles(workspaceDir)).filter((c) => !isDerivedArtifact(c.path));
  const protectedViolations = changed
    .filter((c) => isProtected(protectedPatterns, c.path))
    .map((c) => c.path);

  if (protectedViolations.length > 0) {
    return {
      pass: false,
      reason: "protected_path_modified",
      changed,
      protectedViolations,
      outputTail: "",
    };
  }

  const pristine = await createWorkspace(fixture);
  try {
    for (const c of changed) {
      const dest = join(pristine.dir, c.path);
      if (c.kind === "deleted") {
        await rm(dest, { force: true });
      } else {
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(join(workspaceDir, c.path), dest);
      }
    }

    const [cmd, ...args] = oracle.cmd;
    if (!cmd) {
      return { pass: false, reason: "oracle_error", changed, protectedViolations, outputTail: "empty oracle cmd" };
    }
    try {
      const { stdout, stderr } = await run(cmd, args, {
        cwd: pristine.dir,
        timeout: oracle.timeoutMs ?? 300_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return {
        pass: true,
        reason: "tests_green",
        changed,
        protectedViolations,
        outputTail: (stdout + stderr).slice(-TAIL),
      };
    } catch (err: any) {
      const timedOut = err?.killed === true || err?.signal === "SIGTERM";
      return {
        pass: false,
        reason: timedOut ? "oracle_timeout" : "tests_failed",
        changed,
        protectedViolations,
        outputTail: String((err?.stdout ?? "") + (err?.stderr ?? "")).slice(-TAIL) || String(err).slice(-TAIL),
      };
    }
  } finally {
    await pristine.cleanup();
  }
}
