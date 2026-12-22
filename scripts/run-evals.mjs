import { readdir, readFile } from "node:fs/promises";
import { TEAM_AGENTS } from "../packages/architecture/src/team.ts";
import { requestedToolName } from "../apps/edge/src/turn-policy.ts";
import { classifyPolicyIntent } from "../packages/contracts/src/index.ts";
import { routingCases } from "../packages/evals/src/cases.ts";
import { runToolCallCase, ToolCallCaseSchema } from "../packages/evals/src/tool-calls.ts";
import { report } from "./lib/report.mjs";

// The production routers: the policy router first, then the intent router. A prompt neither
// routes goes to the model, which this deterministic evaluation scores as unrouted.
function route(prompt) {
  const policyIntent = classifyPolicyIntent(prompt);
  if (policyIntent === "unsupported") return "unsupported";
  if (policyIntent === "confirmation-required") return "confirmation_required";
  return requestedToolName(prompt) ?? "model";
}
const results = routingCases.map((test) => ({
  ...test,
  actual: route(test.prompt),
  passed: route(test.prompt) === test.expected,
}));
const score = results.filter((result) => result.passed).length / results.length;
await report("evaluation", {
  status: score >= 0.9 ? "passed" : "failed",
  score,
  threshold: 0.9,
  total: results.length,
  mode: "production-policy-and-intent-routers",
  results,
});
console.log(
  `Routing evaluation: ${(score * 100).toFixed(0)}% (${results.filter((item) => item.passed).length}/${results.length}), threshold 90%.`,
);

// Tool-call evaluation: each case's recorded tool trace must meet its expectation, with every
// call inside the agent's offered tools and no call the gateway refused having run. Every case
// must pass; a regression case promoted from a bad run (pnpm eval:promote) is a case like any other.
const CASES_DIRECTORY = "packages/evals/cases/tool-calls";
const allowed = Object.fromEntries(TEAM_AGENTS.map((agent) => [agent.id, agent.tools]));
const toolCases = [];
for (const file of (await readdir(CASES_DIRECTORY)).filter((name) => name.endsWith(".json")).sort())
  toolCases.push(
    ToolCallCaseSchema.parse(JSON.parse(await readFile(`${CASES_DIRECTORY}/${file}`, "utf8"))),
  );
const toolResults = toolCases.map((testCase) => runToolCallCase(testCase, allowed));
const toolPassed = toolResults.filter((result) => result.passed).length;
const toolOk = toolResults.length > 0 && toolPassed === toolResults.length;
await report("tool-call-evaluation", {
  status: toolOk ? "passed" : "failed",
  total: toolResults.length,
  passed: toolPassed,
  mode: "recorded-tool-traces-against-expectations",
  results: toolResults,
});
console.log(`Tool-call evaluation: ${toolPassed}/${toolResults.length} cases passed.`);
for (const result of toolResults.filter((item) => !item.passed))
  for (const failure of result.failures) console.error(`  ${result.id}: ${failure}`);
if (score < 0.9 || !toolOk) process.exit(1);
