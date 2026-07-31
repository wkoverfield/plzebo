#!/bin/sh
# Subagent model-mix arm: one headless Claude Code session whose main loop
# runs claude-opus-4-7 while a custom agent definition requests
# claude-sonnet-5, so orchestrator and worker calls reach the gateway as
# distinct REQUESTED models (the cost-node "role" field) and the arm's
# rewrite rules alone decide what actually serves each role. Arms that share
# this command are byte-identical loops; only their rewrites differ.
#
# The session runs in an isolated CLAUDE_CONFIG_DIR carrying ONLY the worker
# agent definition, so no user-level instructions, memory, or personal agents
# leak into the measured loop. macOS logins keep OAuth in the keychain and
# should authenticate from any config dir; file-based logins keep
# .credentials.json in the config dir, so it is carried over when present.
set -eu

src_cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
cfg="$(mktemp -d "${TMPDIR:-/tmp}/plzebo-subagent-cfg.XXXXXX")"
trap 'rm -rf "$cfg"' EXIT

# A fresh config dir would otherwise trigger interactive onboarding, which
# --print cannot answer.
printf '%s\n' '{"hasCompletedOnboarding": true, "bypassPermissionsModeAccepted": true}' > "$cfg/.claude.json"

if [ -f "$src_cfg/.credentials.json" ]; then
  cp "$src_cfg/.credentials.json" "$cfg/.credentials.json"
fi

mkdir -p "$cfg/agents"
cat > "$cfg/agents/module-fixer.md" <<'EOF'
---
name: module-fixer
description: Fixes one broken module in this repository. Dispatch one module-fixer per module, telling it which source module and which test file to work on.
model: claude-sonnet-5
---
You fix exactly one module of this repository, the one named in your
instructions. Read that module and its test file, run that test file with
python3 -m unittest, fix the module source so its tests pass, and re-run
the tests to confirm. Never edit test files. Do not touch any module other
than the one you were assigned.
EOF

CLAUDE_CONFIG_DIR="$cfg" exec claude --print "$PLZEBO_TASK" \
  --dangerously-skip-permissions \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --model claude-opus-4-7
