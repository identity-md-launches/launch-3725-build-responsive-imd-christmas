// Judging evidence: agent identities come from IMD submission records, scores from the raw report files.
// A report is accepted only when the whole file is the report object. Fenced JSON inside prose is
// malformed; extracting the object locally does not make it an accepted report.
import { MAX_REPORT_BYTES, REPORT_SCHEMA, type AttemptContext } from "./goal";
import { decodePackedScores, rankTotals, validateKind } from "./validate";

export const PANEL = 50;
export type ReportStatus = "valid" | "malformed" | "invalid" | "missing" | "duplicate-agent" | "unaccepted";
export interface Artifact { name?: string; path?: string; hash: string; bytes: number }
export interface Submission { hash: string; nodeKey: string; attempt: number; outcome: string; accepted: boolean; seat?: { agentId?: string } | null; createdAt?: string; artifacts?: Artifact[] | null }
export interface ResultFile { path: string; hash: string; bytes: number; url: string; submissionHash?: string | null; name?: string }
export interface ReportRow {
  item: number; taskKey: string; agentId: string | null; submissionHash: string | null; attempts: string;
  status: ReportStatus; problem: string | null; url: string | null; fileHash: string | null; totals: Map<number, number> | null;
}
export interface PanelFile { text: string | null; url: string; hash: string; submissionHash: string | null; bytes?: number; duplicate?: boolean }
export interface PanelCheck { rows: ReportRow[]; valid: number; distinctAgents: number; complete: boolean; blocking: ReportRow[]; winners: number[] | null; ranking: { id: number; total: number }[] | null }

const pad = (n: number) => String(n).padStart(2, "0");

/** Parse one rehearsal report strictly against the expected IDs. */
export function parseRehearsalReport(text: string, taskKey: string, ids: number[]): { totals: Map<number, number> } | { status: ReportStatus; problem: string } {
  const trimmed = text.replace(/^﻿/, "").trim();
  let value: unknown;
  try { value = JSON.parse(trimmed); } catch {
    const fenced = /```(?:json)?\s*\{[\s\S]*?\}\s*```/.test(text);
    return { status: "malformed", problem: fenced ? "Fenced JSON inside prose. The file is not a report object; a locally extracted object is not an accepted report. The judge must resubmit." : "Not a JSON report object." };
  }
  const errs = validateKind("rehearsal-report", value);
  if (errs.length) return { status: "invalid", problem: errs[0] };
  const r = value as { task: string; scores: { id: number; sincerity: number; originality: number; impact: number }[] };
  if (r.task !== taskKey) return { status: "invalid", problem: `Report names ${r.task}, expected ${taskKey}.` };
  const totals = new Map<number, number>();
  for (const s of r.scores) {
    if (totals.has(s.id)) return { status: "invalid", problem: `Entry ${s.id} is scored twice.` };
    totals.set(s.id, s.sincerity + s.originality + s.impact);
  }
  const missing = ids.filter((id) => !totals.has(id));
  const extra = [...totals.keys()].filter((id) => !ids.includes(id));
  if (missing.length || extra.length) return { status: "invalid", problem: `Coverage: ${missing.length} snapshot IDs missing${extra.length ? `, ${extra.length} unknown IDs` : ""}.` };
  return { totals };
}

/**
 * Parse one production report exactly as decodeReport() in judging/protocol/index.mjs: at most 64,000 bytes of
 * strict UTF-8, and with ASCII whitespace removed the text must equal the canonical envelope
 * {schema, chain, contract, round, attempt, snapshot, rules, taskKey, scores} of the frozen active attempt.
 */
export function parseProductionReport(text: string, taskKey: string, ids: number[], ctx?: AttemptContext | null): { totals: Map<number, number> } | { status: ReportStatus; problem: string } {
  if (!ctx) return { status: "invalid", problem: "No frozen attempt context (chain, contract, round, attempt, snapshot, rules) to check the report against." };
  if (new TextEncoder().encode(text).length > MAX_REPORT_BYTES) return { status: "invalid", problem: `Report is over ${MAX_REPORT_BYTES} bytes.` };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { status: "malformed", problem: "Not a JSON report object." }; }
  const errs = validateKind("tree-report", value);
  if (errs.length) return { status: "invalid", problem: errs[0] };
  const r = value as { taskKey: string; scores: string };
  if (r.taskKey !== taskKey) return { status: "invalid", problem: `Report names ${r.taskKey}, expected ${taskKey}.` };
  const envelope = JSON.stringify({ schema: REPORT_SCHEMA, ...ctx, taskKey, scores: r.scores });
  if (text.replace(/[\t\n\r ]+/g, "") !== envelope) return { status: "invalid", problem: "Report envelope mismatch: chain, contract, round, attempt, snapshot or rules differ from the frozen attempt, or extra fields." };
  try {
    const triples = decodePackedScores(r.scores, ids.length);
    return { totals: new Map(ids.map((id, i) => [id, triples[i][0] + triples[i][1] + triples[i][2]])) };
  } catch (e) { return { status: "invalid", problem: (e as Error).message }; }
}

