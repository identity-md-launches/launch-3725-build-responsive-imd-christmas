// Operator adapter: schemas, rehearsal evidence (judge-28 fenced JSON), panel rules, snapshot failure modes,
// service URL validation and the job.continue request. No network: evidence is read from the bundled files.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";
import { checkPanel, judgeFiles, parseRehearsalReport, type Submission } from "../src/operator/reports";
import { canonicalJson, detectKind, rankTotals, sha256Text, validateKind } from "../src/operator/validate";
import { buildSnapshot } from "../src/operator/snapshot";
import { continuationRequest, validateServiceUrl } from "../src/operator/adapter";
import { ownerSteps, signatureOf } from "../src/operator/actions";
import abi from "../public/abi/ImdChristmasTreeV3.json";
import type { Runtime } from "../src/config";
import type { TreeState } from "../src/chain";

const DIR = "public/evidence/rehearsal-5754615d";
const result = JSON.parse(readFileSync(`${DIR}/result.json`, "utf8"));
const subs = JSON.parse(readFileSync(`${DIR}/submissions.json`, "utf8"));
const rehearsalFiles = () => {
  const m = new Map<string, { text: string | null; url: string; hash: string }>();
  for (const [task, f] of judgeFiles(result.files)) m.set(task, { text: readFileSync(`${DIR}/artifacts/${f.hash}`, "utf8"), url: f.url, hash: f.hash });
  return m;
};
const IDS = Array.from({ length: 12 }, (_, i) => i + 1);

describe("rehearsal evidence (job 5754615d)", () => {
  it("keeps every raw artifact byte-identical to its IMD hash", async () => {
    for (const name of readdirSync(`${DIR}/artifacts`)) expect(await sha256Text(readFileSync(`${DIR}/artifacts/${name}`))).toBe(name);
    expect(validateKind("imd-job-result", result)).toEqual([]);
    expect(validateKind("imd-job-submissions", subs)).toEqual([]);
  });
  it("derives agents from submissions and blocks on judge-28's fenced JSON with prose", () => {
    const c = checkPanel(subs.submissions as Submission[], rehearsalFiles(), IDS);
    expect(c.rows).toHaveLength(50);
    const r28 = c.rows.find((r) => r.taskKey === "judge-28")!;
    expect(r28.status).toBe("malformed");
    expect(r28.problem).toMatch(/Fenced JSON inside prose/);
    expect(r28.agentId).toMatch(/^\d+$/);
    expect(c.complete).toBe(false);
    expect(c.winners).toBeNull();
    expect(c.blocking.map((r) => r.taskKey)).toContain("judge-28");
    // item_0035 failed once and was retried: the retry status is visible
    expect(c.rows.find((r) => r.taskKey === "judge-35")!.attempts).toMatch(/failed|accepted/);
  });
  it("does not accept a locally extracted object as a corrected report", () => {
    const files = rehearsalFiles();
    const raw = files.get("judge-28")!.text!;
    const extracted = /```json\s*([\s\S]*?)```/.exec(raw)![1];
    expect("totals" in parseRehearsalReport(extracted, "judge-28", IDS)).toBe(true); // the object itself parses...
    const c = checkPanel(subs.submissions as Submission[], files, IDS); // ...but the evidence file is what counts
    expect(c.rows.find((r) => r.taskKey === "judge-28")!.status).toBe("malformed");
  });
});

