import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestedToolName } from "../apps/edge/src/turn-policy.ts";
import { classifyPolicyIntent } from "../packages/contracts/src/index.ts";
import { routingCases } from "../packages/evals/src/cases.ts";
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

// Tool-call evaluation: each case in packages/evals/cases/tool-calls is replayed through the current
// gateway and services in the Workers runtime, with no model call. Every case must pass.
const directory = await mkdtemp(join(tmpdir(), "tool-calls-"));
const output = join(directory, "results.json");
const replayRun = spawnSync(
  "pnpm",
  [
    "exec",
    "vitest",
    "run",
    "--config",
    "vitest.worker.config.ts",
    "team-tool-calls",
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${output}`,
  ],
  { stdio: "inherit" },
);
const replayed = await readFile(output, "utf8").then(JSON.parse, () => null);
await rm(directory, { recursive: true, force: true });
const toolResults = (replayed?.testResults ?? []).flatMap((file) =>
  file.assertionResults.map((item) => ({
    id: item.title,
    passed: item.status === "passed",
    failures: item.failureMessages,
  })),
);
const toolOk = replayRun.status === 0 && toolResults.length > 0;
await report("tool-call-evaluation", {
  status: toolOk ? "passed" : "failed",
  total: toolResults.length,
  passed: toolResults.filter((result) => result.passed).length,
  mode: "recorded-calls-replayed-through-current-code",
  results: toolResults,
});
if (score < 0.9 || !toolOk) process.exit(1);
