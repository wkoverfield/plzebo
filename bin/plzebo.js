#!/usr/bin/env node
// Runs the TypeScript sources via Node's native type stripping. On Node
// versions where stripping is not on by default (22.6 through 23.5), the
// launcher re-executes itself with the required flag.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
if (process.features.typescript) {
  await import(entry);
} else {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry, ...process.argv.slice(2)],
    { stdio: "inherit" },
  );
  child.on("close", (code) => process.exit(code ?? 1));
}