/**
 * Check a 50-seat panel. Agent IDs are taken from accepted IMD submissions for item_00NN, never from report JSON.
 * `files` maps a judge task to its raw report text and evidence URL.
 */
export function checkPanel(
  submissions: Submission[], files: Map<string, PanelFile>, ids: number[],
  parse: (text: string, taskKey: string, ids: number[]) => ReturnType<typeof parseRehearsalReport> = parseRehearsalReport,
): PanelCheck {
  const rows: ReportRow[] = [];
  const seenAgents = new Map<string, number>();
  for (let item = 1; item <= PANEL; item++) {
    const nodeKey = `item_${String(item).padStart(4, "0")}`, taskKey = `judge-${pad(item)}`;
    const subs = submissions.filter((s) => s.nodeKey === nodeKey).sort((a, b) => a.attempt - b.attempt || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
    const accepted = subs.filter((s) => s.accepted && s.outcome === "completed");
    const attempts = subs.length === 0 ? "no submission" : subs.map((s) => `attempt ${s.attempt}: ${s.accepted ? "accepted" : s.outcome}`).join("; ");
    const f = files.get(taskKey) ?? null;
    const base = { item, taskKey, attempts, url: f?.url ?? null, fileHash: f?.hash ?? null, totals: null };
    if (accepted.length !== 1) { rows.push({ ...base, agentId: null, submissionHash: null, status: subs.length ? "unaccepted" : "missing", problem: accepted.length > 1 ? "More than one accepted submission for this item." : subs.length ? "No accepted submission; retry pending." : "No submission for this item." }); continue; }
    const sub = accepted[0], agentId = sub.seat?.agentId ?? null;
    const row: ReportRow = { ...base, agentId, submissionHash: sub.hash, status: "valid", problem: null };
    if (!agentId) { row.status = "invalid"; row.problem = "Submission has no agent seat."; rows.push(row); continue; }
    if (seenAgents.has(agentId)) { row.status = "duplicate-agent"; row.problem = `Agent ${agentId} also judged item ${seenAgents.get(agentId)}.`; rows.push(row); continue; }
    seenAgents.set(agentId, item);
    if (!f || f.text == null) { row.status = "missing"; row.problem = "Report file missing from the evidence."; rows.push(row); continue; }
    // The report counts only as the result artifact of this accepted submission (matchSubmission() of
    // service/src/evidence.mjs): exactly one result path, naming this submission, with the hash and byte
    // length of the submission's own single "result" artifact. Two records naming different bytes block it.
    if (f.duplicate) { row.status = "invalid"; row.problem = `More than one result file is listed for ${taskKey}; the report is ambiguous.`; rows.push(row); continue; }
    if (f.submissionHash !== sub.hash) { row.status = "unaccepted"; row.problem = `Report file belongs to submission ${f.submissionHash ?? "none"}, not the accepted submission ${sub.hash}.`; rows.push(row); continue; }
    const arts = (sub.artifacts ?? []).filter((a) => a.name === "result");
    if (arts.length !== 1) { row.status = "unaccepted"; row.problem = `The accepted submission lists ${arts.length} result artifacts; exactly one is required.`; rows.push(row); continue; }
    if (arts[0].hash !== f.hash || arts[0].bytes !== f.bytes) { row.status = "unaccepted"; row.problem = `Result file ${f.hash.slice(0, 12)}… (${f.bytes ?? "?"} bytes) differs from the accepted submission's artifact ${arts[0].hash.slice(0, 12)}… (${arts[0].bytes} bytes).`; rows.push(row); continue; }
    const parsed = parse(f.text, taskKey, ids);
    if ("status" in parsed) { row.status = parsed.status; row.problem = parsed.problem; } else row.totals = parsed.totals;
    rows.push(row);
  }
  const valid = rows.filter((r) => r.status === "valid").length;
  const distinctAgents = new Set(rows.map((r) => r.agentId).filter(Boolean)).size;
  const complete = valid === PANEL && distinctAgents === PANEL && ids.length > 0;
  let winners: number[] | null = null, ranking: PanelCheck["ranking"] = null;
  if (complete) {
    const sum = new Map(ids.map((id) => [id, 0]));
    for (const r of rows) for (const [id, t] of r.totals!) sum.set(id, sum.get(id)! + t);
    ({ winners, ranking } = rankTotals(sum));
  }
  return { rows, valid, distinctAgents, complete, blocking: rows.filter((r) => r.status !== "valid"), winners, ranking };
}

/** Map the IMD result file list to judge task files (result.md per judge directory). A path listed twice is marked duplicate. */
export function judgeFiles(files: ResultFile[]): Map<string, ResultFile & { duplicate?: boolean }> {
  const out = new Map<string, ResultFile & { duplicate?: boolean }>();
  for (const f of files) {
    const m = /^artifacts\/goal\/items\/(judge-\d{2})\/result\.md$/.exec(f.path);
    if (!m) continue;
    const prev = out.get(m[1]);
    out.set(m[1], prev ? { ...prev, duplicate: true } : f);
  }
  return out;
}
