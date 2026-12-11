// Operator review in a real browser against the built export (vite preview).
// Usage: node tests/e2e/operator.mjs http://127.0.0.1:4173/ [shots-dir]
//   FORK_RPC=http://127.0.0.1:8550  also runs the wallet review on a local anvil fork (SIMULATED: owner impersonated,
//   terms set by the runner with anvil's public test key as signer). The fork run never touches mainnet.
// IMD_CHROMIUM optionally names a Chromium executable.
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
const base = process.argv[2] ?? "http://127.0.0.1:4173/";
const shots = process.argv[3];
const FORK = process.env.FORK_RPC;
const OWNER = "0x48E4E74fE1d0c14404cEB57B9fec5b21329C6ec9";
const OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`); };
const via = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const proxy = via ? (({ protocol, host, username, password }) => ({ server: `${protocol}//${host}`, bypass: "127.0.0.1,localhost", ...(username ? { username: decodeURIComponent(username), password: decodeURIComponent(password) } : {}) }))(new URL(via)) : undefined;
const browser = await chromium.launch({ proxy, executablePath: process.env.IMD_CHROMIUM || undefined, args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });

/** EIP-6963 wallet that forwards every call to the fork; accounts switch via window.__switch(addr). SIMULATED. */
const forkWallet = (rpc, account) => `(() => {
  let accounts = ["${account}"]; const listeners = {}; let id = 0;
  const emit = (e, v) => (listeners[e] || []).forEach((f) => f(v));
  window.__switch = (a) => { accounts = [a]; emit("accountsChanged", accounts); };
  const provider = { request: async ({ method, params }) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return accounts;
    if (method === "eth_chainId") return "0x1";
    if (method === "wallet_getPermissions" || method === "wallet_requestPermissions") return [{ parentCapability: "eth_accounts" }];
    if (method === "wallet_switchEthereumChain") return null;
    if (method === "eth_sendTransaction") params = [{ ...params[0], from: accounts[0] }];
    const r = await fetch("${rpc}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params || [] }) }).then((x) => x.json());
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code, data: r.error.data });
    return r.result;
  }, on: (e, f) => { (listeners[e] ||= []).push(f); }, removeListener: () => {} };
  const info = { uuid: "4f0c3c4e-0000-4000-8000-000000000002", name: "Fork Test Wallet", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='28' height='28'/>", rdns: "dev.test.forkwallet" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce); announce();
})()`;

async function open(width, height, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 600 });
  const p = await ctx.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(String(e)));
  if (opts.failRpc) await p.route(/publicnode|1rpc|mevblocker|drpc/, (r) => r.fulfill({ status: 503, body: "unavailable" }));
  if (opts.fork) {
    await p.addInitScript(forkWallet(opts.fork, OWNER));
    await p.route("**/imd-deployment.json", async (r) => {
      const m = await (await r.fetch()).json();
      m.network.rpcUrls = [opts.fork];
      m.release = { ...m.release, releasedAt: "SIMULATED", ready: true, salesAuthorized: true, serviceUrl: "https://judging.test.invalid",
        gates: m.release.gates.map((g) => ({ ...g, status: "verified", evidence: "SIMULATED fork run", missing: null })) };
      await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(m) });
    });
  }
  await p.goto(base, { waitUntil: "domcontentloaded" });
  await p.waitForSelector("[data-testid=open-panel], [data-testid=panel]:visible", { timeout: 30000 });
  return { p, ctx, errors };
}
async function toOperator(p) {
  if (await p.locator("[data-testid=open-panel]").isVisible()) await p.click("[data-testid=open-panel]");
  await p.getByRole("button", { name: "Operator", exact: true }).click();
  await p.waitForSelector("[data-testid=ops-gates]");
}

