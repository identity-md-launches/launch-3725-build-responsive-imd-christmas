// The finalized post-cutoff paid-wish snapshot. Complete or nothing: every page is read at one finalized
// block, the count and IDs must match, the block hash is re-checked after reading (reorg), and N = 0 stops.
import { keccak256, toBytes, type Address, type Hash, type PublicClient } from "viem";
import { DEADLINE, PAGE_SIZE, type Runtime } from "../config";
import { canonicalJson, sha256Text } from "./validate";

export const SNAPSHOT_SCHEMA = "imd-tree-snapshot-export-v1";
export interface SnapshotEntry { id: number; owner: Address; slot: number; text: string; contentHash: Hash }
export interface SnapshotExport {
  schema: typeof SNAPSHOT_SCHEMA; chainId: number; contract: Address; cutoff: number; cutoffIso: string;
  block: { number: string; hash: Hash; timestamp: number }; finality: "finalized";
  onchain: { wishCount: string; wishesHash: Hash; snapshotHash: Hash; rulesHash: Hash };
  entries: SnapshotEntry[]; digest: string;
}
export type SnapshotResult = { ok: true; snapshot: SnapshotExport; bytes: string } | { ok: false; stop: "pre-cutoff" | "no-entries" | "incomplete" | "reorg" | "rpc"; message: string };

export async function buildSnapshot(client: PublicClient, rt: Runtime, onProgress: (done: number, total: number) => void = () => {}): Promise<SnapshotResult> {
  let fin;
  try { fin = await client.getBlock({ blockTag: "finalized" }); } catch (e) { return { ok: false, stop: "rpc", message: `Finalized block unavailable: ${(e as Error).message.split("\n")[0]}` }; }
  const at = fin.number!;
  const read = <T,>(fn: string, args: readonly unknown[] = []) => client.readContract({ address: rt.address, abi: rt.abi, functionName: fn, args, blockNumber: at } as never) as Promise<T>;
  try {
    const deadline = await read<bigint>("deadline");
    if (deadline !== DEADLINE) return { ok: false, stop: "incomplete", message: `Contract cutoff ${deadline} differs from the published 2027-01-01 00:00 UTC.` };
    if (fin.timestamp < deadline) return { ok: false, stop: "pre-cutoff", message: `Finalized block ${at} is before the cutoff (2027-01-01 00:00 UTC). No snapshot exists yet.` };
    const [count, wishesHash, snapshotHash, rulesHash] = await Promise.all([read<bigint>("wishCount"), read<Hash>("wishesHash"), read<Hash>("snapshotHash"), read<Hash>("rulesHash")]);
    if (count === 0n) return { ok: false, stop: "no-entries", message: "N = 0: no paid wishes. Nothing is judged or settled." };
    const entries: SnapshotEntry[] = [];
    for (let start = 0n; start < count; start += PAGE_SIZE) {
      const page = await read<{ id: bigint; author: Address; slot: number; wish: string }[]>("wishesPage", [start, PAGE_SIZE]);
      if (!page.length) break;
      for (const w of page) entries.push({ id: Number(w.id), owner: w.author, slot: Number(w.slot), text: w.wish, contentHash: keccak256(toBytes(w.wish)) });
      onProgress(entries.length, Number(count));
    }
    if (BigInt(entries.length) !== count) return { ok: false, stop: "incomplete", message: `Indexed ${entries.length} of ${count} paid wishes. Missing evidence; nothing exported.` };
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].id !== i + 1) return { ok: false, stop: "incomplete", message: `Wish IDs are not contiguous at position ${i + 1}.` };
      if (!entries[i].text.length) return { ok: false, stop: "incomplete", message: `Wish ${entries[i].id} has empty text.` };
    }
    const again = await client.getBlock({ blockNumber: at });
    const nowFin = await client.getBlock({ blockTag: "finalized" });
    if (again.hash !== fin.hash || nowFin.number! < at) return { ok: false, stop: "reorg", message: `Block ${at} changed from ${fin.hash} to ${again.hash}. Reorg rejected.` };
    const body = {
      schema: SNAPSHOT_SCHEMA as typeof SNAPSHOT_SCHEMA, chainId: rt.chain.id, contract: rt.address, cutoff: Number(deadline), cutoffIso: new Date(Number(deadline) * 1000).toISOString(),
      block: { number: at.toString(), hash: fin.hash!, timestamp: Number(fin.timestamp) }, finality: "finalized" as const,
      onchain: { wishCount: count.toString(), wishesHash, snapshotHash, rulesHash }, entries,
    };
    const digest = await sha256Text(canonicalJson(body));
    const snapshot = { ...body, digest };
    return { ok: true, snapshot, bytes: JSON.stringify(snapshot, null, 1) };
  } catch (e) {
    return { ok: false, stop: "rpc", message: `Read failed at block ${at}: ${(e as Error).message.split("\n")[0]}. Nothing exported.` };
  }
}

/** Re-check an exported snapshot file: schema, contiguous IDs, content hashes and canonical digest. */
export async function verifySnapshotFile(v: SnapshotExport): Promise<string[]> {
  const errs: string[] = [];
  if (v?.schema !== SNAPSHOT_SCHEMA) return ["not an imd-tree-snapshot-export-v1 file"];
  if (v.cutoff !== Number(DEADLINE)) errs.push("cutoff differs");
  if (v.block.timestamp < v.cutoff) errs.push("block is before the cutoff");
  if (!v.entries.length) errs.push("N = 0");
  v.entries.forEach((e, i) => { if (e.id !== i + 1) errs.push(`id ${e.id} out of order`); if (keccak256(toBytes(e.text)) !== e.contentHash) errs.push(`content hash of ${e.id} differs`); });
  const { digest, ...body } = v;
  if ((await sha256Text(canonicalJson(body))) !== digest) errs.push("canonical digest differs");
  return errs.slice(0, 10);
}
