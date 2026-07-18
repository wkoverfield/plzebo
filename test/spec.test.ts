/**
 * Spec loading: the YAML subset must parse the documented shape exactly and
 * reject (never misparse) what it does not support; validation must catch
 * every malformed spec with a pointed message.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseYamlSubset, validateSpec, loadSpec, SpecError } from "../src/spec.ts";

const GOOD_YAML = `
# a full spec exercising the whole subset
name: modelmix-demo
fixture:
  repo: fixtures/py-bug-01
  ref: main
task: "Make the failing tests pass. Do not edit the tests: they are protected."
arms:
  all_opus:
    cmd: 'run-loop --task "$PLZEBO_TASK"'   # inline comment
  mixed:
    cmd: 'run-loop --task "$PLZEBO_TASK"'
    rewrite:
      claude-opus-*: claude-haiku-4-5
    cacheMode: cold
baseline: all_opus
oracle:
  cmd: [python3, -m, unittest, discover, -s, tests]
  timeoutMs: 120000
  protectedPaths:
    - tests/**
    - "**/conftest.py"
k: 3
trialTimeoutMs: 600000
budgetUsd: 5
equivalenceMargin: 0.1
seed: 42
`;

test("parses and validates the documented spec shape", () => {
  const spec = validateSpec(parseYamlSubset(GOOD_YAML));
  assert.equal(spec.name, "modelmix-demo");
  assert.equal(spec.fixture.repo, "fixtures/py-bug-01");
  assert.equal(spec.task, "Make the failing tests pass. Do not edit the tests: they are protected.");
  assert.deepEqual(Object.keys(spec.arms), ["all_opus", "mixed"]);
  assert.equal(spec.arms.mixed!.rewrite!["claude-opus-*"], "claude-haiku-4-5");
  assert.equal(spec.arms.mixed!.cacheMode, "cold");
  assert.deepEqual(spec.oracle.cmd, ["python3", "-m", "unittest", "discover", "-s", "tests"]);
  assert.deepEqual(spec.oracle.protectedPaths, ["tests/**", "**/conftest.py"]);
  assert.equal(spec.oracle.timeoutMs, 120000);
  assert.equal(spec.k, 3);
  assert.equal(spec.budgetUsd, 5);
  assert.equal(spec.equivalenceMargin, 0.1);
  assert.equal(spec.seed, 42);
});

test("scalar typing: quoted strings stay strings, numbers and booleans convert", () => {
  const v = parseYamlSubset(`a: "123"\nb: 123\nc: true\nd: null\ne: plain text here`) as Record<string, unknown>;
  assert.equal(v.a, "123");
  assert.equal(v.b, 123);
  assert.equal(v.c, true);
  assert.equal(v.d, null);
  assert.equal(v.e, "plain text here");
});

test("comments inside quotes are preserved; outside are stripped", () => {
  const v = parseYamlSubset(`cmd: 'echo "#not-a-comment"' # real comment`) as Record<string, unknown>;
  assert.equal(v.cmd, 'echo "#not-a-comment"');
});

test("unsupported YAML is rejected, not misparsed", () => {
  assert.throws(() => parseYamlSubset(`a: {inline: map}`), SpecError);
  assert.throws(() => parseYamlSubset(`a: &anchor 1`), SpecError);
  assert.throws(() => parseYamlSubset(`a: |\n  block`), SpecError);
  assert.throws(() => parseYamlSubset(`a:\n  - key: value`), SpecError);
  assert.throws(() => parseYamlSubset(`a:\n\tb: 1`), SpecError);
  assert.throws(() => parseYamlSubset(`a: [[nested]]`), SpecError);
});

function base(): Record<string, unknown> {
  return {
    name: "x",
    fixture: { repo: "r", ref: "main" },
    task: "t",
    arms: { a: { cmd: "c" }, b: { cmd: "c" } },
    baseline: "a",
    oracle: { cmd: ["true"] },
    k: 1,
    trialTimeoutMs: 1000,
  };
}

test("validation rejects malformed specs with pointed errors", () => {
  assert.throws(() => validateSpec({ ...base(), baseline: "zzz" }), /baseline/);
  assert.throws(() => validateSpec({ ...base(), k: 0 }), /k must be/);
  assert.throws(() => validateSpec({ ...base(), k: 1.5 }), /k must be/);
  assert.throws(() => validateSpec({ ...base(), arms: {} }), /at least one arm/);
  assert.throws(() => validateSpec({ ...base(), arms: { a: {} } }), /arms\.a\.cmd/);
  assert.throws(() => validateSpec({ ...base(), oracle: { cmd: [] } }), /oracle\.cmd/);
  assert.throws(() => validateSpec({ ...base(), oracle: { cmd: "pytest" } }), /oracle\.cmd/);
  assert.throws(() => validateSpec({ ...base(), trialTimeoutMs: undefined }), /trialTimeoutMs/);
  assert.throws(() => validateSpec({ ...base(), budgetUsd: -1 }), /budgetUsd/);
  assert.throws(() => validateSpec({ ...base(), surprise: 1 }), /not a recognized/);
  assert.throws(() => validateSpec({ ...base(), name: "bad name!" }), /name/);
  assert.throws(
    () => validateSpec({ ...base(), arms: { a: { cmd: "c", model: "oops" } } }),
    /not a recognized arm field/,
  );
  assert.throws(
    () => validateSpec({ ...base(), arms: { a: { cmd: "c", cacheMode: "warm" } } }),
    /cacheMode/,
  );
});

test("loadSpec reads both JSON and YAML files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "plzebo-spec-"));
  try {
    const jsonPath = join(dir, "spec.json");
    await writeFile(jsonPath, JSON.stringify(base()));
    const fromJson = await loadSpec(jsonPath);
    assert.equal(fromJson.name, "x");

    const yamlPath = join(dir, "spec.yaml");
    await writeFile(yamlPath, GOOD_YAML);
    const fromYaml = await loadSpec(yamlPath);
    assert.equal(fromYaml.name, "modelmix-demo");

    await writeFile(jsonPath, "{broken");
    await assert.rejects(loadSpec(jsonPath), SpecError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
