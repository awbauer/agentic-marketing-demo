// Turns a run into a tool-call regression case (packages/evals/cases/tool-calls), which replays the
// run's calls through the current code.
//
// Usage: pnpm eval:promote --run <libraryRunId> [--base http://localhost:5174] [--persona marketer]
//        pnpm eval:promote --file run.json            (a library response, or an array of events)
//          --id <case-id> [--title "..."] [--forbid tool,tool] [--require agent.tool,tool]
//          [--constrain agent,agent] [--out packages/evals/cases/tool-calls] [--force]
//        pnpm eval:promote --refresh <case-id> --file trace.json
//          Replaces only the recorded trace (and decisions, from an event log) of an existing case.
//
// Without --forbid and --require the case pins what the run did: its successful calls in order and
// its refusals. For a bad run, name the tools that must not succeed (--forbid) or the attempted
// calls that must (--require), then fix the code; the case fails until it does. This catches bugs in
// the gateway and services, not a model choosing the wrong call. --constrain names agents that were
// constrained to reads during the run, which the event log does not say. Review the written file and
// add `inputs` checks before committing it.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  caseFromTrace,
  replayFrom,
  ToolCallCaseSchema,
  toolSteps,
} from "../packages/evals/src/tool-calls.ts";

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] && !args[at + 1].startsWith("--") ? args[at + 1] : undefined;
};
const list = (name) =>
  (option(name) ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const id = option("refresh") ?? option("id");
if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id))
  fail("Give --id as lowercase letters, digits and dashes.");

let body;
let source;
if (option("file")) {
  body = JSON.parse(await readFile(resolve(option("file")), "utf8"));
  source = `file:${option("file").split("/").pop()}`;
} else if (option("run")) {
  const base = (option("base") ?? "http://localhost:5174").replace(/\/$/, "");
  const response = await fetch(
    `${base}/api/arch/team/library/${encodeURIComponent(option("run"))}`,
    {
      headers: { "x-persona": option("persona") ?? "marketer" },
    },
  );
  if (!response.ok) fail(`Library run ${option("run")}: ${response.status}`);
  body = await response.json();
  source = `library:${option("run")}`;
} else fail("Give --run <id> or --file <path>.");

const events = Array.isArray(body) ? body : body.events;
const directory = resolve(option("out") ?? "packages/evals/cases/tool-calls");
const path = resolve(directory, `${id}.json`);
const save = async (testCase) => {
  await mkdir(directory, { recursive: true });
  await writeFile(path, `${JSON.stringify(testCase, null, 2)}\n`);
  console.log(`Wrote ${path}: ${testCase.trace.length} calls.`);
};

if (option("refresh")) {
  const existing = JSON.parse(await readFile(path, "utf8"));
  const trace = Array.isArray(events) ? toolSteps(events) : body.trace;
  const decisions = Array.isArray(events) ? replayFrom(events).decisions : undefined;
  await save(
    ToolCallCaseSchema.parse({
      ...existing,
      trace,
      replay: { ...existing.replay, ...(decisions ? { decisions } : {}) },
    }),
  );
  process.exit(0);
}

if (!Array.isArray(events)) fail("No event log found.");
const start = events.find((event) => event.type === "start");
const mode = (body.mode ?? start?.mode ?? "squad") === "lifecycle" ? "lifecycle" : "squad";
const trace = toolSteps(events);
if (trace.length === 0) fail("The run has no tool calls.");
if (existsSync(path) && !args.includes("--force"))
  fail(`${path} exists; pass --force to replace it.`);

const require = list("require").map((item) => {
  const [first, second] = item.split(".");
  return second ? { agent: first, tool: second } : { tool: first };
});
await save(
  caseFromTrace({
    id,
    title: option("title") ?? body.title ?? id,
    source,
    mode,
    replay: replayFrom(events, list("constrain")),
    trace,
    forbid: list("forbid"),
    require,
  }),
);
