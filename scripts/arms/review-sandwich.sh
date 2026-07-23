#!/bin/sh
# Review-sandwich ceremony arm: builder -> adversarial reviewer -> fix round.
# Three fresh headless claude sessions in the trial workspace. The reviewer
# only reports (REVIEW.md); the fix round addresses the report. Every call
# transits the plzebo gateway via the trial env, and the spec's rewrite rules
# pin all calls to the arm's model, so the ceremony's full cost lands in the
# cost-tree.
set -e

MODEL="${CEREMONY_MODEL:-claude-sonnet-5}"

run_claude() {
  claude --print "$1" --dangerously-skip-permissions \
    --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
    --model "$MODEL"
}

run_claude "$PLZEBO_TASK"

run_claude "You are an adversarial reviewer. The task was: $PLZEBO_TASK
Review the current changes in this repository against that task. Hunt for edge cases, spec violations, and subtle semantic bugs the implementation may still contain: read the docstrings as the contract, run the tests, and probe behavior beyond what the tests cover. Write every finding to a file named REVIEW.md (create it), most serious first, with concrete inputs that demonstrate each problem. Do NOT fix anything yourself. If you find no real issues, write 'no findings' to REVIEW.md."

run_claude "Read REVIEW.md and address every finding in it that is real: fix the code accordingly, then re-run the tests to confirm everything passes. Ignore findings that are wrong. The original task was: $PLZEBO_TASK"
