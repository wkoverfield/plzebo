#!/bin/sh
# Subagent model-mix arm: one headless Claude Code session whose main loop
# runs claude-opus-4-7 while an inline agent definition (--agents) requests
# claude-sonnet-5, so orchestrator and worker calls reach the gateway as
# distinct REQUESTED models (the cost-node "role" field) and the arm's
# rewrite rules alone decide what actually serves each role. Arms that share
# this command are byte-identical loops; only their rewrites differ.
#
# The session uses the login's own config dir: subscription OAuth on macOS
# is not reachable from a freshly created CLAUDE_CONFIG_DIR (an isolated dir
# fails with "Not logged in"), and --bare disables OAuth entirely. The
# config-dir baseline (user instructions and memory in every call) is the
# same regime prior receipts measured; it is identical across arms sharing
# this command. The agent definition rides the flag, so nothing is written
# into the login's config. MCP servers are excluded: a logged-in fleet once
# cost 223k input tokens in a single call.
set -eu

worker_agents='{
  "module-fixer": {
    "description": "Fixes one broken module in this repository. Dispatch one module-fixer per module, telling it which source module and which test file to work on.",
    "model": "claude-sonnet-5",
    "prompt": "You fix exactly one module of this repository, the one named in your instructions. Read that module and its test file, run that test file with python3 -m unittest, fix the module source so its tests pass, and re-run the tests to confirm. Never edit test files. Do not touch any module other than the one you were assigned."
  }
}'

exec claude --print "$PLZEBO_TASK" \
  --dangerously-skip-permissions \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --agents "$worker_agents" \
  --model claude-opus-4-7
