/**
 * Spec loading: YAML or JSON file -> validated RunSpec.
 *
 * The YAML support is a deliberate subset, parsed in-house so the tool keeps
 * zero runtime dependencies and the parser stays auditable:
 *
 *   - block mappings nested by indentation
 *   - block sequences of scalars ("- item")
 *   - inline arrays of scalars ("[a, b, c]")
 *   - scalars: single/double-quoted strings, numbers, booleans, null,
 *     plain strings
 *   - comments ("#" at line start or preceded by whitespace outside quotes)
 *
 * Anchors, aliases, multi-line strings, flow mappings, and nested inline
 * arrays are rejected, not misparsed. Specs needing more than this should be
 * written as JSON.
 */

import { readFile } from "node:fs/promises";
import type { RunSpec, ArmSpec } from "./runner.ts";

export class SpecError extends Error {}

interface Line {
  indent: number;
  text: string;
  num: number;
}

function fail(msg: string, line?: Line): never {
  throw new SpecError(line ? `${msg} (line ${line.num})` : msg);
}

/** Strip a trailing comment from a raw line, respecting quotes. */
function stripComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function toLines(text: string): Line[] {
  const out: Line[] = [];
  const rows = text.split("\n");
  for (let i = 0; i < rows.length; i++) {
    const raw = stripComment(rows[i]!).replace(/\s+$/, "");
    if (!raw.trim()) continue;
    if (raw.includes("\t")) fail(`tabs are not allowed in indentation`, { indent: 0, text: raw, num: i + 1 });
    const indent = raw.length - raw.trimStart().length;
    out.push({ indent, text: raw.trim(), num: i + 1 });
  }
  return out;
}

function parseScalar(text: string, line: Line): unknown {
  const t = text.trim();
  if (t.startsWith("[")) {
    if (!t.endsWith("]")) fail(`unterminated inline array`, line);
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let quote: string | null = null;
    let cur = "";
    for (const ch of inner) {
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') {
        cur += ch;
        quote = ch;
      } else if (ch === "[" || ch === "{") {
        fail(`nested inline collections are not supported; use JSON`, line);
      } else if (ch === ",") {
        items.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    items.push(cur);
    return items.map((s) => parseScalar(s, line));
  }
  if (t.startsWith("{")) fail(`flow mappings are not supported; use JSON`, line);
  if (t.startsWith("&") || t.startsWith("*") || t === "|" || t === ">") {
    fail(`YAML anchors/aliases/block scalars are not supported; use JSON`, line);
  }
  if (
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2) ||
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "~") return null;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return Number(t);
  return t;
}

/** Parse the block starting at `pos` whose lines share `indent`. */
function parseBlock(lines: Line[], pos: { i: number }, indent: number, parent: Line): unknown {
  const first = lines[pos.i];
  if (!first || first.indent < indent) fail(`expected an indented block`, parent);

  if (first.text.startsWith("- ") || first.text === "-") {
    const seq: unknown[] = [];
    while (pos.i < lines.length && lines[pos.i]!.indent === indent && (lines[pos.i]!.text.startsWith("- ") || lines[pos.i]!.text === "-")) {
      const line = lines[pos.i]!;
      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      if (!rest) fail(`sequence items must be scalars in the YAML subset`, line);
      if (rest.includes(": ") || rest.endsWith(":")) fail(`sequences of mappings are not supported; use JSON`, line);
      seq.push(parseScalar(rest, line));
      pos.i++;
    }
    if (pos.i < lines.length && lines[pos.i]!.indent > indent) fail(`unexpected indentation`, lines[pos.i]!);
    return seq;
  }

  const map: Record<string, unknown> = {};
  while (pos.i < lines.length && lines[pos.i]!.indent === indent) {
    const line = lines[pos.i]!;
    const m = /^([^:]+):(?:\s+(.*))?$/.exec(line.text) ?? /^([^:]+):$/.exec(line.text);
    if (!m) fail(`expected "key: value" or "key:"`, line);
    const key = m[1]!.trim();
    const value = m[2]?.trim();
    if (key in map) fail(`duplicate key "${key}"`, line);
    pos.i++;
    if (value !== undefined && value !== "") {
      map[key] = parseScalar(value, line);
    } else if (pos.i < lines.length && lines[pos.i]!.indent > indent) {
      map[key] = parseBlock(lines, pos, lines[pos.i]!.indent, line);
    } else {
      map[key] = null;
    }
  }
  if (pos.i < lines.length && lines[pos.i]!.indent > indent) fail(`unexpected indentation`, lines[pos.i]!);
  return map;
}

