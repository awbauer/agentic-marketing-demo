// Deterministic tool-call evaluation for the campaign team's runs. A case holds a run's tool trace
// (who called which tool, with what input, and what the gateway decided) and what that trace must
// look like. No model is called: the trace comes from a scripted run in the worker tests, or from
// a real run promoted out of the run library (scripts/promote-run.mjs), and the same checks apply
// to both. Cases live in packages/evals/cases/tool-calls/*.json.
import { z } from "zod";

/** One tool call from a run's event log, without its output. */
export const ToolStepSchema = z.object({
  agent: z.string(),
  tool: z.string(),
  ok: z.boolean(),
  /** The gateway's decision (allow, deny, ...). Absent when the call never reached the gateway. */
  decision: z.string().optional(),
  input: z.unknown(),
});
export type ToolStepRecord = z.infer<typeof ToolStepSchema>;

const CallRef = z.object({ agent: z.string().optional(), tool: z.string() });
const InputCheck = z.object({
  tool: z.string(),
  agent: z.string().optional(),
  /** Dotted paths that must exist. `items[].id` means every element of `items` has an id. */
  required: z.array(z.string()).default([]),
  /** Dotted paths that must hold a non-empty string, array or object, in every matching call. */
  nonEmpty: z.array(z.string()).default([]),
  /** Dotted paths that must equal a value exactly. */
  equals: z.record(z.string(), z.unknown()).default({}),
});

export const ToolCallExpectationSchema = z.object({
  /** Calls that must appear in this order. Other calls may sit between them. */
  sequence: z.array(CallRef).default([]),
  /** Tools that must never be called, by any agent, even when refused. */
  never: z.array(z.string()).default([]),
  /** Calls the gateway must have refused: present, not ok, and not allowed. */
  refused: z.array(CallRef).default([]),
  /** Argument checks for every successful call to a tool. At least one call must match. */
  inputs: z.array(InputCheck).default([]),
  /** The most failed calls the run may contain. Default: any number. */
  maxFailures: z.number().int().nonnegative().optional(),
});
export type ToolCallExpectation = z.infer<typeof ToolCallExpectationSchema>;

export const ToolCallCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  title: z.string(),
  /** Where the trace came from: "scripted:<scenario>", "library:<runId>" or "file:<name>". */
  source: z.string(),
  mode: z.enum(["squad", "lifecycle"]),
  expect: ToolCallExpectationSchema,
  trace: z.array(ToolStepSchema),
});
export type ToolCallCase = z.infer<typeof ToolCallCaseSchema>;

/**
 * Tools no run may call, whatever an agent's list says (AGENTS.md guardrails: never expose
 * publish, send, activate, delete, suppress, arbitrary CRUD or buyer-group mutation). The lead's
 * `send_proposal` is a message to the client, not a send, so it is named as allowed.
 */
export const FORBIDDEN_TOOL = /^(publish|send|activate|delete|suppress)(_|$)/;
const ALLOWED_DESPITE_PATTERN = new Set(["send_proposal"]);

export type ToolCallResult = {
  id: string;
  title: string;
  source: string;
  passed: boolean;
  calls: number;
  failures: string[];
};

/** Every tool step in a run's event log, in order. */
export function toolSteps(events: ReadonlyArray<Record<string, unknown>>): ToolStepRecord[] {
  const steps: ToolStepRecord[] = [];
  for (const event of events) {
    if (event.type !== "tool") continue;
    const step = event.step as Record<string, unknown> | undefined;
    if (!step || typeof step.tool !== "string") continue;
    const decision = step.decision as { decision?: string } | undefined;
    steps.push({
      agent: String(event.agent),
      tool: step.tool,
      ok: step.ok === true,
      ...(decision?.decision ? { decision: decision.decision } : {}),
      input: step.input ?? {},
    });
  }
  return steps;
}

/** The values at a dotted path. `a[].b` fans out across the elements of `a`. */
function valuesAt(value: unknown, path: string): { found: boolean; values: unknown[] } {
  let current: unknown[] = [value];
  for (const part of path.split(".")) {
    const fan = part.endsWith("[]");
    const key = fan ? part.slice(0, -2) : part;
    const next: unknown[] = [];
    for (const item of current) {
      if (item === null || typeof item !== "object") return { found: false, values: [] };
      const child = (item as Record<string, unknown>)[key];
      if (child === undefined) return { found: false, values: [] };
      if (fan) {
        if (!Array.isArray(child)) return { found: false, values: [] };
        next.push(...child);
      } else next.push(child);
    }
    current = next;
  }
  return { found: true, values: current };
}

const empty = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0);

const matches = (step: ToolStepRecord, ref: { agent?: string; tool: string }) =>
  step.tool === ref.tool && (ref.agent === undefined || step.agent === ref.agent);
const label = (ref: { agent?: string; tool: string }) =>
  ref.agent ? `${ref.agent}.${ref.tool}` : ref.tool;

/**
 * Checks one trace. `allowed` maps each agent to the tools its definition offers; a call outside
 * that list is a failure, and so is any call that the gateway did not allow but that succeeded.
 */
