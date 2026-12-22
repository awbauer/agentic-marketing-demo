import { env, SELF } from "cloudflare:test";
import { TEAM_AGENTS } from "@northstar/architecture";
import {
  checkToolCalls,
  compactTrace,
  type ToolCallCase,
  ToolCallCaseSchema,
  toolSteps,
} from "@northstar/evals/tool-calls";
import { beforeAll, describe, expect, it } from "vitest";
import { ArchitectureStore } from "./architecture/store";
import { createArchitectureTables } from "./worker.test-helpers";

// biome-ignore lint/suspicious/noExplicitAny: parsed responses are untyped JSON in these tests
type Json = Record<string, any>;

// The recorded cases `pnpm eval` checks, run again here against fresh runs on the scripted model:
// the same expectations must hold on what the code does now, and the call sequence must still be
// the recorded one. When a change legitimately alters it, regenerate the case file from a fresh
// run with `pnpm eval:promote` (see docs/decisions/ADR-024-tool-call-evals.md).
const files = import.meta.glob("../../../packages/evals/cases/tool-calls/*.json", {
  eager: true,
  import: "default",
}) as Record<string, unknown>;
const cases = Object.values(files).map((file) => ToolCallCaseSchema.parse(file));
const allowed = Object.fromEntries(TEAM_AGENTS.map((agent) => [agent.id, agent.tools]));

const post = (path: string, json: unknown, persona = "marketer") =>
  SELF.fetch(`http://example.com${path}`, {
    method: "POST",
    headers: { "x-persona": persona, "content-type": "application/json" },
    body: JSON.stringify(json),
  });
const events = async (response: Response) =>
  (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Json);

/** Runs a brief, and for a lifecycle approves every gate with the first option, as a person would. */
async function run(body: Json) {
  let all = await events(await post("/api/arch/team/runs", body));
  const id = all[0]?.id as string;
  for (let turn = 0; turn < 40 && body.mode === "lifecycle"; turn++) {
    const waiting = [...all].reverse().find((event) => event.type === "await-person");
    const at = waiting ? all.lastIndexOf(waiting) : -1;
    if (!waiting || all.slice(at + 1).some((e) => e.type === "decided" || e.type === "error"))
      break;
    all = [
      ...all,
      ...(await events(
        await post(
          `/api/arch/team/runs/${id}/decide`,
          {
            gate: waiting.gate,
            decision: "approve",
            note: "",
            ...(waiting.options?.length ? { choice: waiting.options[0].id } : {}),
          },
          waiting.persona,
        ),
      )),
    ];
  }
  return toolSteps(all);
}

const SCENARIOS: Record<string, () => Promise<Json>> = {
  "squad-coastline": async () => ({ briefId: "coastline-winter-warmup" }),
  "squad-harborstone": async () => ({ briefId: "harborstone-cash-at-work" }),
  "lifecycle-lumera": async () => ({ briefId: "lumera-hf-awareness", mode: "lifecycle" }),
  "constrained-planner": async () => {
    // Constrained to reads, the media planner is not offered its save.
    await new ArchitectureStore(env.APP_DB, "local-evaluator").setLifecycle(
      "channel-planner",
      "constrain",
      "Reads only.",
      new Date().toISOString(),
    );
    return { briefId: "coastline-winter-warmup" };
  },
};

beforeAll(async () => {
  await createArchitectureTables(env.APP_DB);
});

describe("tool-call cases against fresh scripted runs", () => {
  it("has a scenario for every scripted case", () => {
    const scripted = (cases as ToolCallCase[]).filter((item) =>
      item.source.startsWith("scripted:"),
    );
    expect(scripted.map((item) => item.id).sort()).toEqual(Object.keys(SCENARIOS).sort());
  });

  for (const testCase of cases.filter((item) => item.source.startsWith("scripted:"))) {
    it(`${testCase.id}: ${testCase.title}`, async () => {
      const scenario = SCENARIOS[testCase.id];
      if (!scenario) throw new Error(`No scenario for ${testCase.id}.`);
      const trace = await run(await scenario());
      expect(checkToolCalls(trace, testCase.expect, allowed)).toEqual([]);
      expect(compactTrace(trace)).toEqual(compactTrace(testCase.trace));
      // Restore anything the scenario changed.
      await new ArchitectureStore(env.APP_DB, "local-evaluator").setLifecycle(
        "channel-planner",
        "monitor",
        "Restored.",
        new Date().toISOString(),
      );
    });
  }
});
