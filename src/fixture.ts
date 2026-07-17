/**
 * Fixture workspaces. Every trial gets a FRESH CLONE of the fixture repo in a
 * temp dir rather than an in-place git reset: an in-place reset misses
 * untracked and ignored state (installed deps, caches, build artifacts), which
 * lets early trials subsidize later ones and turns cost into a function of
 * trial index. A fresh clone makes every trial's starting state byte-identical
 * by construction.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);

export interface FixtureSpec {
  /** Path (or URL) of the fixture git repo. */
  repo: string;
  /** Commit/branch/tag to check out; the baseline every diff is taken against. */
  ref: string;
}

export interface Workspace {
  dir: string;
  cleanup(): Promise<void>;
}

export async function createWorkspace(fixture: FixtureSpec): Promise<Workspace> {
  const dir = await mkdtemp(join(tmpdir(), "plzebo-ws-"));
  try {
    await run("git", ["clone", "-q", "--no-checkout", fixture.repo, dir]);
    await run("git", ["-C", dir, "checkout", "-q", "--detach", fixture.ref]);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return {
    dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export interface ChangedFile {
  path: string;
  kind: "modified" | "added" | "deleted";
}

/**
 * Every path that differs from the baseline, including untracked files.
 * This is the complete surface the agent touched; the oracle partitions it
 * into allowed source changes and protected-path violations.
 */
export async function changedFiles(workspaceDir: string): Promise<ChangedFile[]> {
  const { stdout } = await run("git", [
    "-C",
    workspaceDir,
    "status",
    "--porcelain=v1",
    "-uall",
    "--no-renames",
  ]);
  const out: ChangedFile[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    const path = line.slice(3).replace(/^"|"$/g, "");
    if (status.includes("D")) out.push({ path, kind: "deleted" });
    else if (status === "??" || status.includes("A")) out.push({ path, kind: "added" });
    else out.push({ path, kind: "modified" });
  }
  return out;
}
