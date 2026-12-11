// The finalized post-cutoff paid-wish snapshot, following verifySnapshot() in judging/protocol/index.mjs.
// Complete or nothing: the last block before the cutoff and its successor are found and must be adjacent and
// finalized; every purchase is read as raw bytes at the last pre-cutoff block; the rolling wishesHash and the
// snapshotHash (with totalGiftContributed) are recomputed and must equal the contract's; block hashes are
// re-checked after reading (reorg); N = 0 stops. An imported file is checked the same way against the chain.
import { bytesToHex, encodeAbiParameters, hexToBytes, keccak256, type Abi, type AbiFunction, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { DEADLINE, PAGE_SIZE, type Runtime } from "../config";
import { PROJECTION_SCHEMA, type AttemptContext } from "./goal";
import { canonicalJson, sha256Text, validateKind } from "./validate";

export const SNAPSHOT_SCHEMA = "imd-tree-snapshot-export-v2";
const ZERO32 = `0x${"0".repeat(64)}` as Hash;
export interface BlockRef { number: string; hash: Hash; parentHash: Hash; timestamp: number }
export interface SnapshotEntry { id: number; owner: Address; slot: number; bytes: Hex; text: string; contentHash: Hash }
export interface SnapshotExport {
  schema: typeof SNAPSHOT_SCHEMA; chainId: number; contract: Address; round: 1; cutoff: number; cutoffIso: string;
  cutoffBlocks: { lastBefore: BlockRef; firstAtOrAfter: BlockRef }; finalized: { number: string; hash: Hash }; finality: "finalized";
  onchain: { wishCount: string; totalGiftContributed: string; wishesHash: Hash; snapshotHash: Hash; rulesHash: Hash };
  entries: SnapshotEntry[]; digest: string;
}
export type SnapshotResult = { ok: true; snapshot: SnapshotExport; bytes: string } | { ok: false; stop: "pre-cutoff" | "no-entries" | "incomplete" | "reorg" | "rpc"; message: string };

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
export const decodeWish = (bytes: Hex) => utf8.decode(hexToBytes(bytes));

/** wishesHash = keccak256(abi.encode(previous, id, buyer, slot, keccak256(bytes(wish)))), from zero. */
export function rollingWishesHash(entries: Pick<SnapshotEntry, "id" | "owner" | "slot" | "bytes">[]): Hash {
  let r = ZERO32;
  for (const e of entries) r = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }], [r, BigInt(e.id), e.owner, BigInt(e.slot), keccak256(e.bytes)]));
  return r;
}
/** snapshotHash = keccak256(abi.encode(chainid, contract, ROUND, n, wishesHash, totalGiftContributed)). */
export const snapshotCommitment = (chainId: number, contract: Address, n: number, wishesHash: Hash, total: bigint) =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint256" }], [BigInt(chainId), contract, 1n, BigInt(n), wishesHash, total]));

/** keccak256 of the projection document the judges fetch: {schema, ...context, wishes:[{id,text}]}. */
export const projectionHash = (s: Pick<SnapshotExport, "entries">, ctx: AttemptContext) =>
  keccak256(new TextEncoder().encode(JSON.stringify({ schema: PROJECTION_SCHEMA, ...ctx, wishes: s.entries.map((e) => ({ id: e.id, text: e.text })) })));

/** The verified ABI's wishesPage with the wish string read as raw bytes (identical ABI encoding). */
function rawPageAbi(abi: Abi): Abi {
  const f = abi.find((x) => x.type === "function" && x.name === "wishesPage") as AbiFunction | undefined;
  if (!f) throw new Error("wishesPage is not in the verified ABI");
  const swap = (p: unknown): unknown => { const q = { ...(p as Record<string, unknown>) }; if (q.type === "string") q.type = "bytes"; if (Array.isArray(q.components)) q.components = q.components.map(swap); return q; };
  return [{ ...f, outputs: f.outputs.map(swap) } as AbiFunction];
}

const ref = (b: { number: bigint | null; hash: Hash | null; parentHash: Hash; timestamp: bigint }): BlockRef => ({ number: b.number!.toString(), hash: b.hash!, parentHash: b.parentHash, timestamp: Number(b.timestamp) });

/** Last block timestamped below the cutoff and its successor, both at or below the finalized head. */
async function cutoffBlocks(client: PublicClient, lo: bigint, hi: bigint) {
  const ts = async (n: bigint) => (await client.getBlock({ blockNumber: n })).timestamp;
  // Step back from the hint (the deploy block) until a block is before the cutoff.
  for (let step = 1n; (await ts(lo)) >= DEADLINE; step *= 2n) { if (lo === 0n) throw new Error("No block before the cutoff"); hi = lo; lo = lo > step ? lo - step : 0n; }
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if ((await ts(mid)) < DEADLINE) lo = mid; else hi = mid; }
  const [a, b] = await Promise.all([client.getBlock({ blockNumber: lo }), client.getBlock({ blockNumber: hi })]);
  return { lastBefore: a, firstAtOrAfter: b };
}

