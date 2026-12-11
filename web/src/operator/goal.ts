// The fixed 50-item judging Goal, reviewed in the browser against the pinned protocol's template
// (goal-template.json is generated from judging/protocol/terms.mjs). A Goal body is accepted only when it
// is byte-for-byte the canonical buildGoal(projectionUrl, projectionHash) and its projection hash is the
// one computed from the verified finalized snapshot for the active attempt. The returned Goal ID counts
// only when the operator service's admitted record names the same requestKey and attempt and shows the paid fee.
import T from "./goal-template.json";
import { canonicalJson, validateKind } from "./validate";

export const TASK_KEYS: readonly string[] = T.taskKeys;
export const TEMPLATE_HASH = T.templateHash;
export const PROJECTION_SCHEMA = T.projectionSchema;
export const REPORT_SCHEMA = T.reportSchema;
export const MAX_REPORT_BYTES = T.maxReportBytes;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** attemptContext() of judging/protocol/terms.mjs: decimal strings and lowercase hex, round 1. */
export interface AttemptContext { chain: string; contract: string; round: string; attempt: string; snapshot: string; rules: string }
export function attemptContext(chainId: number | bigint, contract: string, attempt: bigint | number, snapshot: string, rules: string): AttemptContext {
  if (BigInt(attempt) === 0n) throw new Error("No active attempt");
  if (!/^0x[0-9a-fA-F]{64}$/.test(snapshot) || !/^0x[0-9a-fA-F]{64}$/.test(rules)) throw new Error("snapshot and rules must be 32-byte hex");
  return { chain: BigInt(chainId).toString(), contract: contract.toLowerCase(), round: "1", attempt: BigInt(attempt).toString(), snapshot: snapshot.toLowerCase(), rules: rules.toLowerCase() };
}

export interface GoalInput { objective: string; brief: string; items: { key: string; vars: { task: string } }[]; output: { format: string; maxBytes: number }; researchOnly: true; workers: 50 }

export const projectionUrlOk = (u: string) => {
  if (!/^https:\/\/[A-Za-z0-9./_%~-]+$/.test(u) || u.length > 512) return false;
  try { return new URL(u).href === u; } catch { return false; }
};

/** buildGoal() of judging/protocol/terms.mjs. */
export function buildGoal(projectionUrl: string, projectionHash: string): GoalInput {
  if (!projectionUrlOk(projectionUrl)) throw new Error("Expected a public HTTPS projection URL");
  if (!/^0x[0-9a-fA-F]{64}$/.test(projectionHash)) throw new Error("Expected a 32-byte projection hash");
  const t = T.template;
  return {
    objective: t.objective,
    brief: t.brief.replaceAll("{{projectionurl}}", projectionUrl).replaceAll("{{projectionhash}}", projectionHash.toLowerCase()),
    items: TASK_KEYS.map((taskKey) => ({ key: taskKey, vars: { task: taskKey } })),
    output: t.output as GoalInput["output"], researchOnly: true, workers: 50,
  };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BRIEF = new RegExp(`^${T.template.brief.split(/(\{\{projectionurl\}\}|\{\{projectionhash\}\})/).map((part) =>
  part === "{{projectionurl}}" ? "(https://\\S+?)" : part === "{{projectionhash}}" ? "(0x[0-9a-f]{64})" : esc(part)).join("")}$`, "s");

export interface GoalReview {
  ok: boolean; errors: string[]; requestKey: string | null; projectionUrl: string | null; projectionHash: string | null; input: GoalInput | null;
}

/** Validate a goal.start request {requestKey, action, input} against the fixed template and the expected projection hash. */
export function reviewGoalBody(body: unknown, expectedProjectionHash: string | null): GoalReview {
  const errors = validateKind("goal-body", body);
  const out: GoalReview = { ok: false, errors, requestKey: null, projectionUrl: null, projectionHash: null, input: null };
  if (errors.length) return out;
  const b = body as { requestKey: string; input: GoalInput };
  out.requestKey = b.requestKey; out.input = b.input;
  const m = BRIEF.exec(b.input.brief);
  if (!m) { errors.push("The brief is not the fixed template with one projection URL and hash."); return out; }
  out.projectionUrl = m[1]; out.projectionHash = m[2];
  let expected: GoalInput | null = null;
  try { expected = buildGoal(m[1], m[2]); } catch (e) { errors.push((e as Error).message); return out; }
  if (canonicalJson(expected) !== canonicalJson(b.input)) errors.push(`The body differs from the fixed template ${TEMPLATE_HASH} with this projection.`);
  if (TASK_KEYS.some((k, i) => b.input.items[i]?.key !== k)) errors.push("Items must be judge-01 to judge-50 in order.");
  if (!expectedProjectionHash) errors.push("No verified finalized snapshot and active attempt to compute the projection hash from.");
  else if (expectedProjectionHash.toLowerCase() !== m[2]) errors.push(`Projection hash ${m[2]} is not the verified snapshot's ${expectedProjectionHash}.`);
  out.ok = errors.length === 0;
  return out;
}

export interface Admission { ok: boolean; errors: string[]; jobId: string | null; feeApproved: boolean; payer: string | null }

/** The service's admitted goal record (GET /v1/judging-requests/:id) for exactly the reviewed request and the active attempt. */
export function reviewAdmission(rec: unknown, goal: GoalReview | null, activeAttempt: bigint): Admission {
  const errors = rec == null ? ["Import the service's admitted goal request record (GET /v1/judging-requests/:id)."] : validateKind("service-judging-request", rec);
  const out: Admission = { ok: false, errors, jobId: null, feeApproved: false, payer: null };
  if (errors.length) return out;
  const r = rec as { step: string; status: string; requestKey?: string; attempt?: string | number; jobId?: string | null; payment?: unknown; payer?: string | null };
  if (r.step !== "goal" || r.status !== "admitted") errors.push(`Record is ${r.step}/${r.status}, not an admitted goal.`);
  if (!r.jobId || !UUID.test(r.jobId)) errors.push("No returned Goal ID.");
  if (!goal?.ok) errors.push("The Goal body has not passed review.");
  else if (r.requestKey !== goal.requestKey) errors.push(`Record requestKey ${r.requestKey ?? "none"} is not the reviewed body's ${goal.requestKey}.`);
  if (r.attempt == null || BigInt(r.attempt) !== activeAttempt) errors.push(`Record is for attempt ${r.attempt ?? "none"}, the active attempt is ${activeAttempt}.`);
  out.payer = r.payer ?? null;
  out.feeApproved = r.payment != null && !!r.payer;
  if (!out.feeApproved) errors.push("No paid fee recorded for this request.");
  out.jobId = r.jobId ?? null;
  out.ok = errors.length === 0;
  return out;
}

/** uuidWord() of service/src/attestation.mjs: the oracle's bytes32 for a request or panel job UUID. */
export const uuidWord = (uuid: string) => `0x${uuid.replaceAll("-", "").toLowerCase().padEnd(64, "0")}` as `0x${string}`;
