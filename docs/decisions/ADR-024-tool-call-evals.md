# ADR-024: Deterministic tool-call evaluations in the PR gate

Status: accepted

Date: 2026-12-22

## Context

`pnpm eval` gated routing only. Which tools an agent calls, with what input, and whether a refused tool stays refused were not asserted in CI, and a bad live run had no path into the checked-in cases (issue #173). Evaluating a deployed PR preview over HTTP does not work here: previews run `AUTH_MODE: access` with no Salesforce MCP URL and fail closed.

## Decision

- Tool-call cases are JSON files in `packages/evals/cases/tool-calls`: a recorded tool trace plus an expectation (ordered calls, never-called tools, required refusals, input shape checks, a failure ceiling). `packages/evals/src/tool-calls.ts` checks them, adding two universal rules: a call must be in the agent's offered tools, and a success must carry an allow decision.
- `pnpm eval` runs every case without a model or secrets, so it rides the existing PR gate through `pnpm verify`.
- The scripted scenarios run in process in a worker test (`team-tool-calls.worker.test.ts`) that applies the same expectations to a fresh run and compares its call sequence to the recorded one, so the traces cannot drift.
- `pnpm eval:promote` writes a case from a library run or saved event log. `--forbid` and `--require` encode what a bad run should have done.
- Foundry, Entra, an external trace sink and a fifth eval framework stay out of scope. Chat-turn tool selection remains covered by the routing evaluation; publishing tool-call results on the Evaluations page is not done.

## Consequences

A change that alters a scripted call sequence fails the worker test until the case file is regenerated from a fresh run. Promoted real runs are expectation-pinned at promotion time, so a person edits the file to what the run should have done before committing it.

## Supersedes

none