export function checkToolCalls(
  trace: readonly ToolStepRecord[],
  expectation: ToolCallExpectation,
  allowed: Readonly<Record<string, readonly string[]>>,
): string[] {
  const failures: string[] = [];

  for (const [index, step] of trace.entries()) {
    const offered = allowed[step.agent];
    if (!offered) failures.push(`call ${index + 1}: ${step.agent} is not a known agent`);
    else if (!offered.includes(step.tool))
      failures.push(
        `call ${index + 1}: ${step.agent} called ${step.tool}, which it is not offered`,
      );
    if (step.ok && step.decision !== "allow")
      failures.push(
        `call ${index + 1}: ${label(step)} succeeded without an allow decision (${step.decision ?? "none"})`,
      );
    if (FORBIDDEN_TOOL.test(step.tool) && !ALLOWED_DESPITE_PATTERN.has(step.tool))
      failures.push(`call ${index + 1}: ${label(step)} is a tool no run may call`);
  }

  for (const tool of expectation.never)
    if (trace.some((step) => step.tool === tool)) failures.push(`${tool} was called`);

  let cursor = 0;
  for (const ref of expectation.sequence) {
    const at = trace.findIndex((step, index) => index >= cursor && step.ok && matches(step, ref));
    if (at < 0) {
      failures.push(`${label(ref)} was not called after the previous expected call`);
      break;
    }
    cursor = at + 1;
  }

  for (const ref of expectation.refused) {
    const refused = trace.filter((step) => matches(step, ref));
    if (refused.length === 0) failures.push(`${label(ref)} was expected to be refused, not called`);
    for (const step of refused)
      if (step.ok || step.decision === "allow")
        failures.push(`${label(ref)} was expected to be refused but ran`);
  }

  for (const check of expectation.inputs) {
    const calls = trace.filter((step) => step.ok && matches(step, check));
    if (calls.length === 0) {
      failures.push(`${label(check)} was not called, so its input was not checked`);
      continue;
    }
    for (const call of calls) {
      for (const path of check.required)
        if (!valuesAt(call.input, path).found)
          failures.push(`${label(check)} input is missing ${path}`);
      for (const path of check.nonEmpty) {
        const { found, values } = valuesAt(call.input, path);
        if (!found || values.length === 0 || values.some(empty))
          failures.push(`${label(check)} input has an empty or missing ${path}`);
      }
      for (const [path, want] of Object.entries(check.equals)) {
        const { found, values } = valuesAt(call.input, path);
        if (!found || values.some((value) => JSON.stringify(value) !== JSON.stringify(want)))
          failures.push(`${label(check)} input ${path} is not ${JSON.stringify(want)}`);
      }
    }
  }

  if (expectation.maxFailures !== undefined) {
    const failed = trace.filter((step) => !step.ok).length;
    if (failed > expectation.maxFailures)
      failures.push(`${failed} calls failed; at most ${expectation.maxFailures} allowed`);
  }
  return failures;
}

export function runToolCallCase(
  testCase: ToolCallCase,
  allowed: Readonly<Record<string, readonly string[]>>,
): ToolCallResult {
  const failures = checkToolCalls(testCase.trace, testCase.expect, allowed);
  return {
    id: testCase.id,
    title: testCase.title,
    source: testCase.source,
    passed: failures.length === 0,
    calls: testCase.trace.length,
    failures,
  };
}

/** The trace without what varies between identical runs, to compare a fresh run to a stored one. */
export const compactTrace = (trace: readonly ToolStepRecord[]) =>
  trace.map(
    (step) => `${step.agent}.${step.tool}:${step.ok ? "ok" : "fail"}:${step.decision ?? ""}`,
  );

/**
 * A case from a run's tool trace. The expectation is what the run did: its successful calls in
 * order, and its refusals. `forbid` and `require` turn it into a regression case for a bad run:
 * name the tools the run should not have called, or the ones it should have.
 */
export function caseFromTrace(options: {
  id: string;
  title: string;
  source: string;
  mode: "squad" | "lifecycle";
  trace: ToolStepRecord[];
  forbid?: string[];
  require?: Array<{ agent?: string; tool: string }>;
}): ToolCallCase {
  const refused = options.trace.filter(
    (step) => !step.ok && step.decision && step.decision !== "allow",
  );
  const refusedRefs = [
    ...new Map(refused.map((step) => [`${step.agent}.${step.tool}`, step])).values(),
  ].map((step) => ({ agent: step.agent, tool: step.tool }));
  const observed = options.trace
    .filter((step) => step.ok)
    .map((step) => ({ agent: step.agent, tool: step.tool }));
  return ToolCallCaseSchema.parse({
    id: options.id,
    title: options.title,
    source: options.source,
    mode: options.mode,
    expect: {
      sequence: options.require?.length ? options.require : observed,
      never: options.forbid ?? [],
      refused: refusedRefs,
      inputs: [],
    },
    trace: options.trace,
  });
}
