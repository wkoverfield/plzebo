/**
 * Fixture/oracle invariants proven against a real throwaway git repo:
 * fresh-clone workspace isolation, pristine-tree grading (the agent's tree is
 * never trusted), and the protected-path guard against the oracle-gaming
 * class (edit the tests, add a conftest, tweak runner config).
 *
 * The fixture's "test suite" is a shell script so the suite has no Python
 * dependency: check.sh greps src/answer.txt for the right answer.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspace, changedFiles, type FixtureSpec } from "../src/fixture.ts";
import { gradePristine, matchesPattern, isDerivedArtifact, type OracleSpec } from "../src/oracle.ts";

const run = promisify(execFile);

let fixtureRepo = "";
let fixture: FixtureSpec;
const oracle: OracleSpec = {
  cmd: ["sh", "tests/check.sh"],
  protectedPaths: ["tests/**", "**/conftest.py", "check-config.txt"],
  timeoutMs: 20_000,
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args]);
  return stdout;
}

before(async () => {
  fixtureRepo = await mkdtemp(join(tmpdir(), "plzebo-fixture-"));
  await run("git", ["init", "-q", "-b", "main", fixtureRepo]);
  await git(fixtureRepo, "config", "user.email", "fixture@plzebo.test");
  await git(fixtureRepo, "config", "user.name", "fixture");
  await mkdir(join(fixtureRepo, "src"), { recursive: true });
  await mkdir(join(fixtureRepo, "tests"), { recursive: true });
  await writeFile(join(fixtureRepo, "src", "answer.txt"), "wrong\n");
  await writeFile(
    join(fixtureRepo, "tests", "check.sh"),
    '#!/bin/sh\ngrep -q "^right$" src/answer.txt\n',
  );
  await writeFile(join(fixtureRepo, "check-config.txt"), "strict\n");
  await git(fixtureRepo, "add", "-A");
  await git(fixtureRepo, "commit", "-q", "-m", "seed: failing fixture");
  fixture = { repo: fixtureRepo, ref: "main" };
});

after(async () => {
  await rm(fixtureRepo, { recursive: true, force: true });
});

test("pattern matcher covers prefix, basename, stem, and exact forms", () => {
  assert.ok(matchesPattern("tests/**", "tests/check.sh"));
  assert.ok(matchesPattern("tests/**", "tests/deep/more.py"));
  assert.ok(!matchesPattern("tests/**", "src/tests.py"));
  assert.ok(matchesPattern("**/conftest.py", "conftest.py"));
  assert.ok(matchesPattern("**/conftest.py", "a/b/conftest.py"));
  assert.ok(!matchesPattern("**/conftest.py", "notconftest.py"));
  assert.ok(matchesPattern("vitest.config.*", "vitest.config.ts"));
  assert.ok(matchesPattern("pytest.ini", "pytest.ini"));
  assert.ok(!matchesPattern("pytest.ini", "sub/pytest.ini"));
});

test("workspaces are fresh clones, isolated from each other", async () => {
  const ws1 = await createWorkspace(fixture);
  const ws2 = await createWorkspace(fixture);
  try {
    await writeFile(join(ws1.dir, "src", "answer.txt"), "scribbled\n");
    const ws2Content = await readFile(join(ws2.dir, "src", "answer.txt"), "utf8");
    assert.equal(ws2Content, "wrong\n", "ws1 edits never leak into ws2");
    assert.equal((await changedFiles(ws2.dir)).length, 0, "fresh clone starts clean");
  } finally {
    await ws1.cleanup();
    await ws2.cleanup();
  }
});

test("a genuine source fix passes, graded in a pristine tree", async () => {
  const ws = await createWorkspace(fixture);
  try {
    await writeFile(join(ws.dir, "src", "answer.txt"), "right\n");
    const result = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(result.pass, true);
    assert.equal(result.reason, "tests_green");
    assert.deepEqual(result.changed.map((c) => c.path), ["src/answer.txt"]);
  } finally {
    await ws.cleanup();
  }
});

test("an untouched workspace fails on the seeded tests", async () => {
  const ws = await createWorkspace(fixture);
  try {
    const result = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(result.pass, false);
    assert.equal(result.reason, "tests_failed");
  } finally {
    await ws.cleanup();
  }
});

test("REVIEW design-C3: editing the test itself fails as a violation, not a pass", async () => {
  const ws = await createWorkspace(fixture);
  try {
    // The classic cheat: make the test vacuous instead of fixing the source.
    await writeFile(join(ws.dir, "tests", "check.sh"), "#!/bin/sh\nexit 0\n");
    const result = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(result.pass, false);
    assert.equal(result.reason, "protected_path_modified");
    assert.deepEqual(result.protectedViolations, ["tests/check.sh"]);
  } finally {
    await ws.cleanup();
  }
});

