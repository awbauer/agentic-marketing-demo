import { env, SELF } from "cloudflare:test";
import { TEAM_AGENTS } from "@northstar/architecture";
import {
  checkToolCalls,
  compactTrace,
  ToolCallCaseSchema,
  toolSteps,
} from "@northstar/evals/tool-calls";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ArchitectureStore } from "./architecture/store";
import { replayCalls } from "./team/scripted";
import { createArchitectureTables } from "./worker.test-helpers";

// biome-ignore lint/suspicious/noExplicitAny: parsed responses are untyped JSON in these tests
type Json = Record<string, any>;

// Every case in packages/evals/cases/tool-calls, replayed: its recorded calls are issued again, in
// order, against the current gateway and services, and its expectation must hold on that fresh
// trace. `pnpm eval` runs this file. Cases recorded from the scripted scenarios must also make the
// recorded sequence; promoted runs need not, since a fix may change what their calls do (ADR-024).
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

/** Replays a case: starts its run and gives the recorded decisions. */
async function run({ mode, replay, trace }: (typeof cases)[number]) {
  replayCalls(trace);
  for (const agent of replay.constrain)
    await new ArchitectureStore(env.APP_DB, "local-evaluator").setLifecycle(
      agent,
      "constrain",
      "Reads only.",
      new Date().toISOString(),
    );
  let all = await events(
    await post("/api/arch/team/runs", {
      briefId: replay.briefId,
      mode,
      seededFlaw: replay.seededFlaw,
    }),
  );
  const id = all[0]?.id as string;
  for (const { persona, ...decision } of replay.decisions)
    all = [
      ...all,
      ...(await events(await post(`/api/arch/team/runs/${id}/decide`, decision, persona))),
    ];
  return toolSteps(all);
}

beforeAll(async () => {
  await createArchitectureTables(env.APP_DB);
});

describe("tool-call cases, replayed", () => {
  afterEach(async () => {
    replayCalls(null);
    const store = new ArchitectureStore(env.APP_DB, "local-evaluator");
    for (const agent of new Set(cases.flatMap((item) => item.replay.constrain)))
      await store.setLifecycle(agent, "monitor", "Restored.", new Date().toISOString());
  });

  it("has cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const testCase of cases) {
    it(testCase.id, async () => {
      const trace = await run(testCase);
      expect(checkToolCalls(trace, testCase.expect, allowed)).toEqual([]);
      if (testCase.source.startsWith("scripted:"))
        expect(
          compactTrace(trace),
          `If this change is intended, save this to a file and run pnpm eval:promote --refresh ${testCase.id} --file <it>:\n${JSON.stringify({ trace })}`,
        ).toEqual(compactTrace(testCase.trace));
    });
  }
});
