// Regression tests for the reopened findings: report envelope and provenance, snapshot commitments and chain
// checks, Goal review and admission, the freeze gate, owner-proposal validation, settlement request/window
// bindings and the service's Rank records. All chain responses are SIMULATED stubs; nothing is sent.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { encodeFunctionData, keccak256, toHex, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
// @ts-ignore: plain ESM protocol module from the pinned source, used here as the reference implementation
import { buildGoal as protocolGoal, TEMPLATE_HASH as PROTOCOL_TEMPLATE, encodeReport, encodeScores } from "../../judging/protocol/index.mjs";
import abi from "../public/abi/ImdChristmasTreeV3.json";
import type { Runtime } from "../src/config";
import type { TreeState } from "../src/chain";
import { attemptContext, buildGoal, reviewAdmission, reviewGoalBody, TEMPLATE_HASH, uuidWord } from "../src/operator/goal";
import { checkPanel, parseProductionReport, type PanelFile, type Submission } from "../src/operator/reports";
import { buildSnapshot, rollingWishesHash, snapshotCommitment, verifySnapshotFile, type SnapshotExport } from "../src/operator/snapshot";
import { verifySettlement } from "../src/operator/settlement";
import { ownerSteps } from "../src/operator/actions";
import { canDispatch, REQUIRED_GATES, type ReleaseRecord } from "../src/release";
import { sha256Text, validateKind } from "../src/operator/validate";

const ADDR = "0xfe324945bf6dd21f293cfadeabf2515a76874055";
const OWNER = "0x48E4E74fE1d0c14404cEB57B9fec5b21329C6ec9";
const rt = { chain: { id: 1 }, address: ADDR, abi, manifest: { expectedOwner: OWNER, deployBlock: 10 } } as unknown as Runtime;
const CUT = 1798761600n;
const ctx = attemptContext(1, ADDR, 1n, "0x" + "ab".repeat(32), "0x" + "cd".repeat(32));

describe("production reports are bound to the frozen attempt and the accepted submission", () => {
  const scores = encodeScores([[40, 30, 30]]);
  const fields = { chain: 1n, contract: ADDR, round: 1n, attempt: 1n, snapshot: ctx.snapshot, rules: ctx.rules, wishes: 1n };
  it("refuses a bare report without the context envelope (the reviewer's reproduction)", () => {
    expect("status" in parseProductionReport(JSON.stringify({ schema: "imd-tree-report-v1", taskKey: "judge-01", scores: "AAA=" }), "judge-01", [1])).toBe(true);
    expect("status" in parseProductionReport(JSON.stringify({ schema: "imd-tree-report-v1", taskKey: "judge-01", scores: "AAA=" }), "judge-01", [1], ctx)).toBe(true);
  });
  it("accepts exactly the protocol's encodeReport output, pretty-printed or not, and refuses a wrong chain/contract/attempt", () => {
    const good = encodeReport(fields, "judge-01", [[40, 30, 30]]);
    expect(parseProductionReport(good, "judge-01", [1], ctx)).toMatchObject({ totals: new Map([[1, 100]]) });
    expect("totals" in parseProductionReport(JSON.stringify(JSON.parse(good), null, 2) + "\n", "judge-01", [1], ctx)).toBe(true);
    for (const bad of [{ chain: "999" }, { contract: "0x" + "22".repeat(20) }, { attempt: "99" }, { snapshot: "0x" + "00".repeat(32) }, { rules: "0x" + "00".repeat(32) }])
      expect("status" in parseProductionReport(JSON.stringify({ ...JSON.parse(good), ...bad }), "judge-01", [1], ctx)).toBe(true);
    expect(scores).toBe(JSON.parse(good).scores);
  });
  it("50 reports with wrong context and unrelated artifact hashes give no winners", () => {
    const subs: Submission[] = Array.from({ length: 50 }, (_, i) => ({ hash: "a".repeat(64), nodeKey: `item_${String(i + 1).padStart(4, "0")}`, attempt: 1, outcome: "completed", accepted: true, seat: { agentId: String(i + 1) } }));
    const files = new Map<string, PanelFile>(Array.from({ length: 50 }, (_, i) => {
      const t = `judge-${String(i + 1).padStart(2, "0")}`;
      return [t, { text: JSON.stringify({ schema: "imd-tree-report-v1", chain: 999, contract: "wrong", attempt: 99, snapshot: "wrong", rules: "wrong", taskKey: t, scores: "AAA=" }), url: "x", hash: "f".repeat(64), submissionHash: "e".repeat(64) }];
    }));
    const c = checkPanel(subs, files, [1], (t, k, ids) => parseProductionReport(t, k, ids, ctx));
    expect(c).toMatchObject({ complete: false, valid: 0, winners: null });
    // Right reports, but files that are not the accepted submissions' artifacts: still blocked.
    const right = new Map<string, PanelFile>([...files].map(([t, f]) => [t, { ...f, text: encodeReport(fields, t, [[1, 1, 1]]) }]));
    expect(checkPanel(subs, right, [1], (t, k, ids) => parseProductionReport(t, k, ids, ctx)).complete).toBe(false);
    const joined = new Map<string, PanelFile>([...right].map(([t, f]) => [t, { ...f, submissionHash: "a".repeat(64) }]));
    expect(checkPanel(subs, joined, [1], (t, k, ids) => parseProductionReport(t, k, ids, ctx))).toMatchObject({ complete: true, winners: [1] });
  });
});

