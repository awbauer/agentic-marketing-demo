import { spawnSync } from "node:child_process";
import { report } from "./lib/report.mjs";
const mode = process.argv[2] ?? "full";
// CI runs each full-gate group in its own parallel job (.github/workflows/verify.yml).
// `pnpm verify` runs all of them in order, so a gate added to a group is covered in both places.
const groups = {
  checks: [
    "types:worker",
    "format:check",
    "lint",
    "typecheck",
    "sf:metadata:check",
    "hxl:check",
    "eval",
    "policies:check",
    "contracts:check",
    "docs:check",
    "prompts:check",
    "learn:check",
    "build",
    "build:gcp",
  ],
  unit: ["test:unit"],
  worker: ["test:worker"],
  gcp: ["test:gcp"],
};
const modes = {
  ...groups,
  full: Object.values(groups).flat(),
  fast: [
    "format:check",
    "lint",
    "typecheck",
    "test:unit",
    "test:gcp",
    "sf:metadata:check",
    "hxl:check",
    "policies:check",
    "contracts:check",
    "docs:check",
    "prompts:check",
    "learn:check",
  ],
};
if (!Object.hasOwn(modes, mode)) {
  console.error(`Unknown mode "${mode}". Use one of: ${Object.keys(modes).join(", ")}.`);
  process.exit(1);
}
const commands = modes[mode].map((script) => ["pnpm", script]);
const results = [];
for (const [command, ...args] of commands) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      CI: "true",
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? "/tmp/northstar-wrangler",
    },
  });
  results.push({ command: [command, ...args].join(" "), exitCode: result.status ?? 1 });
  if (result.status !== 0) break;
}
const status =
  results.length === commands.length && results.every((item) => item.exitCode === 0)
    ? "passed"
    : "failed";
await report(`verify-${mode}`, { status, results });
if (status !== "passed") process.exit(1);
console.log(`\nVerification ${mode} passed (${results.length} gates).`);
