#!/usr/bin/env node
// Starts the plzebo MCP server on stdio. Same launcher pattern as bin/plzebo.js.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));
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
