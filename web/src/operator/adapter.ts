// Browser adapter for the operator's judging service (service/src/server.mjs routes) and for IMD's public
// API. The service URL is set by the operator in this browser only, validated, and never needed to view the
// bundled public evidence. No secrets live here: payments and signatures happen in the payer's wallet.
import { sha256Text, validateKind } from "./validate";

export const IMD_API = "https://api.imd.fun";
export const SITE_URL = "https://christmastree.imd.site/";
export const SITE_ID = "7caf305b-82ce-4395-bac7-9ee8e79d72aa";
export const ORIGINAL_PROJECT = "a253c827-c5f5-4df0-82d0-2f6081805bb0";
export const REHEARSAL_JOB = "5754615d-38c2-4b84-8103-8dd3f6caa50c";
export const REHEARSAL_DIR = `./evidence/rehearsal-${REHEARSAL_JOB.slice(0, 8)}`;
const KEY = "imd-tree-operator-service-url";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** HTTPS origin plus optional path, no credentials, query or fragment, a dotted host. */
export function validateServiceUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try { u = new URL(input.trim()); } catch { return { ok: false, error: "Not a URL." }; }
  if (u.protocol !== "https:") return { ok: false, error: "The service must use HTTPS." };
  if (u.username || u.password) return { ok: false, error: "Credentials in the URL are not allowed." };
  if (u.search || u.hash) return { ok: false, error: "Remove the query and fragment." };
  if (!u.hostname.includes(".") || /^(localhost|127\.|0\.|\[)/.test(u.hostname)) return { ok: false, error: "Use the service's public hostname." };
  return { ok: true, url: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}
export const loadServiceUrl = () => { try { const v = localStorage.getItem(KEY); return v && validateServiceUrl(v).ok ? v : null; } catch { return null; } };
export const saveServiceUrl = (v: string | null) => { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch { /* private mode */ } };

export interface Fetched<T = unknown> { ok: boolean; status: number | null; value: T | null; raw: string; errors: string[]; url: string; at: string }

async function getJson<T>(url: string, kind: string | null, init?: RequestInit): Promise<Fetched<T>> {
  const at = new Date().toISOString();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000), headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}) } });
    const raw = await res.text();
    let value: unknown = null;
    try { value = JSON.parse(raw); } catch { return { ok: false, status: res.status, value: null, raw, errors: ["Response is not JSON"], url, at }; }
    if (!res.ok) return { ok: false, status: res.status, value: value as T, raw, errors: [`HTTP ${res.status}${(value as { error?: string })?.error ? `: ${(value as { error: string }).error}` : ""}`], url, at };
    const errors = kind ? validateKind(kind, value) : [];
    return { ok: errors.length === 0, status: res.status, value: value as T, raw, errors, url, at };
  } catch (e) { return { ok: false, status: null, value: null, raw: "", errors: [`Unavailable: ${(e as Error).message}`], url, at }; }
}

export const SERVICE_ROUTES = {
  results: { path: "/v1/results", kind: "service-results" },
  settlement: { path: "/v1/settlement", kind: "service-settlement" },
  status: { path: "/v1/status", kind: null },
  readiness: { path: "/v1/readiness", kind: null },
} as const;
export const fetchService = (base: string, route: keyof typeof SERVICE_ROUTES) => getJson(`${base}${SERVICE_ROUTES[route].path}`, SERVICE_ROUTES[route].kind);
export const fetchJudgingRequest = (base: string, id: string) => UUID.test(id) ? getJson(`${base}/v1/judging-requests/${id}`, "service-judging-request") : Promise.resolve({ ok: false, status: null, value: null, raw: "", errors: ["Not a request UUID"], url: "", at: new Date().toISOString() } as Fetched);

/** project.head of the original project, from IMD's public job record. */
export async function readProjectHead(): Promise<{ head: string | null; running: unknown; error: string | null; raw: string }> {
  const r = await getJson<{ project?: { head?: string; running?: unknown } }>(`${IMD_API}/jobs/${ORIGINAL_PROJECT}`, null);
  const head = r.value?.project?.head ?? null;
  if (!r.ok || !head || !UUID.test(head)) return { head: null, running: null, error: r.errors[0] ?? "project.head missing", raw: r.raw };
  return { head, running: r.value?.project?.running ?? null, error: null, raw: r.raw };
}

export interface Inventory { schema: "imd-tree-release-inventory-v1"; sourceRevision: string; sourceRevisionKind?: string; sourceTrees?: Record<string, string>; generatedAt: string; files: { path: string; sha256: string; bytes: number }[]; inventorySha256: string }

/** The job.continue request that updates the same site name. Never carries repoUrl or baseCommit. */
export function continuationRequest(head: string, inv: Inventory) {
  if (!UUID.test(head)) throw new Error("project.head must be a job UUID");
  if (!/^[0-9a-f]{40}$/.test(inv.sourceRevision)) throw new Error("The inventory names no tested source revision");
  const objective = [
    `Publish the tested IMD CHRISTMAS TREE release at ${SITE_URL} (site ${SITE_ID}, original project ${ORIGINAL_PROJECT}).`,
    `Tested source revision: git tree ${inv.sourceRevision} of web/ (git rev-parse <commit>:web must equal it). Serve its committed dist/ unchanged; release inventory sha256 ${inv.inventorySha256} over ${inv.files.length} files (dist/release-inventory.json).`,
    "Keep Ethereum mainnet contract 0xfe324945bf6dd21f293cfadeabf2515a76874055: no new deployment, token, pool or changed economics. Sales stay closed until every release gate passes and the owner opens them.",
    "Done only when the site record for this name serves asset hashes equal to the inventory.",
  ].join("\n");
  const input = { parentJobId: head, objective, skill: "build-website", ipfs: true } as Record<string, unknown>;
  for (const k of ["repoUrl", "baseCommit", "projectId", "deploymentLaunchId", "onchain", "launch", "launchKind", "economics"]) if (k in input) throw new Error(`${k} is refused on a continuation`);
  return { action: "job.continue", input };
}

/** IMD's free check (POST /requests/check): no token, no price held. Run only when the operator asks. */
export const runFreeCheck = (body: ReturnType<typeof continuationRequest>) => getJson(`${IMD_API}/requests/check`, "continuation-check", { method: "POST", body: JSON.stringify(body) });

/** The bundled release inventory, accepted only when its digest recomputes over its own file list. */
export async function loadInventory(): Promise<Inventory | null> {
  try {
    const r = await fetch("./release-inventory.json", { cache: "no-cache" });
    if (!r.ok) return null;
    const v = await r.json() as Inventory;
    if (v?.schema !== "imd-tree-release-inventory-v1" || !Array.isArray(v.files) || !/^[0-9a-f]{40}$/.test(v.sourceRevision)) return null;
    const canonical = JSON.stringify(v.files.map((f) => ({ bytes: f.bytes, path: f.path, sha256: f.sha256 })));
    return (await sha256Text(canonical)) === v.inventorySha256 ? v : null;
  } catch { return null; }
}

export function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
}
