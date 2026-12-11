// Classification of one imported operator file. Every file is untrusted: any failure is returned as a refused
// entry and never reaches the review or the tree. A snapshot export may be as large as 10,000 maximum-length
// entries (MAX_SNAPSHOT_FILE_BYTES); every other evidence file keeps the 8 MB bound.
import type { PublicClient } from "viem";
import type { Runtime } from "../config";
import { MAX_EVIDENCE_FILE_BYTES, MAX_SNAPSHOT_FILE_BYTES, SNAPSHOT_SCHEMA, verifySnapshotFile } from "./snapshot";
import { detectKind } from "./validate";

export interface Classified { kind: string | null; value: unknown; errors: string[] }

export async function classifyImport(raw: string, size: number, chain: { client: PublicClient; rt: Runtime } | null): Promise<Classified> {
  if (size > MAX_SNAPSHOT_FILE_BYTES) return { kind: null, value: null, errors: [`File is ${size} bytes, over the ${MAX_SNAPSHOT_FILE_BYTES}-byte snapshot budget`] };
  let value: unknown;
  try { value = JSON.parse(raw); } catch (e) { return { kind: null, value: null, errors: [`not JSON: ${(e as Error).message}`] }; }
  const isSnapshot = !!value && typeof value === "object" && (value as { schema?: unknown }).schema === SNAPSHOT_SCHEMA;
  if (!isSnapshot && size > MAX_EVIDENCE_FILE_BYTES) return { kind: null, value: null, errors: [`File larger than ${MAX_EVIDENCE_FILE_BYTES} bytes; only a snapshot export may be larger`] };
  if (isSnapshot) {
    const errors = await verifySnapshotFile(value, chain);
    return { kind: "snapshot-export", value, errors };
  }
  const d = detectKind(raw);
  return { kind: d.kind, value: d.value, errors: d.kind ? [] : d.errors };
}