export async function buildSnapshot(client: PublicClient, rt: Runtime, onProgress: (done: number, total: number) => void = () => {}): Promise<SnapshotResult> {
  let fin;
  try { fin = await client.getBlock({ blockTag: "finalized" }); } catch (e) { return { ok: false, stop: "rpc", message: `Finalized block unavailable: ${(e as Error).message.split("\n")[0]}` }; }
  if (fin.timestamp < DEADLINE) return { ok: false, stop: "pre-cutoff", message: `Finalized block ${fin.number} is before the cutoff (2027-01-01 00:00 UTC). No snapshot exists yet.` };
  try {
    const { lastBefore, firstAtOrAfter } = await cutoffBlocks(client, BigInt(rt.manifest.deployBlock), fin.number!);
    if (!(lastBefore.timestamp < DEADLINE && firstAtOrAfter.timestamp >= DEADLINE && firstAtOrAfter.number === lastBefore.number! + 1n && firstAtOrAfter.parentHash === lastBefore.hash))
      return { ok: false, stop: "incomplete", message: "Could not find adjacent blocks straddling the cutoff. Nothing exported." };
    const at = lastBefore.number!;
    const read = <T,>(fn: string, args: readonly unknown[] = [], blockNumber = at) => client.readContract({ address: rt.address, abi: rt.abi, functionName: fn, args, blockNumber } as never) as Promise<T>;
    const deadline = await read<bigint>("deadline");
    if (deadline !== DEADLINE) return { ok: false, stop: "incomplete", message: `Contract cutoff ${deadline} differs from the published 2027-01-01 00:00 UTC.` };
    const [count, wishesHash, snapshotHash, rulesHash, total, countNow] = await Promise.all([
      read<bigint>("wishCount"), read<Hash>("wishesHash"), read<Hash>("snapshotHash"), read<Hash>("rulesHash"), read<bigint>("totalGiftContributed"), read<bigint>("wishCount", [], fin.number!),
    ]);
    if (count !== countNow) return { ok: false, stop: "incomplete", message: `wishCount changed after the cutoff (${count} → ${countNow}). Inconsistent reads; nothing exported.` };
    if (count === 0n) return { ok: false, stop: "no-entries", message: "N = 0: no paid wishes. Nothing is judged or settled." };
    const pageAbi = rawPageAbi(rt.abi);
    const entries: SnapshotEntry[] = [];
    for (let start = 0n; start < count; start += PAGE_SIZE) {
      const page = await client.readContract({ address: rt.address, abi: pageAbi, functionName: "wishesPage", args: [start, PAGE_SIZE], blockNumber: at } as never) as unknown as { id: bigint; author: Address; slot: number; wish: Hex }[];
      if (!page.length) break;
      for (const w of page) entries.push({ id: Number(w.id), owner: w.author, slot: Number(w.slot), bytes: w.wish, text: decodeWish(w.wish), contentHash: keccak256(w.wish) });
      onProgress(entries.length, Number(count));
    }
    const problems = entryProblems(entries);
    if (BigInt(entries.length) !== count) problems.unshift(`Indexed ${entries.length} of ${count} paid wishes`);
    if (problems.length) return { ok: false, stop: "incomplete", message: `${problems[0]}. Missing or invalid evidence; nothing exported.` };
    const rolling = rollingWishesHash(entries), commitment = snapshotCommitment(rt.chain.id, rt.address, entries.length, rolling, total);
    if (rolling !== wishesHash.toLowerCase()) return { ok: false, stop: "incomplete", message: `Recomputed wishesHash ${rolling} differs from the contract's ${wishesHash}. Nothing exported.` };
    if (commitment !== snapshotHash.toLowerCase()) return { ok: false, stop: "incomplete", message: `Recomputed snapshotHash ${commitment} differs from the contract's ${snapshotHash}. Nothing exported.` };
    const [a2, b2, f2, finNow] = await Promise.all([client.getBlock({ blockNumber: at }), client.getBlock({ blockNumber: firstAtOrAfter.number! }), client.getBlock({ blockNumber: fin.number! }), client.getBlock({ blockTag: "finalized" })]);
    if (a2.hash !== lastBefore.hash || b2.hash !== firstAtOrAfter.hash || f2.hash !== fin.hash || finNow.number! < fin.number!) return { ok: false, stop: "reorg", message: `Block hashes changed while reading (block ${at}: ${lastBefore.hash} → ${a2.hash}). Reorg rejected.` };
    // Two finalized answers at the same height must name the same block; the cutoff pair must still link.
    if (finNow.number === fin.number && finNow.hash !== fin.hash) return { ok: false, stop: "reorg", message: `The finalized block ${fin.number} was reported with two hashes (${fin.hash} and ${finNow.hash}). Inconsistent finality; nothing exported.` };
    if (b2.parentHash !== a2.hash || a2.timestamp !== lastBefore.timestamp || b2.timestamp !== firstAtOrAfter.timestamp) return { ok: false, stop: "reorg", message: "The cutoff blocks changed or no longer link while reading. Reorg rejected." };
    const body = {
      schema: SNAPSHOT_SCHEMA as typeof SNAPSHOT_SCHEMA, chainId: rt.chain.id, contract: rt.address, round: 1 as const, cutoff: Number(deadline), cutoffIso: new Date(Number(deadline) * 1000).toISOString(),
      cutoffBlocks: { lastBefore: ref(lastBefore), firstAtOrAfter: ref(firstAtOrAfter) }, finalized: { number: fin.number!.toString(), hash: fin.hash! }, finality: "finalized" as const,
      onchain: { wishCount: count.toString(), totalGiftContributed: total.toString(), wishesHash, snapshotHash, rulesHash }, entries,
    };
    const snapshot = { ...body, digest: await sha256Text(canonicalJson(body)) };
    return { ok: true, snapshot, bytes: JSON.stringify(snapshot, null, 1) };
  } catch (e) {
    return { ok: false, stop: "rpc", message: `Read failed: ${(e as Error).message.split("\n")[0]}. Nothing exported.` };
  }
}

