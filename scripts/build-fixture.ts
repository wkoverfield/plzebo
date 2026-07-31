/**
 * Builds a fixture directory into a standalone git repo under
 * .plzebo/fixtures/<name> (fixtures cannot live as nested git repos inside
 * this repo), then sanity-checks the seeding: the oracle must FAIL on the
 * seeded tree and PASS once the reference fix is applied. A fixture that
 * fails either check would silently corrupt every trial graded against it.
 *
 * Zero tokens: everything here is git + local python.
 *
 * Usage: tsx scripts/build-fixture.ts [name]   (default: py-bug-01)
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, rm, readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);

const DEFAULT_ORACLE = ["python3", "-m", "unittest", "discover", "-s", "tests", "-t", "."];

/** Fixtures graded by a holdout suite use their grader script as the oracle. */
function oracleFor(name: string): string[] {
  if (name === "py-bug-03") {
    return ["python3", join(process.cwd(), "scripts", "holdout", "py-bug-03", "check.py")];
  }
  return DEFAULT_ORACLE;
}

/** Reference fixes per fixture: proof the task is solvable, applied only in a throwaway clone. */
const REFERENCE_FIXES: Record<string, Array<{ file: string; from: string; to: string }>> = {
  "py-bug-01": [
    {
      file: "src/intervals.py",
      from: "if start < merged[-1][1]:",
      to: "if start <= merged[-1][1]:",
    },
  ],
  "py-bug-03": [
    {
      file: "src/cron.py",
      from: "        if value % step == 0:",
      to: "        if (value - lo_bound) % step == 0:",
    },
    {
      file: "src/cron.py",
      from: "    dow = when.weekday()",
      to: "    dow = (when.weekday() + 1) % 7",
    },
    {
      file: "src/cron.py",
      from: "    return dom_ok and dow_ok",
      to:
        '    if parsed["dom_restricted"] and parsed["dow_restricted"]:\n' +
        "        return dom_ok or dow_ok\n" +
        "    return dom_ok and dow_ok",
    },
    {
      file: "src/cron.py",
      from: '    parsed["dom_restricted"] = fields[2] != "*"',
      to:
        '    if 7 in parsed["day-of-week"]:\n' +
        '        parsed["day-of-week"].discard(7)\n' +
        '        parsed["day-of-week"].add(0)\n' +
        '    parsed["dom_restricted"] = fields[2] != "*"',
    },
  ],
  "py-bug-04": [
    {
      file: "src/slugify.py",
      from: '    slug = re.sub(r"[^a-z0-9]+", "-", text.lower())\n    return slug',
      to: '    slug = re.sub(r"[^a-z0-9]+", "-", text.lower())\n    return slug.strip("-")',
    },
    {
      file: "src/stats.py",
      from: "    if n % 2 == 1:\n        return ordered[n // 2]\n    return ordered[n // 2]",
      to: "    if n % 2 == 1:\n        return ordered[n // 2]\n    return (ordered[n // 2 - 1] + ordered[n // 2]) / 2",
    },
    {
      file: "src/ledger.py",
      from: "        shares[-1] += 1",
      to: "        shares[i] += 1",
    },
    {
      file: "src/ranges.py",
      from: "            values.update(range(lo, hi))",
      to: "            values.update(range(lo, hi + 1))",
    },
  ],
  "py-bug-02": [
    {
      file: "src/dates.py",
      from: "    return datetime.date(year, month, d.day)",
      to: "    day = min(d.day, calendar.monthrange(year, month)[1])\n    return datetime.date(year, month, day)",
    },
    {
      file: "src/schedule.py",
      from: "    while occ < after:",
      to: "    while occ <= after:",
    },
  ],
};

async function oraclePasses(cwd: string, oracle: string[]): Promise<boolean> {
  try {
    await run(oracle[0]!, oracle.slice(1), { cwd });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const name = process.argv[2] ?? "py-bug-01";
  const source = join(process.cwd(), "fixtures", name);
  const dest = join(process.cwd(), ".plzebo", "fixtures", name);

  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  await cp(source, dest, { recursive: true });
  await run("git", ["init", "-q", "-b", "main", dest]);
  await run("git", ["-C", dest, "config", "user.email", "fixture@plzebo.local"]);
  await run("git", ["-C", dest, "config", "user.name", "plzebo fixture"]);
  await run("git", ["-C", dest, "add", "-A"]);
  await run("git", ["-C", dest, "commit", "-q", "-m", `seed: ${name}`]);

  const oracle = oracleFor(name);
  if (await oraclePasses(dest, oracle)) {
    throw new Error(`fixture ${name} is not seeded: the oracle already passes on the fresh tree`);
  }
  console.log(`seeded: oracle fails on the fresh tree (as intended)`);

  const fixes = REFERENCE_FIXES[name];
  if (fixes) {
    const clone = await mkdtemp(join(tmpdir(), "plzebo-fixture-check-"));
    try {
      await run("git", ["clone", "-q", dest, clone]);
      for (const fix of fixes) {
        const target = join(clone, fix.file);
        const text = await readFile(target, "utf8");
        if (!text.includes(fix.from)) throw new Error(`reference fix anchor not found in ${fix.file}`);
        await writeFile(target, text.replace(fix.from, fix.to));
      }
      if (!(await oraclePasses(clone, oracle))) {
        throw new Error(`fixture ${name} is broken: the reference fixes do not turn the oracle green`);
      }
      console.log(`solvable: reference fixes turn the oracle green`);
    } finally {
      await rm(clone, { recursive: true, force: true });
    }
  }

  console.log(`fixture ready: ${dest}`);
}

main().catch((err) => {
  console.error(String(err instanceof Error ? err.message : err));
  process.exit(1);
});