describe("panel rules", () => {
  const mkSubs = (agents: string[]): Submission[] => agents.map((a, i) => ({ hash: "a".repeat(64), nodeKey: `item_${String(i + 1).padStart(4, "0")}`, attempt: 1, outcome: "completed", accepted: true, seat: { agentId: a } }));
  const report = (task: string, ids: number[], f = (id: number) => [id % 41, 3, 4]) => JSON.stringify({ schema: "tree-rehearsal-v1", task, scores: ids.map((id) => ({ id, sincerity: f(id)[0], originality: f(id)[1], impact: f(id)[2] })) });
  const files = (ids: number[], over: Record<string, string | null> = {}) => new Map(Array.from({ length: 50 }, (_, i) => {
    const t = `judge-${String(i + 1).padStart(2, "0")}`;
    return [t, { text: t in over ? over[t] : report(t, ids), url: `https://api.imd.fun/artifacts/${t}`, hash: "b".repeat(64) }] as const;
  }));
  const agents = Array.from({ length: 50 }, (_, i) => String(1000 + i));
  it("50 valid reports from 50 agents rank by sum, ties by ascending ID, min(10,N) winners", () => {
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    const c = checkPanel(mkSubs(agents), files(ids), ids);
    expect(c.complete).toBe(true);
    expect(c.winners).toHaveLength(10);
    expect(c.winners![0]).toBe(30);
    const tie = rankTotals(new Map([[5, 10], [2, 10], [9, 3]]));
    expect(tie.winners).toEqual([2, 5, 9]); // N < 10: all three
  });
  it("duplicate agents, missing, malformed, out-of-range and partial coverage all block", () => {
    const ids = [1, 2, 3];
    const dup = [...agents]; dup[7] = dup[3];
    const c = checkPanel(mkSubs(dup), files(ids, {
      "judge-10": null, "judge-11": "scores: 1,2,3", "judge-12": report("judge-12", [1, 2]), "judge-13": report("judge-13", ids, () => [41, 0, 0]), "judge-14": report("judge-14", ids, () => [1.5, 0, 0]),
    }), ids);
    const st = Object.fromEntries(c.rows.filter((r) => r.status !== "valid").map((r) => [r.taskKey, r.status]));
    expect(st).toEqual({ "judge-08": "duplicate-agent", "judge-10": "missing", "judge-11": "malformed", "judge-12": "invalid", "judge-13": "invalid", "judge-14": "invalid" });
    expect(c.complete).toBe(false);
  });
});

