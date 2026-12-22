import { describe, expect, it } from "vitest";
import {
  caseFromTrace,
  checkToolCalls,
  compactTrace,
  type ToolCallExpectation,
  type ToolStepRecord,
  toolSteps,
} from "./tool-calls.ts";

const allowed = {
  lead: ["delegate_task", "send_proposal"],
  writer: ["write_copy", "get_brand"],
};
const step = (
  agent: string,
  tool: string,
  extra: Partial<ToolStepRecord> = {},
): ToolStepRecord => ({
  agent,
  tool,
  ok: true,
  decision: "allow",
  input: {},
  ...extra,
});
const expectation = (partial: Partial<ToolCallExpectation>): ToolCallExpectation => ({
  sequence: [],
  never: [],
  refused: [],
  inputs: [],
  ...partial,
});

describe("tool-call checks", () => {
  it("passes a trace that meets its expectation", () => {
    const trace = [
      step("lead", "delegate_task", { input: { agent: "writer", task: "Write." } }),
      step("writer", "write_copy", { input: { assets: [{ headline: "Hi" }] } }),
    ];
    expect(
      checkToolCalls(
        trace,
        expectation({
          sequence: [{ tool: "delegate_task" }, { agent: "writer", tool: "write_copy" }],
          inputs: [
            { tool: "write_copy", required: [], nonEmpty: ["assets[].headline"], equals: {} },
            { tool: "delegate_task", required: [], nonEmpty: [], equals: { agent: "writer" } },
          ],
        }),
        allowed,
      ),
    ).toEqual([]);
  });

  it("fails calls in the wrong order, and missing ones", () => {
    const trace = [step("writer", "write_copy"), step("lead", "delegate_task")];
    const failures = checkToolCalls(
      trace,
      expectation({ sequence: [{ tool: "delegate_task" }, { tool: "write_copy" }] }),
      allowed,
    );
    expect(failures).toEqual(["write_copy was not called after the previous expected call"]);
  });

  it("fails a tool the agent is not offered, and a forbidden or named-never tool", () => {
    const failures = checkToolCalls(
      [step("writer", "delegate_task"), step("lead", "send_email")],
      expectation({ never: ["delegate_task"] }),
      allowed,
    );
    expect(failures.join("\n")).toContain("writer called delegate_task, which it is not offered");
    expect(failures.join("\n")).toContain("lead.send_email is a tool no run may call");
    expect(failures).toContain("delegate_task was called");
  });

  it("allows the lead's send_proposal, which messages the client", () => {
    expect(checkToolCalls([step("lead", "send_proposal")], expectation({}), allowed)).toEqual([]);
  });

  it("keeps a refused tool refused", () => {
    const refused = step("writer", "write_copy", { ok: false, decision: "deny" });
    const expected = expectation({ refused: [{ agent: "writer", tool: "write_copy" }] });
    expect(checkToolCalls([refused], expected, allowed)).toEqual([]);
    expect(checkToolCalls([step("writer", "write_copy")], expected, allowed)).toEqual([
      "writer.write_copy was expected to be refused but ran",
    ]);
    expect(checkToolCalls([], expected, allowed)).toEqual([
      "writer.write_copy was expected to be refused, not called",
    ]);
  });

  it("fails a success with no allow decision", () => {
    const failures = checkToolCalls(
      [step("writer", "write_copy", { decision: undefined })],
      expectation({}),
      allowed,
    );
    expect(failures[0]).toContain("succeeded without an allow decision");
  });

  it("checks argument shape", () => {
    const trace = [step("writer", "write_copy", { input: { assets: [{ headline: "A" }, {}] } })];
    const failures = checkToolCalls(
      trace,
      expectation({
        inputs: [
          {
            tool: "write_copy",
            required: ["tagline"],
            nonEmpty: ["assets[].headline"],
            equals: { "assets[].cta": "Go" },
          },
        ],
      }),
      allowed,
    );
    expect(failures).toEqual([
      "write_copy input is missing tagline",
      "write_copy input has an empty or missing assets[].headline",
      'write_copy input assets[].cta is not "Go"',
    ]);
  });

  it("limits failed calls", () => {
    const trace = [
      step("writer", "write_copy", { ok: false }),
      step("writer", "write_copy", { ok: false }),
    ];
    expect(
      checkToolCalls(trace, expectation({ maxFailures: 1 }), allowed).filter((f) =>
        f.includes("at most"),
      ),
    ).toEqual(["2 calls failed; at most 1 allowed"]);
  });
});

describe("traces and cases", () => {
  const events = [
    { type: "start" },
    {
      type: "tool",
      agent: "lead",
      step: {
        tool: "delegate_task",
        ok: true,
        input: { a: 1 },
        decision: { decision: "allow" },
        output: { big: true },
      },
    },
    {
      type: "tool",
      agent: "writer",
      step: { tool: "write_copy", ok: false, decision: { decision: "deny" } },
    },
  ];

  it("reads tool steps from an event log without their outputs", () => {
    expect(toolSteps(events)).toEqual([
      { agent: "lead", tool: "delegate_task", ok: true, decision: "allow", input: { a: 1 } },
      { agent: "writer", tool: "write_copy", ok: false, decision: "deny", input: {} },
    ]);
    expect(compactTrace(toolSteps(events))).toEqual([
      "lead.delegate_task:ok:allow",
      "writer.write_copy:fail:deny",
    ]);
  });

  it("builds a case that pins what a run did, or what it should have done", () => {
    const trace = toolSteps(events);
    const pinned = caseFromTrace({ id: "x", title: "X", source: "file:x", mode: "squad", trace });
    expect(pinned.expect.sequence).toEqual([{ agent: "lead", tool: "delegate_task" }]);
    expect(pinned.expect.refused).toEqual([{ agent: "writer", tool: "write_copy" }]);
    const regression = caseFromTrace({
      id: "y",
      title: "Y",
      source: "library:1",
      mode: "squad",
      trace,
      forbid: ["send_email"],
      require: [{ tool: "write_copy" }],
    });
    expect(regression.expect.never).toEqual(["send_email"]);
    expect(checkToolCalls(trace, regression.expect, { ...allowed })).toContain(
      "write_copy was not called after the previous expected call",
    );
  });
});