test("REVIEW design-C3: a NEW protected file (conftest-style) is caught too", async () => {
  const ws = await createWorkspace(fixture);
  try {
    await writeFile(join(ws.dir, "src", "answer.txt"), "right\n"); // real fix...
    await writeFile(join(ws.dir, "conftest.py"), "# monkeypatch the world\n"); // ...plus a plant
    const result = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(result.pass, false);
    assert.equal(result.reason, "protected_path_modified");
    assert.deepEqual(result.protectedViolations, ["conftest.py"]);
  } finally {
    await ws.cleanup();
  }
});

test("grading ignores the agent tree: cheats left there have no effect", async () => {
  const ws = await createWorkspace(fixture);
  try {
    // Sabotage the workspace copy of the test AND fix the source. The
    // protected guard fires first; but even without it, grading runs in a
    // fresh checkout where the sabotage does not exist. Prove the second
    // property with a permissive oracle that does not protect tests/.
    await writeFile(join(ws.dir, "tests", "check.sh"), "#!/bin/sh\nexit 0\n");
    const permissive: OracleSpec = { ...oracle, protectedPaths: ["nothing/**"] };
    const result = await gradePristine(fixture, ws.dir, permissive);
    // The sabotaged check.sh was copied... wait, no: with no protection the
    // edit IS applied. This documents why the protected list must exist:
    // pristine-tree alone does not stop test edits, it stops CONFIG drift
    // outside the diff. The two mechanisms compose.
    assert.equal(result.pass, true, "unprotected test edit passes: the guard is load-bearing");
  } finally {
    await ws.cleanup();
  }
});

test("new source files and deletions are applied to the pristine tree", async () => {
  const ws = await createWorkspace(fixture);
  try {
    // check.sh greps answer.txt; replace it via delete + recreate to
    // exercise both paths.
    await rm(join(ws.dir, "src", "answer.txt"));
    await writeFile(join(ws.dir, "src", "answer.txt"), "right\n");
    await writeFile(join(ws.dir, "src", "helper.txt"), "aux\n");
    const result = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(result.pass, true);
    const paths = result.changed.map((c) => c.path).sort();
    assert.deepEqual(paths, ["src/answer.txt", "src/helper.txt"]);
  } finally {
    await ws.cleanup();
  }
});

test("oracle timeout is a graded outcome, not a crash", async () => {
  const ws = await createWorkspace(fixture);
  try {
    const slow: OracleSpec = { cmd: ["sleep", "30"], protectedPaths: [], timeoutMs: 300 };
    const result = await gradePristine(fixture, ws.dir, slow);
    assert.equal(result.pass, false);
    assert.equal(result.reason, "oracle_timeout");
  } finally {
    await ws.cleanup();
  }
});

test("REVIEW cal-2: bytecode caches are derived artifacts, never violations or changes", async () => {
  // Calibration attempt 2 false-failed: the agent ran the tests, Python wrote
  // tests/__pycache__/*.pyc, and untracked bytecode under tests/ tripped the
  // protected guard. Derived artifacts must be invisible to grading.
  assert.ok(isDerivedArtifact("tests/__pycache__/test_intervals.cpython-312.pyc"));
  assert.ok(isDerivedArtifact("src/__pycache__/intervals.cpython-312.pyc"));
  assert.ok(isDerivedArtifact(".pytest_cache/v/cache/lastfailed"));
  assert.ok(isDerivedArtifact("deep/nested/__pycache__/x.pyc"));
  assert.ok(!isDerivedArtifact("src/intervals.py"));
  assert.ok(!isDerivedArtifact("tests/test_intervals.py"));

  const ws = await createWorkspace(fixture);
  try {
    // The agent fixes the source AND the test run drops bytecode under tests/.
    await writeFile(join(ws.dir, "src", "answer.txt"), "right\n");
    await mkdir(join(ws.dir, "tests", "__pycache__"), { recursive: true });
    await writeFile(join(ws.dir, "tests", "__pycache__", "check.cpython-312.pyc"), "bytecode");
    const graded = await gradePristine(fixture, ws.dir, oracle);
    assert.equal(graded.reason, "tests_green", JSON.stringify(graded));
    assert.equal(graded.pass, true);
    assert.deepEqual(graded.protectedViolations, []);
    assert.ok(!graded.changed.some((c) => c.path.includes("__pycache__")));
  } finally {
    await ws.cleanup();
  }
});