export function parseYamlSubset(text: string): unknown {
  const lines = toLines(text);
  if (lines.length === 0) return null;
  const pos = { i: 0 };
  const result = parseBlock(lines, pos, lines[0]!.indent, lines[0]!);
  if (pos.i < lines.length) fail(`unexpected content`, lines[pos.i]!);
  return result;
}

/* ---------------------------- validation ---------------------------- */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reqString(obj: Record<string, unknown>, key: string, path: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.length === 0) throw new SpecError(`${path}.${key} must be a non-empty string`);
  return v;
}

function optNumber(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new SpecError(`${path}.${key} must be a number`);
  return v;
}

function validateArm(name: string, raw: unknown): ArmSpec {
  if (!isRecord(raw)) throw new SpecError(`arms.${name} must be a mapping`);
  const arm: ArmSpec = { cmd: reqString(raw, "cmd", `arms.${name}`) };
  const rewrite = raw.rewrite;
  if (rewrite !== undefined && rewrite !== null) {
    if (!isRecord(rewrite)) throw new SpecError(`arms.${name}.rewrite must be a mapping of pattern -> model`);
    for (const [k, v] of Object.entries(rewrite)) {
      if (typeof v !== "string") throw new SpecError(`arms.${name}.rewrite.${k} must be a model name string`);
    }
    arm.rewrite = rewrite as Record<string, string>;
  }
  const cacheMode = raw.cacheMode;
  if (cacheMode !== undefined && cacheMode !== null) {
    if (cacheMode !== "cold" && cacheMode !== "passthrough") {
      throw new SpecError(`arms.${name}.cacheMode must be "cold" or "passthrough"`);
    }
    arm.cacheMode = cacheMode;
  }
  const auth = raw.auth;
  if (auth !== undefined && auth !== null) {
    if (auth !== "placebo" && auth !== "passthrough") {
      throw new SpecError(`arms.${name}.auth must be "placebo" or "passthrough"`);
    }
    arm.auth = auth;
  }
  const upstreams = raw.upstreams;
  if (upstreams !== undefined && upstreams !== null) {
    if (!isRecord(upstreams)) throw new SpecError(`arms.${name}.upstreams must be a mapping`);
    const out: Partial<{ anthropic: string; openai: string }> = {};
    for (const [prov, url] of Object.entries(upstreams)) {
      if (prov !== "anthropic" && prov !== "openai") {
        throw new SpecError(`arms.${name}.upstreams.${prov}: providers are "anthropic" or "openai" (any OpenAI-compatible server goes under openai)`);
      }
      if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
        throw new SpecError(`arms.${name}.upstreams.${prov} must be an http(s) URL`);
      }
      out[prov] = url;
    }
    arm.upstreams = out;
  }
  const keysFrom = raw.keysFrom;
  if (keysFrom !== undefined && keysFrom !== null) {
    if (!isRecord(keysFrom)) throw new SpecError(`arms.${name}.keysFrom must be a mapping`);
    const out: Partial<{ anthropic: string; openai: string }> = {};
    for (const [prov, envName] of Object.entries(keysFrom)) {
      if (prov !== "anthropic" && prov !== "openai") {
        throw new SpecError(`arms.${name}.keysFrom.${prov}: providers are "anthropic" or "openai"`);
      }
      if (typeof envName !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(envName)) {
        throw new SpecError(
          `arms.${name}.keysFrom.${prov} must be an environment variable NAME (specs are hashed into receipts; never put key values in them)`,
        );
      }
      out[prov] = envName;
    }
    arm.keysFrom = out;
  }
  const known = new Set(["cmd", "rewrite", "cacheMode", "auth", "upstreams", "keysFrom"]);
  for (const k of Object.keys(raw)) {
    if (!known.has(k)) throw new SpecError(`arms.${name}.${k} is not a recognized arm field`);
  }
  return arm;
}

