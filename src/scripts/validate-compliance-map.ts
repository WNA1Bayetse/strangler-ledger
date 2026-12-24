import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

interface ComplianceControl {
  controlId: string;
  title: string;
  status: string;
  implementation: string[];
  verification: string[];
}

interface ComplianceMap {
  version: string;
  frameworks: Record<string, ComplianceControl[]>;
}

const configPath = resolve(process.cwd(), "config/compliance-controls.json");
const raw = readFileSync(configPath, "utf8");
const parsed = JSON.parse(raw) as ComplianceMap;

let errors = 0;
let totalControls = 0;

for (const [framework, controls] of Object.entries(parsed.frameworks)) {
  for (const ctrl of controls) {
    totalControls += 1;
    for (const ref of [...ctrl.implementation, ...ctrl.verification]) {
      const target = resolve(process.cwd(), ref);
      if (!existsSync(target)) {
        console.error(`[FAIL] ${framework}/${ctrl.controlId}: missing referenced file '${ref}'`);
        errors += 1;
      }
    }
  }
}

if (errors > 0) {
  console.error(`Compliance map validation failed with ${errors} missing file reference(s).`);
  process.exit(1);
}

console.log(
  `[OK] Validated ${totalControls} controls across ${Object.keys(parsed.frameworks).length} regulatory frameworks.`,
);