// A SIMULATED chain: blocks 0..200 at 12 s, the cutoff falls between two of them; purchases are raw bytes.
function chain(o: { wishes?: { owner: Hex; slot: number; text: string }[]; zeroCommitments?: boolean; reorg?: boolean; fail?: boolean; finalizedTs?: bigint; total?: bigint } = {}) {
  const ts = (n: bigint) => CUT - 1000n + n * 12n;
  const hash = (n: bigint, salt = 0) => keccak256(toHex(`block-${n}-${salt}`));
  let paged = false;
  const wishes = (o.wishes ?? [{ owner: "0x1111111111111111111111111111111111111111", slot: 0, text: "arbitrary text" }]).map((w, i) => ({ id: i + 1, owner: w.owner, slot: w.slot, bytes: toHex(new TextEncoder().encode(w.text)) }));
  const total = o.total ?? 7n;
  const wh = rollingWishesHash(wishes), sh = snapshotCommitment(1, ADDR, wishes.length, wh, total);
  const client = {
    getBlock: async (q: { blockTag?: string; blockNumber?: bigint }) => {
      if (o.fail) throw new Error("all RPCs down");
      const n = q.blockTag === "finalized" ? 200n : q.blockNumber!;
      const salt = o.reorg && paged ? 1 : 0;
      return { number: n, hash: hash(n, salt), parentHash: hash(n - 1n), timestamp: q.blockTag === "finalized" && o.finalizedTs ? o.finalizedTs : ts(n) };
    },
    readContract: async ({ functionName, args }: { functionName: string; args: bigint[] }) => {
      switch (functionName) {
        case "deadline": return CUT;
        case "wishCount": return BigInt(wishes.length);
        case "wishesHash": return o.zeroCommitments ? "0x" + "00".repeat(32) : wh;
        case "snapshotHash": return o.zeroCommitments ? "0x" + "00".repeat(32) : sh;
        case "totalGiftContributed": return total;
        case "wishesPage": paged = true; return wishes.slice(Number(args[0]), Number(args[0] + args[1])).map((w) => ({ id: BigInt(w.id), author: w.owner, slot: w.slot, wish: w.bytes }));
        default: return "0x" + "00".repeat(32);
      }
    },
  } as unknown as PublicClient;
  return client;
}

