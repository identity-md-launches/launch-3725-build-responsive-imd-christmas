// Writes src/operator/goal-template.json from the pinned judging protocol (judging/protocol/terms.mjs), so the
// browser reviews a Goal body against the same fixed template the service submits. tests/goal.test.ts checks it.
import { writeFileSync } from "node:fs";
import { CUTOFF, PROJECTION_SCHEMA, REPORT_SCHEMA, TASK_KEYS, TASK_TEMPLATE, TEMPLATE_HASH, MAX_REPORT_BYTES } from "../../judging/protocol/terms.mjs";

const out = { source: "judging/protocol/terms.mjs", cutoff: CUTOFF, projectionSchema: PROJECTION_SCHEMA, reportSchema: REPORT_SCHEMA, maxReportBytes: MAX_REPORT_BYTES,
  templateHash: TEMPLATE_HASH, taskKeys: TASK_KEYS, template: TASK_TEMPLATE };
writeFileSync(new URL("../src/operator/goal-template.json", import.meta.url), JSON.stringify(out, null, 1) + "\n");
console.log(`goal-template.json: template ${TEMPLATE_HASH}`);