describe("schemas, snapshot, adapter and owner steps", () => {
  it("detects kinds strictly and refuses unknown files", () => {
    expect(detectKind(JSON.stringify({ kind: "goal", jobId: "5754615d-38c2-4b84-8103-8dd3f6caa50c" })).kind).toBe("goal-admitted");
    expect(detectKind(JSON.stringify({ action: "goal.start", input: { objective: "x", items: Array(49).fill({}) } })).kind).toBeNull();
    expect(detectKind("{not json").kind).toBeNull();
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2n }] })).toBe('{"a":[2,{"c":"2","d":1}],"b":1}');
  });
  const rt = { chain: { id: 1 }, address: "0xfe324945bf6dd21f293cfadeabf2515a76874055", abi, manifest: { expectedOwner: "0x48E4E74fE1d0c14404cEB57B9fec5b21329C6ec9" } } as unknown as Runtime;
  const stub = (o: { ts?: bigint; count?: bigint; pages?: number; hashAfter?: string; fail?: boolean }) => {
    let blockCalls = 0;
    return {
      getBlock: async (q: { blockTag?: string; blockNumber?: bigint }) => { if (o.fail) throw new Error("all RPCs down"); blockCalls++; return { number: 100n, hash: q.blockNumber && o.hashAfter && blockCalls > 1 ? o.hashAfter : "0x" + "11".repeat(32), timestamp: o.ts ?? 1798761700n }; },
      readContract: async ({ functionName, args }: { functionName: string; args: bigint[] }) => {
        if (functionName === "deadline") return 1798761600n;
        if (functionName === "wishCount") return o.count ?? 3n;
        if (functionName === "wishesPage") return args[0] === 0n ? Array.from({ length: o.pages ?? Number(o.count ?? 3n) }, (_, i) => ({ id: BigInt(i + 1), author: "0x" + "22".repeat(20), slot: i, wish: `w${i}` })) : [];
        return "0x" + "00".repeat(32);
      },
    } as unknown as PublicClient;
  };
  it("snapshot stops before the cutoff, at N=0, on missing pages, on a reorg and on RPC failure", async () => {
    expect(await buildSnapshot(stub({ ts: 1798761599n }), rt)).toMatchObject({ ok: false, stop: "pre-cutoff" });
    expect(await buildSnapshot(stub({ count: 0n }), rt)).toMatchObject({ ok: false, stop: "no-entries" });
    expect(await buildSnapshot(stub({ count: 3n, pages: 2 }), rt)).toMatchObject({ ok: false, stop: "incomplete" });
    expect(await buildSnapshot(stub({ hashAfter: "0x" + "99".repeat(32) }), rt)).toMatchObject({ ok: false, stop: "reorg" });
    expect(await buildSnapshot(stub({ fail: true }), rt)).toMatchObject({ ok: false, stop: "rpc" });
    const ok = await buildSnapshot(stub({}), rt);
    expect(ok.ok).toBe(true);
    if (ok.ok) { expect(ok.snapshot.entries).toHaveLength(3); expect(ok.snapshot.digest).toMatch(/^[0-9a-f]{64}$/); }
  });
  it("supports all 10,000 entries in one snapshot", async () => {
    const big = stub({ count: 10_000n });
    let page = 0;
    (big as unknown as { readContract: unknown }).readContract = async ({ functionName, args }: { functionName: string; args: bigint[] }) => {
      if (functionName === "deadline") return 1798761600n;
      if (functionName === "wishCount") return 10_000n;
      if (functionName === "wishesPage") { page++; return Array.from({ length: 100 }, (_, i) => ({ id: args[0] + BigInt(i) + 1n, author: "0x" + "22".repeat(20), slot: Number(args[0]) + i, wish: "x" })); }
      return "0x" + "00".repeat(32);
    };
    const r = await buildSnapshot(big, rt);
    expect(r.ok && r.snapshot.entries.length).toBe(10_000);
    expect(page).toBe(100);
  });
  it("validates operator-set service URLs", () => {
    expect(validateServiceUrl("https://judging.example.org/").ok).toBe(true);
    for (const bad of ["http://judging.example.org", "https://u:p@x.org", "https://localhost", "https://x.org/?a=1", "nope"]) expect(validateServiceUrl(bad).ok).toBe(false);
  });
  it("builds a job.continue with project.head, build-website, ipfs true and no repoUrl/baseCommit", () => {
    const req = continuationRequest("a253c827-c5f5-4df0-82d0-2f6081805bb0", { schema: "imd-tree-release-inventory-v1", sourceRevision: "a".repeat(40), generatedAt: "", files: [{ path: "index.html", sha256: "c".repeat(64), bytes: 1 }], inventorySha256: "d".repeat(64) });
    expect(req.action).toBe("job.continue");
    expect(req.input).toMatchObject({ parentJobId: "a253c827-c5f5-4df0-82d0-2f6081805bb0", skill: "build-website", ipfs: true });
    expect(req.input).not.toHaveProperty("repoUrl");
    expect(req.input).not.toHaveProperty("baseCommit");
    expect(String(req.input.objective)).toContain("a".repeat(40));
    expect(String(req.input.objective)).toContain("https://christmastree.imd.site/");
  });
  it("lists owner actions in order with ABI signatures; nothing is ready on today's closed contract", () => {
    expect(signatureOf(rt.abi, "setJudgingTerms")).toBe("setJudgingTerms(address,uint16,uint16,uint16,string,(string,string)[])");
    const t = { owner: "0x48E4E74fE1d0c14404cEB57B9fec5b21329C6ec9", rulesHash: "0x" + "00".repeat(32), salesOpened: false, salesOpen: false, settled: false, blockTime: 1796987735n, deadline: 1798761600n,
      wishCount: 0n, activeAttempt: 0n, attempts: [], oracleSigner: "0x0000000000000000000000000000000000000000" } as unknown as TreeState;
    const steps = ownerSteps(rt, t, { caller: "0x48E4E74fE1d0c14404cEB57B9fec5b21329C6ec9", now: t.blockTime, bindWindow: 3600n });
    expect(steps.map((s) => s.key)).toEqual(["freeze", "open", "start", "fee", "bind", "settle", "claim"]);
    expect(steps.every((s) => s.state === "blocked")).toBe(true);
    expect(steps[2].pre.map((p) => p.text).join(" ")).toMatch(/Waiting for 2027-01-01/);
  });
});