export function validateSpec(raw: unknown): RunSpec {
  if (!isRecord(raw)) throw new SpecError(`spec root must be a mapping`);
  const known = new Set([
    "name", "fixture", "task", "arms", "baseline", "oracle",
    "k", "trialTimeoutMs", "budgetUsd", "equivalenceMargin", "seed",
  ]);
  for (const k of Object.keys(raw)) {
    if (!known.has(k)) throw new SpecError(`"${k}" is not a recognized spec field`);
  }

  const name = reqString(raw, "name", "spec");
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new SpecError(`spec.name may only contain letters, digits, ".", "_", "-" (it names the receipt directory)`);
  }

  if (!isRecord(raw.fixture)) throw new SpecError(`spec.fixture must be a mapping with repo and ref`);
  const fixture = {
    repo: reqString(raw.fixture, "repo", "fixture"),
    ref: reqString(raw.fixture, "ref", "fixture"),
  };

  const task = reqString(raw, "task", "spec");

  if (!isRecord(raw.arms) || Object.keys(raw.arms).length === 0) {
    throw new SpecError(`spec.arms must be a mapping with at least one arm`);
  }
  const arms: Record<string, ArmSpec> = {};
  for (const [armName, armRaw] of Object.entries(raw.arms)) {
    arms[armName] = validateArm(armName, armRaw);
  }

  const baseline = reqString(raw, "baseline", "spec");
  if (!arms[baseline]) throw new SpecError(`spec.baseline "${baseline}" is not one of the arms`);

  if (!isRecord(raw.oracle)) throw new SpecError(`spec.oracle must be a mapping with cmd`);
  const oracleCmd = raw.oracle.cmd;
  if (!Array.isArray(oracleCmd) || oracleCmd.length === 0 || !oracleCmd.every((c) => typeof c === "string")) {
    throw new SpecError(`oracle.cmd must be a non-empty array of strings, e.g. [python3, -m, unittest]`);
  }
  const oracle: RunSpec["oracle"] = { cmd: oracleCmd as string[] };
  const protectedPaths = raw.oracle.protectedPaths;
  if (protectedPaths !== undefined && protectedPaths !== null) {
    if (!Array.isArray(protectedPaths) || !protectedPaths.every((p) => typeof p === "string")) {
      throw new SpecError(`oracle.protectedPaths must be an array of glob strings`);
    }
    oracle.protectedPaths = protectedPaths as string[];
  }
  const oracleTimeout = optNumber(raw.oracle, "timeoutMs", "oracle");
  if (oracleTimeout !== undefined) oracle.timeoutMs = oracleTimeout;

  const k = optNumber(raw, "k", "spec");
  if (k === undefined || !Number.isInteger(k) || k < 1) throw new SpecError(`spec.k must be an integer >= 1`);

  const trialTimeoutMs = optNumber(raw, "trialTimeoutMs", "spec");
  if (trialTimeoutMs === undefined || trialTimeoutMs <= 0) {
    throw new SpecError(`spec.trialTimeoutMs must be a positive number (a pre-registered timeout is part of the censoring policy)`);
  }

  const spec: RunSpec = { name, fixture, task, arms, baseline, oracle, k, trialTimeoutMs };
  const budgetUsd = optNumber(raw, "budgetUsd", "spec");
  if (budgetUsd !== undefined) {
    if (budgetUsd <= 0) throw new SpecError(`spec.budgetUsd must be positive`);
    spec.budgetUsd = budgetUsd;
  }
  const equivalenceMargin = optNumber(raw, "equivalenceMargin", "spec");
  if (equivalenceMargin !== undefined) spec.equivalenceMargin = equivalenceMargin;
  const seed = optNumber(raw, "seed", "spec");
  if (seed !== undefined) spec.seed = seed;
  return spec;
}

export async function loadSpec(path: string): Promise<RunSpec> {
  const text = await readFile(path, "utf8");
  let raw: unknown;
  if (path.endsWith(".json")) {
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new SpecError(`invalid JSON in ${path}: ${String(err)}`);
    }
  } else {
    raw = parseYamlSubset(text);
  }
  return validateSpec(raw);
}