try {
  for (const w of [320, 390]) {
    const { p, ctx, errors } = await open(w, 760);
    // keyboard: reach the main action with Tab and open the panel with Enter
    let reached = false;
    for (let i = 0; i < 25 && !reached; i++) { await p.keyboard.press("Tab"); reached = await p.evaluate(() => document.activeElement?.getAttribute("data-testid") === "open-panel"); }
    check(`${w}: keyboard reaches the main action`, reached);
    if (reached) { await p.keyboard.press("Enter"); check(`${w}: Enter opens the panel`, await p.locator("[data-testid=panel]").isVisible()); }
    await toOperator(p);
    await p.waitForSelector("[data-testid=owner-steps]", { timeout: 60000 });
    const steps = await p.locator("[data-testid=owner-steps] > li").allInnerTexts();
    check(`${w}: seven ordered owner actions`, steps.length === 7, steps.map((s) => s.split("\n")[0]).join(" | "));
    check(`${w}: all blocked on today's closed contract`, steps.every((s) => /Blocked/.test(s)));
    check(`${w}: ABI signature shown`, steps[0].includes("setJudgingTerms(address,uint16,uint16,uint16,string,(string,string)[])"));
    check(`${w}: no horizontal overflow`, await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    const scroll = await p.evaluate(() => { const el = document.querySelector("[data-testid=panel]"); const before = el.scrollHeight > el.clientHeight; el.scrollTop = 400; return { before, top: el.scrollTop }; });
    check(`${w}: panel scrolls inside itself`, scroll.before && scroll.top > 0, JSON.stringify(scroll));
    await p.getByText("Judging evidence", { exact: true }).click();
    await p.waitForSelector("[data-testid=panel-check]", { timeout: 30000 });
    const ev = await p.locator("[data-testid=panel-check]").innerText();
    check(`${w}: rehearsal blocks on judge-28 fenced JSON`, /judge-28/.test(ev) && /Fenced JSON inside prose/.test(ev) && /Blocked/.test(ev), ev.split("\n")[0]);
    await p.getByText("Finalized paid-wish snapshot", { exact: true }).click();
    await p.click("[data-testid=snapshot-export]");
    await p.waitForFunction(() => /cutoff|unavailable|Read failed/i.test(document.querySelector("[data-testid=snapshot-status]")?.textContent ?? ""), null, { timeout: 60000 });
    check(`${w}: snapshot refuses before the cutoff`, /before the cutoff/.test(await p.locator("[data-testid=snapshot-status]").innerText()));
    await p.getByText("Import operator files", { exact: true }).click();
    await p.setInputFiles("[data-testid=import-files]", [
      { name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"schema":"tree-rehearsal-v1","task":"judge-01","scores":[{"id":1,"sincerity":41,"originality":0,"impact":0}]}') },
      { name: "goal.json", mimeType: "application/json", buffer: Buffer.from('{"kind":"goal","jobId":"5754615d-38c2-4b84-8103-8dd3f6caa50c"}') },
      { name: "proposals.json", mimeType: "application/json", buffer: readFileSync("../docs/owner/setup-proposals.json") },
    ]);
    await p.waitForFunction(() => document.querySelectorAll("[data-testid=imports] > li").length === 3, null, { timeout: 10000 });
    const imp = await p.locator("[data-testid=imports]").innerText();
    check(`${w}: malformed import refused, valid kinds recognised`, /bad\.json\s+refused/.test(imp) && /goal\.json\s+goal-admitted/.test(imp), imp.replace(/\s+/g, " ").slice(0, 200));
    await p.getByText("Operator service", { exact: true }).click();
    await p.fill("input[placeholder='https://']", "http://judging.example.org");
    await p.getByRole("button", { name: "Read service" }).click();
    check(`${w}: non-HTTPS service URL refused`, await p.getByText("The service must use HTTPS.").isVisible());
    await p.getByText("Signed result and settlement", { exact: true }).click();
    await p.click("[data-testid=verify-settlement]");
    check(`${w}: settlement unavailable without a signed result`, /Settlement unavailable/.test(await p.locator("section.ops").innerText()));
    check(`${w}: no page errors`, errors.length === 0, errors.join("; ").slice(0, 200));
    if (shots) await p.screenshot({ path: `${shots}/operator-${w}.png` });
    await ctx.close();
  }
  {
    const { p, ctx } = await open(390, 760, { failRpc: true });
    await toOperator(p);
    await p.waitForSelector("text=Unavailable until the contract is read", { timeout: 180000 });
    check("RPC failure: owner actions unavailable, not zero", !(await p.locator("[data-testid=owner-steps]").count()));
    await ctx.close();
  }
  if (FORK) {
    const { p, ctx, errors } = await open(1440, 900, { fork: FORK });
    const connect = p.getByRole("button", { name: "Connect", exact: true });
    await connect.waitFor({ timeout: 30000 });
    await connect.click();
    await p.getByRole("button", { name: /Fork Test Wallet/ }).click();
    await p.waitForSelector("text=Disconnect", { timeout: 20000 });
    await toOperator(p);
    await p.waitForSelector("[data-testid=review-open]:enabled", { timeout: 60000 });
    await p.click("[data-testid=review-open]");
    await p.waitForSelector("[data-testid=tx-review]", { timeout: 30000 });
    const rv = await p.locator("[data-testid=tx-review]").innerText();
    check("fork: review shows simulation block, gas and fee cap (SIMULATED)", /Simulated at block/.test(rv) && /Gas estimate/.test(rv) && /Cost cap/.test(rv), rv.replace(/\s+/g, " ").slice(0, 160));
    await p.evaluate((a) => window.__switch(a), OTHER);
    await p.waitForSelector("[data-testid=review-note]", { timeout: 15000 });
    check("fork: account change discards the prepared review", /discarded/.test(await p.locator("[data-testid=review-note]").innerText()) && !(await p.locator("[data-testid=tx-review]").count()));
    await p.evaluate((a) => window.__switch(a), OWNER);
    await p.waitForSelector("[data-testid=review-open]:enabled", { timeout: 30000 });
    await p.click("[data-testid=review-open]");
    await p.waitForSelector("[data-testid=tx-review]", { timeout: 30000 });
    await p.getByRole("button", { name: "Send from my wallet" }).click();
    await p.waitForSelector("[data-testid=confirmations]", { timeout: 60000 });
    const tx = await p.locator(".card.tx").innerText();
    check("fork: openSales sent from the wallet, receipt and confirmations shown (SIMULATED)", /Confirmed in block/.test(tx) && /Confirmations: \d+/.test(tx), tx.replace(/\s+/g, " ").slice(0, 200));
    const open_ = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: "0xfe324945bf6dd21f293cfadeabf2515a76874055", data: "0xaff5c624" }, "latest"] }) }).then((r) => r.json());
    check("fork: salesOpened() true on the fork only", /1$/.test(open_.result ?? ""), open_.result ?? JSON.stringify(open_.error));
    check("fork: no page errors", errors.length === 0, errors.join("; ").slice(0, 200));
    if (shots) await p.screenshot({ path: `${shots}/operator-fork-1440.png` });
    await ctx.close();
  }
} catch (e) { check("operator e2e run", false, String(e).slice(0, 400)); }
await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
