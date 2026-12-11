// A small, strict JSON Schema subset validator for operator imports, plus canonical JSON and digests.
// Imported files are data: nothing here evaluates them, and wish text is never rendered as HTML.
import SCHEMAS from "../../public/schemas/operator-adapter-v1.json";

type Schema = Record<string, unknown>;
const DEFS = SCHEMAS.$defs as Record<string, Schema>;
export const KINDS = SCHEMAS.kinds as Record<string, { source: string; schema: Schema }>;
export type ImportKind = keyof typeof SCHEMAS.kinds;

const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

export function validate(value: unknown, schema: Schema, path = "$"): string[] {
  if (typeof schema.$ref === "string") return validate(value, DEFS[schema.$ref], path);
  const errs: string[] = [];
  const t = typeOf(value);
  if (schema.type) {
    const allowed = ([] as string[]).concat(schema.type as string);
    const ok = allowed.some((a) => a === t || (a === "number" && (t === "integer" || t === "number")));
    if (!ok) return [`${path}: expected ${allowed.join(" or ")}, got ${t}`];
  }
  if ("const" in schema && value !== schema.const) errs.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errs.push(`${path}: must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: does not match ${schema.pattern}`);
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errs.push(`${path}: too short`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errs.push(`${path}: below ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) errs.push(`${path}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errs.push(`${path}: needs at least ${schema.minItems} items, has ${value.length}`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errs.push(`${path}: allows at most ${schema.maxItems} items, has ${value.length}`);
    if (schema.items) for (let i = 0; i < value.length && errs.length < 20; i++) errs.push(...validate(value[i], schema.items as Schema, `${path}[${i}]`));
  }
  if (t === "object") {
    const o = value as Record<string, unknown>;
    for (const k of (schema.required as string[] | undefined) ?? []) if (!(k in o)) errs.push(`${path}.${k}: required`);
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const [k, v] of Object.entries(o)) {
      if (props[k]) errs.push(...validate(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: not allowed`);
    }
  }
  return errs.slice(0, 20);
}

export function validateKind(kind: string, value: unknown): string[] {
  const k = KINDS[kind];
  return k ? validate(value, k.schema) : [`unknown kind ${kind}`];
}

/** The first schema an imported value satisfies, or every kind's errors. Strict JSON only. */
export function detectKind(text: string): { kind: string | null; value: unknown; errors: string[] } {
  let value: unknown;
  try { value = JSON.parse(text); } catch (e) { return { kind: null, value: null, errors: [`not JSON: ${(e as Error).message}`] }; }
  const all: string[] = [];
  for (const kind of Object.keys(KINDS)) {
    const errs = validateKind(kind, value);
    if (!errs.length) return { kind, value, errors: [] };
    all.push(`${kind}: ${errs[0]}`);
  }
  return { kind: null, value, errors: all };
}

/** Canonical JSON: keys sorted at every depth, no whitespace, bigint as decimal string. */
export function canonicalJson(v: unknown): string {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export async function sha256Text(s: string | Uint8Array): Promise<string> {
  const bytes = typeof s === "string" ? new TextEncoder().encode(s) : s;
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Ranking used by the judging protocol: sum scores, ties by ascending numeric ID, top min(10, N). */
export function rankTotals(totals: Map<number, number>): { ranking: { id: number; total: number }[]; winners: number[] } {
  const ranking = [...totals].map(([id, total]) => ({ id, total })).sort((a, b) => b.total - a.total || a.id - b.id);
  return { ranking, winners: ranking.slice(0, Math.min(10, ranking.length)).map((r) => r.id) };
}

/** Packed scores as in judging/protocol encodeScores: 16 bits per wish, s<<10 | o<<5 | i, canonical base64. */
export function decodePackedScores(b64: string, n: number): [number, number, number][] {
  const bin = atob(b64);
  if (bin.length !== n * 2 || btoa(bin) !== b64) throw new Error(`packed scores must be ${n * 2} bytes of canonical base64`);
  const out: [number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    const p = (bin.charCodeAt(i * 2) << 8) | bin.charCodeAt(i * 2 + 1);
    const s = p >> 10, o = (p >> 5) & 31, m = p & 31;
    if (s > 40 || o > 30 || m > 30) throw new Error(`score out of range for entry ${i + 1}`);
    out.push([s, o, m]);
  }
  return out;
}
