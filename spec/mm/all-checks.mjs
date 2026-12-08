// Runs every MM/1 check in order and reports a single status.
//
// The checks are deliberately separate files because they fail for different
// reasons and a reader should be able to run just one. This wrapper exists so
// CI and contributors have one command.
//
// Run: node all-checks.mjs

import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const checks = [
  ["doc/registry consistency", "check.mjs"],
  ["schema <-> prose agreement", "schema-check.mjs"],
  ["executable payload vectors", "vectors.mjs"],
  ["state machine table <-> prose", "sm-check.mjs"],
  ["state machine behaviour", "sm-vectors.mjs"],
  ["end-to-end protocol simulation", "sim.mjs"],
];

let failed = 0;
const results = [];

for (const [label, file] of checks) {
  const r = spawnSync(process.execPath, [file], { cwd: here, encoding: "utf8" });
  const ok = r.status === 0;
  if (!ok) failed++;
  results.push({ label, file, ok, out: (r.stdout || "") + (r.stderr || "") });
}

for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}  (${r.file})`);
}
console.log("");

if (failed) {
  for (const r of results.filter((x) => !x.ok)) {
    console.log(`----- ${r.file} -----`);
    console.log(r.out.trim());
    console.log("");
  }
  console.log(`${failed} of ${checks.length} check group(s) failed.`);
  process.exit(1);
}

console.log(`All ${checks.length} check groups passed.`);
