# placebo

Cost-parity bench for agent loops.

Point it at two ways of getting the same task done (a cheaper model mix, a
different orchestration, a tool on vs off) and it tells you, on your own
machine and keys, which one delivers the outcome for less, and whether the
gap is real or just noise. An agent can call it on itself.

Status: pre-release, under construction.

## What it measures

For N arms (each a way of doing the same task), placebo runs K paired trials
against a deterministic oracle, meters every model call at a local gateway,
and reports:

- **`$/successful-outcome`** per arm (total spend divided by successes, so a
  cheap-but-flaky arm is correctly penalized).
- **Success lift** vs a baseline, with a bootstrap 95% confidence interval.
- A **verdict** that refuses to claim a difference when the interval crosses
  zero.

## Development

```bash
npm install
npm test        # node:test via tsx
npm run typecheck
```