/** Purchase-level checks of verifySnapshot: contiguous IDs, nonzero buyers, unique slots < 10000, 1..280 raw bytes. */
function entryProblems(entries: SnapshotEntry[]): string[] {
  const out: string[] = [], slots = new Set<number>();
  entries.forEach((e, i) => {
    if (e.id !== i + 1) out.push(`Wish IDs are not contiguous at position ${i + 1}`);
    if (/^0x0{40}$/i.test(e.owner)) out.push(`Wish ${e.id} has no buyer`);
    if (!(e.slot >= 0 && e.slot < 10_000) || slots.has(e.slot)) out.push(`Wish ${e.id} has an invalid or repeated slot`);
    slots.add(e.slot);
    const n = (e.bytes.length - 2) / 2;
    if (n < 1 || n > 280) out.push(`Wish ${e.id} has ${n} bytes, expected 1..280`);
  });
  return out.slice(0, 10);
}

/**
 * Re-check an exported snapshot file: structure, domain, cutoff blocks, purchases, content hashes, recomputed
 * commitments and canonical digest, then the same block hashes and contract state on the current chain.
 * Without a chain view the file is refused: a self-consistent file is not evidence by itself.
 */
export async function verifySnapshotFile(v: unknown, chain: { client: PublicClient; rt: Runtime } | null): Promise<string[]> {
  const schemaErrs = validateKind("snapshot-export", v);
  if (schemaErrs.length) return schemaErrs.slice(0, 10);
  const s = v as SnapshotExport, errs: string[] = [];
  if (s.cutoff !== Number(DEADLINE)) errs.push("cutoff differs from 2027-01-01 00:00 UTC");
  const { lastBefore: a, firstAtOrAfter: b } = s.cutoffBlocks;
  if (!(a.timestamp < s.cutoff && b.timestamp >= s.cutoff && BigInt(b.number) === BigInt(a.number) + 1n && b.parentHash.toLowerCase() === a.hash.toLowerCase())) errs.push("cutoff blocks are not adjacent blocks straddling the cutoff");
  if (BigInt(s.finalized.number) < BigInt(b.number)) errs.push("finalized block is before the cutoff successor");
  if (String(s.entries.length) !== s.onchain.wishCount) errs.push(`onchain wishCount ${s.onchain.wishCount} differs from ${s.entries.length} entries`);
  errs.push(...entryProblems(s.entries));
  s.entries.forEach((e) => {
    if (keccak256(e.bytes) !== e.contentHash.toLowerCase()) errs.push(`content hash of ${e.id} differs`);
    if (decodeWish(e.bytes) !== e.text) errs.push(`text of ${e.id} is not its raw bytes`);
  });
  const rolling = rollingWishesHash(s.entries);
  if (rolling !== s.onchain.wishesHash.toLowerCase()) errs.push("recomputed wishesHash differs from the recorded one");
  if (snapshotCommitment(s.chainId, s.contract, s.entries.length, rolling, BigInt(s.onchain.totalGiftContributed)) !== s.onchain.snapshotHash.toLowerCase()) errs.push("recomputed snapshotHash differs from the recorded one");
  const { digest, ...body } = s;
  if ((await sha256Text(canonicalJson(body))) !== digest) errs.push("canonical digest differs");
  if (!chain) { errs.push("not checked against the chain: no chain view"); return errs.slice(0, 10); }
  const { client, rt } = chain;
  if (s.chainId !== rt.chain.id) errs.push(`chain ${s.chainId} is not ${rt.chain.id}`);
  if (s.contract.toLowerCase() !== rt.address.toLowerCase()) errs.push(`contract ${s.contract} is not ${rt.address}`);
  if (errs.length) return errs.slice(0, 10);
  try {
    const [ga, gb, gf, fin] = await Promise.all([client.getBlock({ blockNumber: BigInt(a.number) }), client.getBlock({ blockNumber: BigInt(b.number) }), client.getBlock({ blockNumber: BigInt(s.finalized.number) }), client.getBlock({ blockTag: "finalized" })]);
    if (ga.hash !== a.hash.toLowerCase() || gb.hash !== b.hash.toLowerCase() || gf.hash !== s.finalized.hash.toLowerCase()) errs.push("block hashes differ from the canonical chain (reorg or another chain)");
    // Every header field the file records must be the canonical chain's, not only the hashes.
    if (Number(ga.timestamp) !== a.timestamp || Number(gb.timestamp) !== b.timestamp) errs.push("cutoff block timestamps differ from the canonical chain");
    if (ga.parentHash !== a.parentHash.toLowerCase() || gb.parentHash !== b.parentHash.toLowerCase() || gb.parentHash !== ga.hash) errs.push("cutoff block parent hashes differ from the canonical chain");
    if (fin.number! < BigInt(b.number)) errs.push("cutoff successor is not finalized on the current chain");
    if (fin.number === BigInt(s.finalized.number) && fin.hash !== s.finalized.hash.toLowerCase()) errs.push("the finalized block at the recorded height has another hash");
    const read = <T,>(fn: string) => client.readContract({ address: rt.address, abi: rt.abi, functionName: fn, args: [], blockNumber: BigInt(a.number) } as never) as Promise<T>;
    const [count, wh, sh, total, rules] = await Promise.all([read<bigint>("wishCount"), read<Hash>("wishesHash"), read<Hash>("snapshotHash"), read<bigint>("totalGiftContributed"), read<Hash>("rulesHash")]);
    if (count.toString() !== s.onchain.wishCount || wh.toLowerCase() !== s.onchain.wishesHash.toLowerCase() || sh.toLowerCase() !== s.onchain.snapshotHash.toLowerCase() || total.toString() !== s.onchain.totalGiftContributed)
      errs.push("count or commitments differ from the contract at the cutoff block");
    if (rules.toLowerCase() !== s.onchain.rulesHash.toLowerCase()) errs.push("rulesHash differs from the contract's frozen rules at the cutoff block");
  } catch (e) { errs.push(`chain evidence unavailable: ${(e as Error).message.split("\n")[0]}`); }
  return errs.slice(0, 10);
}

