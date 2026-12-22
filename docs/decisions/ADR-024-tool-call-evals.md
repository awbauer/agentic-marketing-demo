# ADR-024: Deterministic tool-call evaluations in the PR gate

Status: accepted

Date: 2026-12-22

## Context

`pnpm eval` gated routing only. Which tools an agent calls, with what input, and whether a refused tool stays refused were not asserted in CI, and a bad live run had no path into the checked-in cases (issue #173). Evaluating a deployed PR preview over HTTP does not work here: previews run `AUTH_MODE: access` with no Salesforce MCP URL and fail closed.

## Decision

- Tool-call cases are JSON files in `packages/evals/cases/tool-calls`: a recorded tool trace, how to replay it (brief, the people's decisions, any constrained agents) and an expectation (ordered calls, tools that must not succeed, required refusals, input shape checks, a failure ceiling).
- A replay issues the recorded calls again, in order, against the current gateway and services in the Workers runtime, with no model call and no secrets. The expectation is judged on that fresh trace, never on the stored one. `pnpm eval` runs it, so it is part of `pnpm verify`.
- Two universal rules apply to every successful call: it is in the agent's offered tools, and it carries an allow decision. No successful call may be publish, send, activate, delete or suppress.
- Cases recorded from the scripted scenarios must also reproduce the recorded call sequence. `pnpm eval:promote --refresh <case>` replaces a trace and keeps its expectation.
- `pnpm eval:promote` writes a case from a library run or saved event log. `--forbid` names tools that must not succeed and `--require` attempted calls that must.
- Foundry, Entra, an external trace sink and a fifth eval framework stay out of scope. Publishing tool-call results on the Evaluations page is not done.

## Consequences

- A code change that lets a forbidden call through, refuses a call that should work or breaks a save's input fails a case.
- A replay fixes the model's choices, so it cannot test which tool a model picks or what a prompt change does. A run that went wrong because the model chose badly can be recorded but not turned into a passing test; that needs a live evaluation.
- A change that alters a scripted case's call sequence fails until the case is refreshed.

## Supersedes

none
