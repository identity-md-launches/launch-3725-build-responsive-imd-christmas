// Run after emit-manifest: checks the export is complete (every manifest asset present with its hash, every
// rehearsal judge report retained byte-identical) and writes dist/release-inventory.json: the tested source
// revision, plus path, size and SHA-256 of every exported file. The site's same-name publication control
// embeds this inventory in the job.continue request.
//
// sourceRevision is the git tree ID of web/ (source, lockfile, tests), computed from the files git would
// commit. It is independent of the commit that later carries it: `git rev-parse <commit>:web` must equal it.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Git tree object ID of a directory, over the files `git ls-files -co --exclude-standard` lists. */
export function gitTree(dir) {
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", dir], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean)
    .filter((p) => existsSync(join(root, p)));
  const tree = new Map();
  for (const p of listed) {
    const parts = relative(dir, p).split("/");
    let node = tree;
    for (const d of parts.slice(0, -1)) { if (!node.has(d)) node.set(d, new Map()); node = node.get(d); }
    node.set(parts.at(-1), p);
  }
  const blob = (b) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest();
  const hashTree = (node) => {
    const entries = [...node].map(([name, v]) => {
      if (v instanceof Map) return { name, key: `${name}/`, mode: "40000", id: hashTree(v) };
      const st = lstatSync(join(root, v));
      const mode = st.isSymbolicLink() ? "120000" : st.mode & 0o111 ? "100755" : "100644";
      return { name, key: name, mode, id: blob(readFileSync(join(root, v))) };
    }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const body = Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), e.id])));
    return createHash("sha1").update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body])).digest();
  };
  return hashTree(tree).toString("hex");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const files = walk(dist).map((p) => relative(dist, p).split(sep).join("/")).filter((p) => p !== "release-inventory.json").sort()
    .map((path) => { const b = readFileSync(join(dist, path)); return { path, sha256: sha256(b), bytes: b.length }; });
  const byPath = new Map(files.map((f) => [f.path, f]));
  const manifest = JSON.parse(readFileSync(join(dist, "imd-deployment.json"), "utf8"));
  const problems = [];
  for (const a of manifest.assets ?? []) if (byPath.get(a.path)?.sha256 !== a.sha256) problems.push(`manifest asset ${a.path} missing or changed`);
  const ev = "evidence/rehearsal-5754615d";
  const result = JSON.parse(readFileSync(join(dist, ev, "result.json"), "utf8"));
  const reports = result.files.filter((f) => /^artifacts\/goal\/items\/judge-\d{2}\/result\.md$/.test(f.path));
  if (reports.length !== 50) problems.push(`rehearsal result lists ${reports.length} judge reports, expected 50`);
  for (const f of reports) if (byPath.get(`${ev}/reports/${f.hash}`)?.sha256 !== f.hash) problems.push(`rehearsal report ${f.path} (${f.hash}) not exported`);
  if (problems.length) throw new Error(`Export incomplete:\n${problems.slice(0, 20).join("\n")}`);
  const canonical = JSON.stringify(files.map((f) => ({ bytes: f.bytes, path: f.path, sha256: f.sha256 })));
  const inventory = {
    schema: "imd-tree-release-inventory-v1",
    sourceRevision: gitTree("web"), sourceRevisionKind: "git tree ID of web/ (check: git rev-parse <commit>:web)",
    sourceTrees: { web: gitTree("web"), judging: gitTree("judging"), service: gitTree("service"), contracts: gitTree("contracts") },
    generatedAt: new Date().toISOString(), files, inventorySha256: sha256(canonical),
  };
  writeFileSync(join(dist, "release-inventory.json"), JSON.stringify(inventory, null, 1) + "\n");
  console.log(`release-inventory.json: ${files.length} files, source tree ${inventory.sourceRevision}, inventory ${inventory.inventorySha256}`);
}