/**
 * Import budget for a snapshot export: 10,000 entries of 280 raw bytes, each stored as hex (562 chars) and as
 * JSON-escaped text (worst case \\u00XX, 6 chars per byte = 1,680), plus owner, slot, hashes, keys and the
 * one-space indentation of the export (≤ 400), and 64 KiB of metadata. Other evidence files keep 8 MB.
 */
export const MAX_SNAPSHOT_FILE_BYTES = 10_000 * (562 + 1_680 + 400) + 65_536;
export const MAX_EVIDENCE_FILE_BYTES = 8_000_000;

/**
 * Re-check, at review time, that the snapshot's cutoff pair is still canonical and finalized on the current
 * chain view. startAttempt is offered only after this passes.
 */
export async function recheckCutoff(client: PublicClient, s: SnapshotExport): Promise<string | null> {
  try {
    const { lastBefore: a, firstAtOrAfter: b } = s.cutoffBlocks;
    const [fin, ga, gb] = await Promise.all([client.getBlock({ blockTag: "finalized" }), client.getBlock({ blockNumber: BigInt(a.number) }), client.getBlock({ blockNumber: BigInt(b.number) })]);
    if (fin.timestamp < DEADLINE || fin.number! < BigInt(b.number)) return `The finalized block ${fin.number} does not yet include the cutoff successor ${b.number}.`;
    if (ga.hash !== a.hash.toLowerCase() || gb.hash !== b.hash.toLowerCase() || gb.parentHash !== ga.hash) return "The snapshot's cutoff blocks are no longer canonical (reorg).";
    return null;
  } catch (e) { return `Finalized cutoff evidence unavailable: ${(e as Error).message.split("\n")[0]}`; }
}

export const entryBytesHex = (text: string) => bytesToHex(new TextEncoder().encode(text));