describe("finalized snapshot follows the pinned protocol", () => {
  it("refuses a nonempty purchase with zero commitments (the reviewer's reproduction)", async () => {
    expect(await buildSnapshot(chain({ zeroCommitments: true }), rt)).toMatchObject({ ok: false, stop: "incomplete" });
  });
  it("stops before the cutoff, at N=0, on RPC failure and on a reorg", async () => {
    expect(await buildSnapshot(chain({ finalizedTs: CUT - 1n }), rt)).toMatchObject({ ok: false, stop: "pre-cutoff" });
    expect(await buildSnapshot(chain({ wishes: [] }), rt)).toMatchObject({ ok: false, stop: "no-entries" });
    expect(await buildSnapshot(chain({ fail: true }), rt)).toMatchObject({ ok: false, stop: "rpc" });
    expect(await buildSnapshot(chain({ reorg: true }), rt)).toMatchObject({ ok: false, stop: "reorg" });
  });
  it("exports adjacent cutoff blocks and recomputed commitments; import is checked against the chain", async () => {
    const c = chain();
    const r = await buildSnapshot(c, rt);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.snapshot;
    expect(BigInt(s.cutoffBlocks.firstAtOrAfter.number)).toBe(BigInt(s.cutoffBlocks.lastBefore.number) + 1n);
    expect(s.cutoffBlocks.lastBefore.timestamp).toBeLessThan(Number(CUT));
    expect(s.cutoffBlocks.firstAtOrAfter.timestamp).toBeGreaterThanOrEqual(Number(CUT));
    expect(validateKind("snapshot-export", JSON.parse(r.bytes))).toEqual([]);
    expect(await verifySnapshotFile(JSON.parse(r.bytes), { client: c, rt })).toEqual([]);
    expect((await verifySnapshotFile(JSON.parse(r.bytes), null)).join()).toMatch(/not checked against the chain/);
    // The reviewer's tampered file, re-digested: chain 999, another contract, not finalized, count 10000.
    const { digest: _d, ...body } = JSON.parse(r.bytes) as SnapshotExport;
    const tampered = { ...body, chainId: 999, contract: "0x2222222222222222222222222222222222222222", finality: "not-finalized", onchain: { ...body.onchain, wishCount: "10000" } };
    const { canonicalJson } = await import("../src/operator/validate");
    const t2 = { ...tampered, digest: await sha256Text(canonicalJson(tampered)) };
    expect((await verifySnapshotFile(t2, { client: c, rt })).length).toBeGreaterThan(0);
    const t3 = { ...body, chainId: 999 };
    expect((await verifySnapshotFile({ ...t3, digest: await sha256Text(canonicalJson(t3)) }, { client: c, rt })).join()).toMatch(/chain 999|snapshotHash/);
    // A partial file is refused by structure before any field is read.
    expect((await verifySnapshotFile({ schema: "imd-tree-snapshot-export-v2" }, { client: c, rt })).length).toBeGreaterThan(0);
  });
  it("supports all 10,000 entries", async () => {
    const wishes = Array.from({ length: 10_000 }, (_, i) => ({ owner: "0x2222222222222222222222222222222222222222" as Hex, slot: i, text: `wish ${i}` }));
    const r = await buildSnapshot(chain({ wishes }), rt);
    expect(r.ok && r.snapshot.entries.length).toBe(10_000);
  }, 60_000);
});

describe("Goal review and admission", () => {
  const url = "https://judging.example.org/v1/projections/" + "ab".repeat(32) + ".json", ph = "0x" + "ab".repeat(32);
  const key = "11111111-2222-4333-8444-555555555555";
  it("mirrors the pinned protocol's buildGoal and template hash", () => {
    expect(TEMPLATE_HASH).toBe(PROTOCOL_TEMPLATE);
    expect(buildGoal(url, ph)).toEqual(protocolGoal(url, ph));
  });
  it("refuses the reviewer's unrelated 50-null body and accepts only the canonical body with the expected projection", () => {
    const junk = reviewGoalBody({ action: "goal.start", input: { objective: "unrelated", items: Array(50).fill(null) } }, ph);
    expect(junk.ok).toBe(false);
    const body = { requestKey: key, action: "goal.start", input: protocolGoal(url, ph) };
    expect(reviewGoalBody(body, ph).ok).toBe(true);
    expect(reviewGoalBody(body, "0x" + "cd".repeat(32)).ok).toBe(false);
    expect(reviewGoalBody(body, null).ok).toBe(false);
    expect(reviewGoalBody({ ...body, input: { ...body.input, objective: "other" } }, ph).ok).toBe(false);
  });
  it("binds only the admitted record for the same requestKey and attempt with the fee paid", () => {
    const g = reviewGoalBody({ requestKey: key, action: "goal.start", input: protocolGoal(url, ph) }, ph);
    const rec = { id: "99999999-2222-4333-8444-555555555555", step: "goal", status: "admitted", attempt: "1", requestKey: key, jobId: "5754615d-38c2-4b84-8103-8dd3f6caa50c", payment: { status: "settled" }, payer: OWNER };
    expect(reviewAdmission(rec, g, 1n).ok).toBe(true);
    expect(reviewAdmission({ ...rec, requestKey: "22222222-2222-4333-8444-555555555555" }, g, 1n).ok).toBe(false);
    expect(reviewAdmission({ ...rec, payment: null }, g, 1n).ok).toBe(false);
    expect(reviewAdmission(rec, g, 2n).ok).toBe(false);
    expect(reviewAdmission({ kind: "goal", jobId: rec.jobId }, g, 1n).ok).toBe(false);
  });
});

