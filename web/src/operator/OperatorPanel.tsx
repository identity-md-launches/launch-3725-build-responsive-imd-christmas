// Operator and owner review: ordered owner actions, the finalized snapshot export, judging evidence
// (bundled rehearsal or imported files), signed-result verification, the operator service and the
// same-name publication request. Everything renders wish and report text as plain text.
import { useEffect, useMemo, useState } from "react";
import { decodeFunctionData, type Address, type Hex, type PublicClient } from "viem";
import type { Runtime } from "../config";
import type { TreeState, TxRequest } from "../chain";
import { formatEth, short, uuidToBytes16 } from "../lib";
import { openGates } from "../release";
import { ownerSteps, prepareReview, type Review, type Step } from "./actions";
import {
  continuationRequest, download, reviewQuote, fetchService, loadInventory, loadServiceUrl, readProjectHead, REHEARSAL_DIR, REHEARSAL_JOB, runFreeCheck,
  saveServiceUrl, validateServiceUrl, type Fetched, type Inventory,
} from "./adapter";
import { attemptContext, reviewAdmission, reviewGoalBody, TASK_KEYS, TEMPLATE_HASH, uuidWord, type AttemptContext } from "./goal";
import { checkPanel, judgeFiles, parseProductionReport, parseRehearsalReport, type PanelCheck, type PanelFile, type ResultFile, type Submission } from "./reports";
import { verifySettlement, type OracleBinding, type SettlementReview } from "./settlement";
import { buildSnapshot, MAX_SNAPSHOT_FILE_BYTES, projectionHash, recheckCutoff, type SnapshotExport } from "./snapshot";
import { classifyImport } from "./imports";
import { canonicalJson, KINDS, sha256Text } from "./validate";

interface Imported { name: string; kind: string | null; value: unknown; raw: string; errors: string[]; sha256: string }
export interface OperatorProps {
  rt: Runtime; client: PublicClient; tree: TreeState | null; error: string | null; address?: Address; scope: string; claimable: bigint | null;
  ready: boolean; busy: boolean; run: (r: TxRequest) => Promise<void>;
}
const REHEARSAL_IDS = Array.from({ length: 12 }, (_, i) => i + 1);

const bytesToUuid = (h: string) => { const r = h.slice(2).toLowerCase(); return /^[0-9a-f]{32}$/.test(r) && /[1-9a-f]/.test(r) ? `${r.slice(0, 8)}-${r.slice(8, 12)}-${r.slice(12, 16)}-${r.slice(16, 20)}-${r.slice(20)}` : null; };

