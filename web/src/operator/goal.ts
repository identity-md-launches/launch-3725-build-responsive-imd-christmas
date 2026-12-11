// The fixed 50-item judging Goal, reviewed in the browser against the pinned protocol's template
// (goal-template.json is generated from judging/protocol/terms.mjs). A Goal body is accepted only when it
// is byte-for-byte the canonical buildGoal(projectionUrl, projectionHash) and its projection hash is the
// one computed from the verified finalized snapshot for the active attempt. The returned Goal ID counts
// only when the operator service's admitted record names the same requestKey and attempt and shows the paid fee.
import T from "./goal-template.json";
import { decodeFunctionData, type Abi, type Hex } from "viem";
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

export interface Admission { ok: boolean; errors: string[]; jobId: string | null; feeApproved: boolean; payer: string | null; paymentTx: string | null }
export interface BindTarget { address: string; abi: Abi; chainId: number }

const ADDRESS = /^0x[0-9a-fA-F]{40}$/, TXHASH = /^0x[0-9a-fA-F]{64}$/;
/** A safe positive attempt number from the service's decimal string or integer, or null. Never throws. */
export function parseAttempt(v: unknown): bigint | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
  if (typeof v === "string" && /^[1-9][0-9]{0,15}$/.test(v)) { const n = BigInt(v); return n <= BigInt(Number.MAX_SAFE_INTEGER) ? n : null; }
  return null;
}
const goalBytes16 = (uuid: string) => `0x${uuid.replaceAll("-", "").toLowerCase()}`;

/**
 * The service's admitted goal record (GET /v1/judging-requests/:id, view() of service/src/judging.mjs) for exactly
 * the reviewed request and the active attempt. The fee counts only as payment {status: "confirmed", paid: true,
 * transactionHash} from a valid payer address; the record's ownerTransaction must decode, against the verified
 * ABI, to bindGoal(the returned Goal ID) on this contract. Anything malformed or contradictory is refused.
 */
export function reviewAdmission(rec: unknown, goal: GoalReview | null, activeAttempt: bigint, target?: BindTarget): Admission {
  const out: Admission = { ok: false, errors: [], jobId: null, feeApproved: false, payer: null, paymentTx: null };
  const errors = out.errors;
  try {
    errors.push(...(rec == null ? ["Import the service's admitted goal request record (GET /v1/judging-requests/:id)."] : validateKind("service-judging-request", rec)));
    if (errors.length) return out;
    const r = rec as { step: string; status: string; requestKey?: string; attempt?: unknown; jobId?: string | null; payment?: unknown; payer?: unknown; ownerTransaction?: unknown };
    if (r.step !== "goal" || r.status !== "admitted") errors.push(`Record is ${r.step}/${r.status}, not an admitted goal.`);
    if (!r.jobId || !UUID.test(r.jobId)) errors.push("No returned Goal ID.");
    if (!goal?.ok) errors.push("The Goal body has not passed review.");
    else if (r.requestKey !== goal.requestKey) errors.push(`Record requestKey ${r.requestKey ?? "none"} is not the reviewed body's ${goal.requestKey}.`);
    const attempt = parseAttempt(r.attempt);
    if (attempt == null) errors.push(`Record attempt ${JSON.stringify(r.attempt ?? null)} is not a positive integer.`);
    else if (attempt !== activeAttempt) errors.push(`Record is for attempt ${attempt}, the active attempt is ${activeAttempt}.`);
    const payer = typeof r.payer === "string" && ADDRESS.test(r.payer) ? r.payer.toLowerCase() : null;
    out.payer = payer;
    const pay = r.payment && typeof r.payment === "object" ? r.payment as { status?: unknown; paid?: unknown; transactionHash?: unknown } : null;
    const paid = !!pay && pay.status === "confirmed" && pay.paid === true && typeof pay.transactionHash === "string" && TXHASH.test(pay.transactionHash);
    if (!payer) errors.push(`Payer ${JSON.stringify(r.payer ?? null)} is not a wallet address.`);
    if (!paid) errors.push(`No confirmed payment for this request: payment is ${JSON.stringify(r.payment ?? null)}; need status "confirmed", paid true and a transaction hash.`);
    else out.paymentTx = pay!.transactionHash as string;
    // The service's own unsigned bind proposal must be bindGoal(this Goal ID) on this contract.
    const t = r.ownerTransaction as { to?: unknown; data?: unknown; chainId?: unknown; functionName?: unknown } | null | undefined;
    if (!target) errors.push("No verified contract ABI to decode the service's bind proposal against.");
    else if (!t || typeof t !== "object" || typeof t.to !== "string" || typeof t.data !== "string") errors.push("The record carries no ownerTransaction bind proposal.");
    else {
      if (t.to.toLowerCase() !== target.address.toLowerCase()) errors.push(`ownerTransaction targets ${t.to}, not ${target.address}.`);
      if (t.chainId != null && Number(t.chainId) !== target.chainId) errors.push(`ownerTransaction is for chain ${String(t.chainId)}.`);
      try {
        const d = decodeFunctionData({ abi: target.abi, data: t.data as Hex });
        const arg = String((d.args ?? [])[0] ?? "").toLowerCase();
        if (d.functionName !== "bindGoal") errors.push(`ownerTransaction calls ${d.functionName}, not bindGoal.`);
        else if (!r.jobId || arg !== goalBytes16(r.jobId)) errors.push(`ownerTransaction binds ${arg}, not the returned Goal ${r.jobId ?? "none"}.`);
      } catch { errors.push("ownerTransaction data does not decode against the verified ABI."); }
    }
    out.jobId = r.jobId ?? null;
  } catch (e) { errors.push(`Refused: ${(e as Error).message.split("\n")[0]}`); out.feeApproved = false; }
  out.ok = errors.length === 0;
  // The fee is approved for binding only when the whole record checks out: a contradictory record approves nothing.
  out.feeApproved = out.ok;
  return out;
}

/** uuidWord() of service/src/attestation.mjs: the oracle's bytes32 for a request or panel job UUID. */
export const uuidWord = (uuid: string) => `0x${uuid.replaceAll("-", "").toLowerCase().padEnd(64, "0")}` as `0x${string}`;