describe("owner steps, schemas and settlement bindings", () => {
  const release = (missing: string[]): ReleaseRecord => ({ releasedAt: "", checkedAt: "", block: null, ready: false, salesAuthorized: false, serviceUrl: "https://judging.example.org",
    gates: REQUIRED_GATES.map((id) => ({ id, label: id, status: missing.includes(id) ? "missing" : "verified", evidence: missing.includes(id) ? null : "evidence", missing: null })) });
  const t = { owner: OWNER, rulesHash: "0x" + "00".repeat(32), salesOpened: false, salesOpen: false, settled: false, blockTime: 1796987735n, deadline: CUT,
    wishCount: 0n, activeAttempt: 0n, attempts: [], oracleSigner: "0x0000000000000000000000000000000000000000" } as unknown as TreeState;
  it("freeze is reviewable when only its own postcondition (onchain-terms) is open; openSales still is not", () => {
    const r = release(["onchain-terms"]);
    const steps = ownerSteps(rt, t, { release: r, caller: OWNER, now: t.blockTime, bindWindow: 3600n, termsArgs: ["0x1", 50, 50, 50, "q", []] });
    expect(steps[0].state).toBe("ready");
    expect(steps[1].state).toBe("blocked");
    expect(canDispatch("setJudgingTerms", false, r)).toBe(true);
    expect(canDispatch("openSales", false, r)).toBe(false);
    expect(canDispatch("setJudgingTerms", false, release(["onchain-terms", "service-hosting"]))).toBe(false);
  });
  it("refuses malformed owner proposals and accepts the committed setup proposals; accepts service Rank records", () => {
    expect(validateKind("owner-setup-proposals", { transactions: [{ functionName: "setJudgingTerms", to: 7, data: "0x" }] }).length).toBeGreaterThan(0);
    expect(validateKind("owner-setup-proposals", JSON.parse(readFileSync("../docs/owner/setup-proposals.json", "utf8")))).toEqual([]);
    expect(validateKind("service-results", { status: "complete", winners: [{ id: 1, numerator: 5000, denominator: 50 }], ranking: [{ id: 1, numerator: 5000, denominator: 50 }] })).toEqual([]);
  });
  it("settlement refuses a valid signature over another request or window (SIMULATED signer key 0x11..11)", async () => {
    const acct = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const digest = keccak256(toHex("digest"));
    const a = { requestId: `0x${"99".repeat(32)}`, chainId: 1n, questionHash: keccak256(toHex("doc")), answerType: 5, answer: `0x${"0".repeat(62)}20${"0".repeat(63)}1${"0".repeat(63)}1` as Hex,
      figure: 0n, fromBlock: 1n, toBlock: 2n, blockHash: `0x${"ee".repeat(32)}`, panelJobId: `0x${"ff".repeat(32)}`, panelSize: 50, quorum: 50, agreed: 50, issuedAt: 1798761700n, expiresAt: 1798762000n } as const;
    const signature = await acct.sign({ hash: digest });
    const data = encodeFunctionData({ abi, functionName: "settle", args: [a, signature] } as never);
    const client = {
      getBlockNumber: async () => 1000n, getBlock: async () => ({ timestamp: 1798761800n }), simulateContract: async () => ({}),
      readContract: async ({ functionName }: { functionName: string }) => ({
        oracleSigner: acct.address, settled: false, activeAttempt: 1n, wishCount: 1n, minPanelSize: 50, minQuorum: 50, minAgreed: 50, usedRequestIds: false,
        attestationDigest: digest, attempts: [OWNER, 1798761650n, 1798761660n, "0x" + "12".repeat(16), 1], questionDocument: "doc",
      } as Record<string, unknown>)[functionName],
    } as unknown as PublicClient;
    const tx = { to: ADDR, data };
    const none = await verifySettlement(client, rt, tx, { expectedWinners: [1], now: 1798761800n });
    expect(none.supported).toBe(false);
    const wrong = await verifySettlement(client, rt, tx, { expectedWinners: [1], now: 1798761800n, binding: { requestId: `0x${"22".repeat(32)}`, panelJobId: `0x${"33".repeat(32)}`, fromBlock: 800n, toBlock: 900n, blockHash: `0x${"ab".repeat(32)}` } });
    expect(wrong.supported).toBe(false);
    expect(wrong.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(["request-binding", "window-binding"]);
    const right = await verifySettlement(client, rt, tx, { expectedWinners: [1], now: 1798761800n, binding: { requestId: a.requestId, panelJobId: a.panelJobId, fromBlock: 1n, toBlock: 2n, blockHash: a.blockHash } });
    expect(right.supported).toBe(true);
    expect(uuidWord("5754615d-38c2-4b84-8103-8dd3f6caa50c")).toBe("0x5754615d38c24b8481038dd3f6caa50c00000000000000000000000000000000");
  });
});