async function loadEvidence(base: string | null, result: { files: ResultFile[] }, submissions: { submissions: Submission[] }, ids: number[], ctx: AttemptContext | null): Promise<PanelCheck> {
  const files = new Map<string, PanelFile>();
  await Promise.all([...judgeFiles(result.files)].map(async ([task, f]) => {
    let text: string | null = null;
    try {
      const res = await fetch(base ? `${base}/reports/${f.hash}` : f.url);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (res.ok && bytes.length === f.bytes && (await sha256Text(bytes)) === f.hash) text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch { text = null; }
    files.set(task, { text, url: f.url, hash: f.hash, submissionHash: f.submissionHash ?? null, bytes: f.bytes, duplicate: !!f.duplicate });
  }));
  return checkPanel(submissions.submissions, files, ids, base ? parseRehearsalReport : (t, k, i) => parseProductionReport(t, k, i, ctx));
}

export function OperatorPanel(p: OperatorProps) {
  const { rt, client, tree, address, scope } = p;
  const [imports, setImports] = useState<Imported[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [reviewNote, setReviewNote] = useState("");
  const [snap, setSnap] = useState<{ text: string; tone: string; file?: SnapshotExport }>({ text: "", tone: "" });
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [panel, setPanel] = useState<{ label: string; check: PanelCheck | null; error: string | null }>({ label: "", check: null, error: null });
  const [settle, setSettle] = useState<SettlementReview | null>(null);
  const [svcInput, setSvcInput] = useState(loadServiceUrl() ?? "");
  const [svc, setSvc] = useState<string | null>(loadServiceUrl());
  const [svcErr, setSvcErr] = useState("");
  const [svcData, setSvcData] = useState<Record<string, Fetched>>({});
  const [inv, setInv] = useState<Inventory | null | undefined>(undefined);
  const [head, setHead] = useState<{ head: string | null; error: string | null } | null>(null);
  const [check, setCheck] = useState<Fetched | null>(null);
  const [ctx, setCtx] = useState<{ ctx: AttemptContext | null; error: string | null }>({ ctx: null, error: null });

  // Any network or account change discards a prepared review: it must be re-read and simulated again.
  useEffect(() => { if (review && review.scope !== scope) { setReview(null); setReviewNote("Network or account changed. The prepared transaction was discarded; review it again."); } }, [scope, review]);
  useEffect(() => { void loadInventory().then(setInv); }, []);
  // The frozen attempt context every report and projection must name, read at the same confirmed block.
  const active = tree?.activeAttempt ?? 0n;
  useEffect(() => {
    if (!tree || active === 0n) { setCtx({ ctx: null, error: tree ? "No active attempt." : null }); return; }
    let live = true;
    (client.readContract({ address: rt.address, abi: rt.abi, functionName: "snapshotHash", args: [], blockNumber: tree.blockNumber } as never) as Promise<Hex>)
      .then((snapshot) => { if (live) setCtx({ ctx: attemptContext(rt.chain.id, rt.address, active, snapshot, tree.rulesHash), error: null }); })
      .catch((e) => { if (live) setCtx({ ctx: null, error: `Attempt context unavailable: ${(e as Error).message.split("\n")[0]}` }); });
    return () => { live = false; };
  }, [client, rt, active, tree?.blockNumber]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void showRehearsal(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function showRehearsal() {
    setPanel({ label: `Rehearsal job ${REHEARSAL_JOB}`, check: null, error: null });
    try {
      const [result, subs] = await Promise.all([fetch(`${REHEARSAL_DIR}/result.json`).then((r) => r.json()), fetch(`${REHEARSAL_DIR}/submissions.json`).then((r) => r.json())]);
      setPanel({ label: `Rehearsal job ${REHEARSAL_JOB}`, check: await loadEvidence(REHEARSAL_DIR, result, subs, REHEARSAL_IDS, null), error: null });
    } catch (e) { setPanel({ label: `Rehearsal job ${REHEARSAL_JOB}`, check: null, error: `Bundled rehearsal evidence unavailable: ${(e as Error).message}` }); }
  }

  const byKind = (k: string) => imports.filter((i) => i.kind === k && !i.errors.length).map((i) => i.value).at(-1) as Record<string, unknown> | undefined;
  const lastRecord = (step: string) => imports.filter((i) => i.kind === "service-judging-request" && !i.errors.length && (i.value as { step?: string }).step === step).map((i) => i.value).at(-1);
  const termsArgs = useMemo(() => {
    try {
      const v = byKind("owner-setup-proposals") as { transactions?: { functionName: string; data: Hex; to: string }[] } | undefined;
      const single = byKind("owner-proposal") as { functionName: string; data: Hex; to: string } | undefined;
      const t = v?.transactions?.find((x) => x.functionName === "setJudgingTerms") ?? (single?.functionName === "setJudgingTerms" ? single : undefined);
      if (!t || typeof t.to !== "string" || typeof t.data !== "string" || t.to.toLowerCase() !== rt.address.toLowerCase()) return null;
      const d = decodeFunctionData({ abi: rt.abi, data: t.data });
      return d.functionName === "setJudgingTerms" ? d.args ?? null : null;
    } catch { return null; }
  }, [imports]); // eslint-disable-line react-hooks/exhaustive-deps
  // A snapshot counts only when verified against the chain (own export, or an import that passed verifySnapshotFile).
  const snapFile = (imports.filter((i) => i.kind === "snapshot-export" && !i.errors.length).map((i) => i.value).at(-1) as SnapshotExport | undefined) ?? snap.file;
  const snapMatches = !!snapFile && !!ctx.ctx && snapFile.onchain.snapshotHash.toLowerCase() === ctx.ctx.snapshot;
  const expectedProjection = snapMatches ? projectionHash(snapFile!, ctx.ctx!) : null;
  const goalBodyRaw = imports.filter((i) => i.kind === "goal-body").map((i) => i.value).at(-1);
  const goalReview = goalBodyRaw === undefined ? null : reviewGoalBody(goalBodyRaw, expectedProjection);
  const admission = reviewAdmission(lastRecord("goal") ?? null, goalReview, active, { address: rt.address, abi: rt.abi, chainId: rt.chain.id });
  const goal = goalReview || lastRecord("goal") ? {
    reviewed: !!goalReview?.ok, reviewErrors: goalReview?.errors ?? ["No Goal body imported."], jobId: admission.jobId,
    bytes16: admission.ok && admission.jobId ? uuidToBytes16(admission.jobId) : null, admitted: admission.ok, admissionErrors: admission.errors,
  } : null;

  const cutoffSnapshot = snapFile ? { ok: snapFile.entries.length > 0, text: `Verified finalized snapshot: ${snapFile.entries.length} paid wishes at block ${snapFile.cutoffBlocks.lastBefore.number}, finalized through ${snapFile.finalized.number} (rechecked when you review)` } : null;
  const steps = tree ? ownerSteps(rt, tree, {
    cutoffSnapshot,
    release: rt.manifest.release, caller: address, now: tree.blockTime, bindWindow: 3600n, termsArgs, goal, feeApproved: admission.ok && admission.feeApproved,
    settlementSupported: !!settle?.supported, settlementArgs: settle?.supported && settle.attestation ? [settle.attestation, settle.signature] : null, claimable: p.claimable,
  }) : [];

  async function onFiles(list: FileList | null) {
    if (!list) return;
    const out: Imported[] = [];
    // Every file is untrusted: any failure is listed as refused and never reaches the review or the tree.
    for (const f of Array.from(list).slice(0, 20)) {
      let raw = "";
      try {
        raw = f.size > MAX_SNAPSHOT_FILE_BYTES ? "" : await f.text();
        const d = await classifyImport(raw, f.size, { client, rt });
        out.push({ name: f.name, kind: d.kind, value: d.value, raw, errors: d.kind ? d.errors : d.errors.length ? d.errors : ["unrecognised file"], sha256: raw ? await sha256Text(raw) : "" });
      } catch (e) {
        out.push({ name: f.name, kind: null, value: null, raw, errors: [`refused: ${(e as Error).message.split("\n")[0]}`], sha256: raw ? await sha256Text(raw).catch(() => "") : "" });
      }
    }
    setImports((x) => [...x, ...out]);
  }

  async function verifyImportedPanel() {
    const result = byKind("imd-job-result") as { files: ResultFile[] } | undefined, subs = byKind("imd-job-submissions") as { submissions: Submission[] } | undefined;
    const s = snapFile;
    const err = (error: string) => setPanel({ label: "Imported Goal", check: null, error });
    if (!result || !subs) return err("Import the Goal's IMD result and submissions files first.");
    if (!s) return err("A finalized snapshot verified against the chain (exported or imported) is required: reports must cover every snapshot ID.");
    if (!ctx.ctx) return err(`The frozen attempt context is required to check reports: ${ctx.error ?? "unavailable"}`);
    if (!snapMatches) return err("The snapshot's snapshotHash is not the active attempt's.");
    const attempt = tree?.attempts.find((a) => a.id === Number(active));
    const bound = attempt ? bytesToUuid(attempt.goalId) : null;
    if (!bound) return err("No Goal is bound to the active attempt, so the result cannot be matched to it.");
    const rj = String((result as { jobId?: unknown }).jobId), sj = String((subs as { jobId?: unknown }).jobId);
    if (rj !== bound || sj !== bound) return err(`Result job ${rj} and submissions job ${sj} must both be the bound Goal ${bound}.`);
    if (admission.jobId && admission.jobId !== bound) return err(`The admitted Goal ${admission.jobId} is not the bound Goal ${bound}.`);
    setPanel({ label: "Imported Goal", check: await loadEvidence(null, result, subs, s.entries.map((e) => e.id), ctx.ctx), error: null });
  }

  async function doSnapshot() {
    setSnap({ text: "Reading the finalized block…", tone: "" }); setProgress(null);
    const r = await buildSnapshot(client, rt, (d, t) => setProgress([d, t]));
    if (!r.ok) { setSnap({ text: r.message, tone: r.stop === "pre-cutoff" || r.stop === "no-entries" ? "warn" : "err" }); return; }
    download(`imd-tree-snapshot-${r.snapshot.cutoffBlocks.lastBefore.number}.json`, r.bytes);
    setSnap({ text: `Exported ${r.snapshot.entries.length} paid wishes at the last pre-cutoff block ${r.snapshot.cutoffBlocks.lastBefore.number} (${r.snapshot.cutoffBlocks.lastBefore.hash}), finalized through ${r.snapshot.finalized.number}. Recomputed wishesHash and snapshotHash match the contract. Canonical digest ${r.snapshot.digest}.`, tone: "ok", file: r.snapshot });
  }

  async function doVerifySettlement() {
    const s = (byKind("service-settlement") as { transaction: { to: string; data: Hex } } | undefined) ?? (svcData.settlement?.ok ? svcData.settlement.value as { transaction: { to: string; data: Hex } } : undefined);
    if (!s) { setSettle({ checks: [{ id: "input", label: "A signed result is available", ok: false, detail: "Import the operator's /v1/settlement file or fetch it from the operator service." }], supported: false, attestation: null, signature: null, winners: [], block: null }); return; }
    const o = lastRecord("oracle") as { status?: string; oracleRequestId?: string | null; jobId?: string | null } | undefined;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const binding: OracleBinding | null = o?.status === "admitted" && o.oracleRequestId && uuid.test(o.oracleRequestId) && o.jobId && uuid.test(o.jobId) && snapFile && snapMatches
      ? { requestId: uuidWord(o.oracleRequestId), panelJobId: uuidWord(o.jobId), fromBlock: BigInt(rt.manifest.deployBlock), toBlock: BigInt(snapFile.cutoffBlocks.lastBefore.number), blockHash: snapFile.cutoffBlocks.lastBefore.hash }
      : null;
    const r = await verifySettlement(client, rt, s.transaction, { expectedWinners: panel.label === "Imported Goal" && panel.check?.complete ? panel.check.winners : null, binding, caller: address });
    // The service's listed Rank records must name exactly the winners the signed calldata carries.
    const listed = (s as { winners?: { id: number }[] }).winners;
    if (Array.isArray(listed) && r.attestation) {
      const same = listed.length === r.winners.length && listed.every((w, i) => w.id === r.winners[i]);
      r.checks.push({ id: "listed-winners", label: "The service's listed winners match the signed calldata", ok: same, detail: `listed [${listed.map((w) => w.id).join(", ")}], signed [${r.winners.join(", ")}]` });
      if (!same) r.supported = false;
    }
    setSettle(r);
  }

  async function doReview(s: Step) {
    setReviewNote("");
    if (!address) { setReviewNote("Connect the wallet that will send this."); return; }
    if (s.key === "start") {
      // startAttempt consumes the bind window: recheck the cutoff pair against the current finalized view first.
      if (!snapFile) { setReview(null); setReviewNote("Waiting for a verified finalized post-cutoff snapshot."); return; }
      const problem = await recheckCutoff(client, snapFile);
      if (problem) { setReview(null); setReviewNote(problem); return; }
    }
    try { setReview(await prepareReview(client, rt, address, scope, s)); } catch (e) { setReview(null); setReviewNote((e as Error).message); }
  }

  async function connectService() {
    const v = validateServiceUrl(svcInput);
    if (!v.ok) { setSvcErr(v.error); return; }
    setSvcErr(""); setSvc(v.url); saveServiceUrl(v.url);
    const entries = await Promise.all((["status", "results", "settlement"] as const).map(async (k) => [k, await fetchService(v.url, k)] as const));
    setSvcData(Object.fromEntries(entries));
  }

  const contRequest = useMemo(() => { try { return head?.head && inv ? continuationRequest(head.head, inv) : null; } catch { return null; } }, [head, inv]);
  const [contInputHash, setContInputHash] = useState<string | null>(null);
  useEffect(() => { setContInputHash(null); if (contRequest) void sha256Text(canonicalJson(contRequest.input)).then(setContInputHash); }, [contRequest]);
  const quote = reviewQuote(byKind("continuation-quote") ?? null, contInputHash, Math.floor(Date.now() / 1000));
  const c = panel.check;

  return (
    <section aria-labelledby="ops-h" className="ops">
      <h2 className="sr-only" id="ops-h">Operator review</h2>
      <p className="note warn" data-testid="ops-gates">Sales stay closed: {openGates(rt.manifest.release).length} release gates are open and the owner has not opened sales. Nothing here sends without your wallet's signature.</p>

      <details className="advanced" open>
        <summary>Owner actions, in order</summary>
        {!tree ? <p className="note">Unavailable until the contract is read{p.error ? `: ${p.error}` : "."}</p> : <ol className="steps" data-testid="owner-steps">
          {steps.map((s) => <li key={s.key} className={`step ${s.state}`}>
            <p><strong>{s.n}. {s.title}</strong> <span className={s.state === "done" ? "ok" : s.state === "ready" ? "ok" : "warn"}>{s.state === "done" ? "Done" : s.state === "ready" ? "Ready to review" : "Blocked"}</span></p>
            {s.signature ? <p className="mono small">{s.signature}</p> : <p className="hint">Off-chain step through the operator adapter.</p>}
            {s.args.length > 0 && <ul className="hint">{s.args.map((a) => <li key={a.name}><span className="mono">{a.name}</span> ({a.type}): <span className="mono wrap">{a.value}</span></li>)}</ul>}
            <ul className="pre">{s.pre.map((x, i) => <li key={i} className={x.ok ? "ok" : "warn"}>{x.ok ? "✓" : "✗"} {x.text}</li>)}</ul>
            <p className="hint">{s.note}</p>
            {s.kind === "contract" && s.state !== "done" && <button className="btn wide" disabled={s.state !== "ready" || p.busy || !p.ready} onClick={() => void doReview(s)} data-testid={`review-${s.key}`}>Re-read, simulate and review</button>}
          </li>)}
        </ol>}
        {reviewNote && <p className="note warn" role="status" data-testid="review-note">{reviewNote}</p>}
        {review && <div className="card" role="region" aria-label="Transaction review" data-testid="tx-review">
          <h3>Review {review.functionName}</h3>
          <dl className="facts">
            <dt>Simulated at block</dt><dd className="num">{review.block.toString()}</dd>
            <dt>Gas estimate</dt><dd className="num">{review.gas.toString()}</dd>
            <dt>Max fee</dt><dd className="num">{formatEth(review.maxFeePerGas, 9)} ETH per gas (tip {formatEth(review.maxPriorityFeePerGas, 9)})</dd>
            <dt>Cost cap</dt><dd className="num">{formatEth(review.costCap, 8)} ETH</dd>
          </dl>
          <div className="row-between">
            <button className="btn btn-primary" disabled={p.busy} onClick={() => { const r = review; setReview(null); void p.run({ label: steps.find((s) => s.n === r.step)?.title ?? r.functionName, functionName: r.functionName, args: r.args }); }}>Send from my wallet</button>
            <button className="btn" onClick={() => setReview(null)}>Discard</button>
          </div>
        </div>}
      </details>

      <details className="advanced">
        <summary>Finalized paid-wish snapshot</summary>
        <p>After the cutoff, exports every paid wish at a finalized block: chain, contract, block hash, cutoff, IDs, owners, text, keccak content hashes and a canonical SHA-256 digest. Fails closed on missing pages, a reorg or N = 0.</p>
        <button className="btn btn-primary wide" onClick={() => void doSnapshot()} data-testid="snapshot-export">Export finalized snapshot</button>
        {progress && <progress max={progress[1]} value={progress[0]} aria-label="Snapshot pages read" />}
        <p className={`note ${snap.tone}`} role="status" data-testid="snapshot-status">{snap.text}</p>
      </details>

      <details className="advanced">
        <summary>Judging evidence</summary>
        <p className="hint">Agent IDs come from IMD submission records. A report counts only when the whole file is the report object with integer scores (sincerity 0–40, originality 0–30, impact 0–30) for every snapshot ID. Wins need 50 valid reports from 50 distinct agents.</p>
        <div className="row-between"><button className="btn" onClick={() => void showRehearsal()}>Rehearsal evidence</button><button className="btn" onClick={() => void verifyImportedPanel()}>Check imported Goal</button></div>
        {panel.error && <p className="note err" role="alert">{panel.error}</p>}
        {c && <div data-testid="panel-check">
          <p className={`note ${c.complete ? "ok" : "err"}`} role="status">{panel.label}: {c.valid} of 50 valid reports, {c.distinctAgents} distinct agents. {c.complete ? `Winners [${c.winners!.join(", ")}].` : `Blocked: ${c.blocking.length} items need a corrected, accepted resubmission.`}</p>
          {panel.label.startsWith("Rehearsal") && <p className="hint">Rehearsal only: 12 synthetic wishes. It cannot clear a production gate.</p>}
          <ul className="list blocking">{c.blocking.map((r) => <li key={r.item} data-testid="blocking-row"><strong>{r.taskKey}</strong> <span className="err">{r.status}</span>: {r.problem} <span className="hint">Retry status: {r.attempts}. Agent {r.agentId ?? "unknown"}.</span> {r.url && <a href={r.url} target="_blank" rel="noreferrer">raw file</a>}</li>)}</ul>
          <details><summary>All 50 seats</summary><ul className="list small">{c.rows.map((r) => <li key={r.item}>{r.taskKey}: agent {r.agentId ?? "none"}, {r.status}{r.fileHash && <> · <a href={r.url ?? "#"} target="_blank" rel="noreferrer" className="mono">{r.fileHash.slice(0, 12)}</a></>}</li>)}</ul></details>
        </div>}
      </details>

      <details className="advanced">
        <summary>Import operator files</summary>
        <p className="hint">Accepted kinds, each validated against <a href="./schemas/operator-adapter-v1.json">operator-adapter-v1.json</a>: {Object.keys(KINDS).join(", ")}, snapshot export.</p>
        <label className="file">Choose JSON files<input type="file" accept="application/json,.json" multiple onChange={(e) => void onFiles(e.target.files)} data-testid="import-files" /></label>
        <ul className="list" data-testid="imports">{imports.map((i, n) => <li key={n}><strong>{i.name}</strong> {i.kind && !i.errors.length ? <span className="ok">{i.kind}</span> : <span className="err">refused</span>} <span className="mono small">sha256 {i.sha256.slice(0, 16)}</span>
          {i.errors.length > 0 && <ul className="hint">{i.errors.slice(0, 4).map((e) => <li key={e}>{e}</li>)}</ul>}
          <button className="link" onClick={() => download(i.name, i.raw)}>Keep raw copy</button></li>)}</ul>
        {goalReview && <div className="card" data-testid="goal-review" role="region" aria-label="Goal review">
          <h3>Goal body {goalReview.ok ? "reviewed" : "blocked"}</h3>
          {goalReview.ok ? <p className="note ok">Exactly the fixed template {TEMPLATE_HASH.slice(0, 18)}… with the verified snapshot's projection.</p>
            : <ul className="pre">{goalReview.errors.slice(0, 6).map((e) => <li key={e} className="warn">✗ {e}</li>)}</ul>}
          {goalReview.input && <dl className="facts">
            <dt>requestKey</dt><dd className="mono wrap">{goalReview.requestKey}</dd>
            <dt>Objective</dt><dd>{goalReview.input.objective}</dd>
            <dt>Tasks</dt><dd>{goalReview.input.items.length} items, {goalReview.input.items[0]?.key} … {goalReview.input.items.at(-1)?.key}{goalReview.input.items.every((x, i) => x.key === TASK_KEYS[i]) ? "" : " (not the fixed keys)"}</dd>
            <dt>Projection</dt><dd className="mono wrap">{goalReview.projectionUrl ?? "none"}</dd>
            <dt>Projection hash</dt><dd className="mono wrap">{goalReview.projectionHash ?? "none"}{expectedProjection ? "" : " (no verified snapshot to compare)"}</dd>
            <dt>Output</dt><dd>{goalReview.input.output.format}, up to {goalReview.input.output.maxBytes} bytes, {goalReview.input.workers} workers</dd>
            <dt>Attempt</dt><dd>{active ? `#${active}` : "none active"}</dd>
          </dl>}
          {goalReview.input && <details><summary>Frozen rubric (brief)</summary><p className="small wrap">{goalReview.input.brief}</p></details>}
          <p className={`note ${admission.ok ? "ok" : "warn"}`} data-testid="goal-admission">{admission.ok ? <>Returned Goal ID <span className="mono">{admission.jobId}</span> admitted for this request, fee paid by {admission.payer}.</> : `Not bindable: ${admission.errors[0]}`}</p>
        </div>}
      </details>

      <details className="advanced">
        <summary>Signed result and settlement</summary>
        <p className="hint">Settlement is offered only when every binding below passes against the deployed verifier. A mock signer or transport never clears this.</p>
        <button className="btn wide" onClick={() => void doVerifySettlement()} data-testid="verify-settlement">Verify signed result</button>
        {settle && <ul className="pre" data-testid="settlement-checks">{settle.checks.map((x) => <li key={x.id} className={x.ok ? "ok" : "warn"}>{x.ok ? "✓" : "✗"} {x.label} <span className="hint mono wrap">{x.detail}</span></li>)}</ul>}
        {settle && <p className={`note ${settle.supported ? "ok" : "err"}`} role="status">{settle.supported ? "Supported: review step 6 above." : "Settlement unavailable: blocking checks above."}</p>}
      </details>

      <details className="advanced">
        <summary>Operator service</summary>
        <label>Service URL, set by the operator<input value={svcInput} onChange={(e) => setSvcInput(e.target.value)} placeholder="https://" spellCheck={false} autoCapitalize="off" aria-invalid={!!svcErr} /></label>
        <div className="row-between"><button className="btn" onClick={() => void connectService()}>Read service</button>{svc && <button className="link" onClick={() => { setSvc(null); saveServiceUrl(null); setSvcData({}); }}>Forget</button>}</div>
        {svcErr && <p className="note err" role="alert">{svcErr}</p>}
        {!svc && <p className="hint">No service is set. Public evidence above does not need one.</p>}
        {Object.entries(svcData).map(([k, f]) => <p key={k} className={`note ${f.ok ? "ok" : "warn"}`}>{k}: {f.ok ? `valid at ${f.at}` : f.errors[0]}</p>)}
      </details>

      <details className="advanced">
        <summary>Same-name publication</summary>
        <p className="hint">Builds the original payer's job.continue request (skill build-website, ipfs true) with this release's tested revision and inventory. Publication stays pending until the site record serves these asset hashes.</p>
        {inv === null && <p className="note warn">This export has no release inventory, so the request cannot be built.</p>}
        {inv && <p className="note">Revision <span className="mono">{short(inv.sourceRevision)}</span>, {inv.files.length} files, inventory <span className="mono">{inv.inventorySha256.slice(0, 16)}</span>.</p>}
        <button className="btn" onClick={() => void readProjectHead().then(setHead)}>Read project.head</button>
        {head?.error && <p className="note err">project.head unavailable: {head.error}</p>}
        {contRequest && <>
          <pre className="code" data-testid="continuation">{JSON.stringify(contRequest, null, 2)}</pre>
          <div className="row-between"><button className="btn btn-primary" onClick={() => download("job-continue-request.json", JSON.stringify(contRequest, null, 2))}>Export request</button>
            <button className="btn" onClick={() => void runFreeCheck(contRequest).then(setCheck)}>Run IMD free check</button></div>
        </>}
        {check && <p className={`note ${check.ok && !(check.value as { blockers?: unknown[] })?.blockers?.length ? "ok" : "warn"}`} role="status">Free check: {check.ok ? `${(check.value as { blockers: unknown[] }).blockers.length} blockers` : check.errors[0]}. Import an operator-run check or quote if the browser is refused.</p>}
        {byKind("continuation-check") && <p className="note">Imported free check: {((byKind("continuation-check") as { blockers: unknown[] }).blockers).length} blockers.</p>}
        <div className="card" role="region" aria-label="Continuation fee review" data-testid="quote-review">
          <h3>Fee approval {quote.ok ? "ready for the original payer" : "blocked"}</h3>
          {quote.fee && <dl className="facts">
            <dt>Order</dt><dd className="mono wrap">{quote.fee.orderId}</dd>
            <dt>Amount</dt><dd className="num">{quote.fee.display}</dd>
            <dt>Network</dt><dd className="mono">{quote.fee.network}</dd>
            <dt>Token</dt><dd className="mono wrap">{quote.fee.asset}</dd>
            <dt>Recipient</dt><dd className="mono wrap">{quote.fee.payTo}</dd>
            <dt>Expires</dt><dd>{quote.fee.expiresIso}</dd>
            <dt>Quote hash</dt><dd className="mono wrap">{quote.fee.quoteHash}</dd>
          </dl>}
          {quote.ok ? <p className="note ok">Quote matches the exported request. Hand this quote and the exported request to the original payer: approval and payment happen only in their wallet. This site does not pay.</p>
            : <ul className="pre">{quote.errors.slice(0, 5).map((e) => <li key={e} className="warn">✗ {e}</li>)}</ul>}
        </div>
      </details>
    </section>
  );
}
