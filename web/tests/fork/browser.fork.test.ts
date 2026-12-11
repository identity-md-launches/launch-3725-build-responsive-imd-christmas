// The site's own browser controls, driven in headless Chromium, against a LOCAL anvil fork of Ethereum mainnet
// running the deployed contract: open sales, purchases with a referral and repeat buyers, a pending receipt,
// the finalized snapshot export, startAttempt, Goal review and bind, judging evidence import (malformed report,
// then a corrected accepted resubmission), signed-result verification (wrong signature, wrong request binding),
// settlement once, duplicate settlement, a wallet with several wins claiming once, and a refused double claim.
// Opt-in: build first, then
//   IMD_FORK=1 IMD_MAINNET_RPC=<mainnet rpc> npx vitest run tests/fork/browser.fork.test.ts
// SIMULATED: the owner is impersonated on the fork; the oracle signer is anvil's public test key #3; the Goal ID,
// oracle request, fee payment record and the 50 judges are fixtures. Nothing is sent to mainnet.
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import {
  createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseEther, toHex,
  type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
// @ts-ignore: plain ESM protocol module from the pinned source
import { encodeReport } from "../../../judging/protocol/index.mjs";
import abiJson from "../../public/abi/ImdChristmasTreeV3.json";
import manifest from "../../deployment/mainnet.json";
import { readAccount, readTree } from "../../src/chain";
import { attemptContext, buildGoal, uuidWord } from "../../src/operator/goal";
import { projectionHash, type SnapshotExport } from "../../src/operator/snapshot";
import { sha256Text } from "../../src/operator/validate";

const RUN = process.env.IMD_FORK === "1";
const PORT = 8551, RPC = `http://127.0.0.1:${PORT}`, SITE = "http://127.0.0.1:4181/";
const abi = abiJson as Abi;
const ADDRESS = manifest.contracts[0].address as Address;
const OWNER = manifest.expectedOwner as Address;
const SIGNER = privateKeyToAccount("0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"); // anvil #3, fork only
const alice = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const bob = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const carol = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const chain = { ...mainnet, rpcUrls: { default: { http: [RPC] } } };
const rt = { manifest: { ...(manifest as object) }, chain, address: ADDRESS, abi, rpcUrls: [RPC] } as never as Parameters<typeof readTree>[1];
const GOAL_ID = "0123abcd-0000-4000-8000-00000000000f", ORACLE_REQ = "0123abcd-0000-4000-8000-0000000000aa", PANEL_JOB = "0123abcd-0000-4000-8000-0000000000bb";
const REQUEST_KEY = "11111111-2222-4333-8444-555555555555";
const log: Record<string, unknown> = { simulated: true, contract: ADDRESS, chainId: 1, checks: [] as unknown[] };
const record = (name: string, detail: unknown = null) => { (log.checks as unknown[]).push({ name, ok: true, detail }); };

let anvil: ChildProcess, preview: ChildProcess, browser: Browser, page: Page, client: PublicClient;
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC, { timeout: 180_000 }) });
const mine = (blocks = 1) => test.mine({ blocks });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const forkWallet = (rpc: string, account: string) => `(() => {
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

const as = async (a: Address) => { await page.evaluate((x) => (window as unknown as { __switch: (a: string) => void }).__switch(x), a); await wait(1500); };
const tab = async (name: string) => { await page.getByRole("button", { name, exact: true }).first().click(); };
const section = async (name: string) => { const s = page.getByText(name, { exact: true }); const d = s.locator(".."); if (!(await d.evaluate((el) => (el as HTMLDetailsElement).open))) await s.click(); };
const txDone = async () => {
  await page.waitForFunction(() => /Confirmed in block|reverted|failed|Rejected|cancel/i.test(document.querySelector(".card.tx")?.textContent ?? ""), null, { timeout: 120_000 });
  const t = await page.locator(".card.tx").innerText();
  expect(t).toMatch(/Confirmed in block/);
  return t;
};
const files = (list: Record<string, unknown>) => Object.entries(list).map(([name, v]) => ({ name, mimeType: "application/json", buffer: Buffer.from(typeof v === "string" ? v : JSON.stringify(v)) }));
async function importFiles(list: Record<string, unknown>) {
  await tab("Operator"); await section("Import operator files");
  const before = await page.locator("[data-testid=imports] > li").count();
  await page.setInputFiles("[data-testid=import-files]", files(list));
  await page.waitForFunction((n) => document.querySelectorAll("[data-testid=imports] > li").length === n, before + Object.keys(list).length, { timeout: 60_000 });
  return (await page.locator("[data-testid=imports]").innerText()).replace(/\s+/g, " ");
}
async function ownerSend(key: string) {
  await tab("Operator"); await section("Owner actions, in order");
  await page.waitForSelector(`[data-testid=review-${key}]:enabled`, { timeout: 90_000 });
  await page.click(`[data-testid=review-${key}]`);
  await page.waitForSelector("[data-testid=tx-review]", { timeout: 60_000 });
  const rv = await page.locator("[data-testid=tx-review]").innerText();
  expect(rv).toMatch(/Simulated at block/);
  await page.getByRole("button", { name: "Send from my wallet" }).click();
  return { review: rv.replace(/\s+/g, " "), tx: (await txDone()).replace(/\s+/g, " ") };
}
async function buy(who: typeof alice, slot: number, wish: string, ref: Address | "" = "") {
  await as(who.address);
  await tab("Hang");
  await page.locator("textarea").fill(wish);
  if (!(await page.locator("[data-testid=slot-input]").isVisible())) await page.getByText("Advanced: slot number and referrer").click();
  await page.fill("[data-testid=slot-input]", String(slot));
  await page.fill("[data-testid=ref-input]", ref);
  await page.waitForSelector("[data-testid=buy]:enabled", { timeout: 60_000 });
  await page.click("[data-testid=buy]");
  // the site re-checks the referral split; if it changed it asks again
  await wait(1500);
  if (await page.locator("[data-testid=buy]:enabled").count() && !(await page.locator(".card.tx").count())) await page.click("[data-testid=buy]");
}

describe.skipIf(!RUN)("browser controls on a mainnet fork (SIMULATED)", () => {
  beforeAll(async () => {
    anvil = spawn("anvil", ["--fork-url", process.env.IMD_MAINNET_RPC!, "--port", String(PORT), "--chain-id", "1", "--silent"], { stdio: "ignore" });
    preview = spawn("npx", ["vite", "preview", "--port", "4181", "--strictPort", "--host", "127.0.0.1"], { stdio: "ignore" });
    client = createPublicClient({ chain, transport: http(RPC) }) as PublicClient;
    for (let i = 0; i < 180; i++) { try { await client.getBlockNumber({ cacheTime: 0 }); break; } catch { await wait(500); } }
    const fb = await client.getBlock();
    log.forkBlock = { number: fb.number!.toString(), hash: fb.hash };
    const deployBlock = Number(fb.number) + 1; // no contract events before the fork: keeps log scans in range (test configuration)
    (rt as unknown as { manifest: { deployBlock: number } }).manifest.deployBlock = deployBlock;
    for (const a of [alice, bob, carol]) await test.setBalance({ address: a.address, value: parseEther("10") });
    await test.setBalance({ address: OWNER, value: parseEther("1") });
    await test.impersonateAccount({ address: OWNER });
    // SIMULATED terms: the runner freezes anvil #3 as oracle signer on the fork only.
    const termsHash = await createWalletClient({ account: OWNER, chain, transport: http(RPC) }).writeContract({ address: ADDRESS, abi, functionName: "setJudgingTerms", args: [SIGNER.address, 50, 50, 50, "SIMULATED fork question", []], chain, account: OWNER, gas: 3_000_000n });
    await mine(3);
    const termsReceipt = await client.waitForTransactionReceipt({ hash: termsHash });
    log.terms = { tx: termsHash, status: termsReceipt.status, block: termsReceipt.blockNumber, signer: SIGNER.address, note: "SIMULATED: runner set terms on the fork only" };
    if (termsReceipt.status !== "success") throw new Error("setJudgingTerms reverted on the fork");
    await mine(3);
    const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy;
    const proxy = proxyUrl ? (({ protocol, host, username, password }) => ({ server: `${protocol}//${host}`, bypass: "127.0.0.1,localhost", ...(username ? { username: decodeURIComponent(username), password: decodeURIComponent(password) } : {}) }))(new URL(proxyUrl)) : undefined;
    browser = await chromium.launch({ proxy, args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    page = await ctx.newPage();
    const errors: string[] = []; page.on("pageerror", (e) => errors.push(String(e))); log.pageErrors = errors;
    await page.addInitScript(forkWallet(RPC, OWNER));
    await page.route("**/imd-deployment.json", async (r) => {
      const m = await (await r.fetch()).json();
      m.network.rpcUrls = [RPC]; m.deployBlock = deployBlock;
      m.release = { ...m.release, releasedAt: "SIMULATED", ready: true, salesAuthorized: true, serviceUrl: "https://judging.test.invalid",
        gates: m.release.gates.map((g: object) => ({ ...g, status: "verified", evidence: "SIMULATED fork run", missing: null })) };
      await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(m) });
    });
    for (let i = 0; i < 60; i++) { try { await fetch(SITE); break; } catch { await wait(500); } }
    await page.goto(SITE, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid=open-panel], [data-testid=panel]:visible", { timeout: 60_000 });
    await page.waitForFunction(() => /Disconnect/.test(document.body.innerText) || [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Connect"), null, { timeout: 30_000 });
    if (!(await page.locator("text=Disconnect").count())) { // the EIP-6963 wallet may already be reconnected
      await page.getByRole("button", { name: "Connect", exact: true }).first().click();
      await page.getByRole("button", { name: /Fork Test Wallet/ }).click();
    }
    await page.waitForSelector("text=Disconnect", { timeout: 30_000 });
    if (await page.locator("[data-testid=open-panel]").isVisible()) await page.click("[data-testid=open-panel]");
  }, 240_000);

  afterAll(async () => {
    try { mkdirSync("../test/scratch/fork-shots", { recursive: true }); await page?.screenshot({ path: "../test/scratch/fork-shots/last.png" }); writeFileSync("../test/scratch/fork-shots/last.txt", await page.locator("body").innerText()); } catch { /* debug only */ }
    await browser?.close(); anvil?.kill(); preview?.kill();
    let inv: { sourceRevision?: string; inventorySha256?: string } = {};
    try { inv = JSON.parse(readFileSync("dist/release-inventory.json", "utf8")); } catch { /* no build */ }
    log.revision = { gitHead: execSync("git rev-parse HEAD").toString().trim(), testedWebTree: inv.sourceRevision ?? null, inventorySha256: inv.inventorySha256 ?? null };
    log.command = "IMD_FORK=1 IMD_MAINNET_RPC=<mainnet rpc> npx vitest run tests/fork/browser.fork.test.ts (after npm run build)";
    mkdirSync("../docs/evidence", { recursive: true });
    writeFileSync("../docs/evidence/browser-fork-flow.json", JSON.stringify(log, (_, v) => typeof v === "bigint" ? v.toString() : v, 2) + "\n");
  });

  const shot = async (n: string) => { try { mkdirSync("../test/scratch/fork-shots", { recursive: true }); await page.screenshot({ path: `../test/scratch/fork-shots/${n}.png` }); } catch { /* debug only */ } };
  it("purchase → snapshot → start → Goal bind → evidence → settlement → claims through the page", async () => {
    // 1. openSales through the owner review, sent from the wallet
    const open = await ownerSend("open");
    expect(await client.readContract({ address: ADDRESS, abi, functionName: "salesOpened" })).toBe(true);
    record("openSales via review and wallet", open.tx.slice(0, 160));
    await mine(3); await wait(15_000); // the site reads state two confirmations behind the head

    // 2. purchases in the Hang panel: referral, repeat buyer; an empty wish cannot be sent
    await buy(alice, 10, "Peace for all"); await txDone();
    await buy(bob, 20, "Warm homes", alice.address); await txDone();
    await buy(alice, 40, "Second wish from the same wallet"); await txDone();
    await as(bob.address); await tab("Hang"); await page.locator("textarea").fill("");
    if (!(await page.locator("[data-testid=slot-input]").isVisible())) await page.getByText("Advanced: slot number and referrer").click();
    await page.fill("[data-testid=slot-input]", "60");
    expect(await page.locator("[data-testid=buy]").isDisabled()).toBe(true);
    record("empty wish: Buy disabled");
    // pending receipt: automine off, the page shows the pending transaction until a block is mined
    await test.setAutomine(false);
    await buy(carol, 30, "Clean rivers");
    await page.waitForFunction(() => /pending|waiting|sent/i.test(document.querySelector(".card.tx")?.textContent ?? ""), null, { timeout: 60_000 });
    const pendingText = (await page.locator(".card.tx").innerText()).replace(/\s+/g, " ");
    await mine(1); await test.setAutomine(true);
    await txDone();
    record("pending receipt shown, then confirmed", pendingText.slice(0, 160));
    await mine(3);
    let t = await readTree(client, rt);
    expect(t.wishCount).toBe(4n);
    expect(t.balance).toBe(t.giftPool + t.totalClaimable);
    const bobTx = (await client.getBlock({ blockNumber: (await client.getBlockNumber({ cacheTime: 0 })) })).number;
    const aliceAcct = await readAccount(client, rt, alice.address, t.blockNumber);
    expect(aliceAcct.claimable > 0n).toBe(true); // 25% of bob's purchase as eligible direct referrer
    log.accounting = { wishCount: t.wishCount, giftPool: t.giftPool, totalClaimable: t.totalClaimable, balance: t.balance, aliceReferral: aliceAcct.claimable, atBlock: bobTx };
    record("accounting: balance = gift pool + claimable; referrer credited", log.accounting);

    // 3. cutoff and finality on the fork, then the snapshot export button
    await test.setNextBlockTimestamp({ timestamp: t.deadline + 10n });
    await mine(80);
    await page.reload(); await page.waitForSelector("[data-testid=open-panel], [data-testid=panel]:visible", { timeout: 60_000 });
    if (await page.locator("[data-testid=open-panel]").isVisible()) await page.click("[data-testid=open-panel]");
    await as(OWNER);
    await tab("Operator"); await section("Finalized paid-wish snapshot");
    const dl = page.waitForEvent("download", { timeout: 120_000 });
    await page.click("[data-testid=snapshot-export]");
    const snapText = (await (await dl).path())!;
    const snap = JSON.parse(readFileSync(snapText, "utf8")) as SnapshotExport;
    expect(snap.entries.map((e) => e.id)).toEqual([1, 2, 3, 4]);
    expect(await page.locator("[data-testid=snapshot-status]").innerText()).toMatch(/Exported 4 paid wishes/);
    log.snapshot = { cutoffBlocks: snap.cutoffBlocks, finalized: snap.finalized, onchain: snap.onchain, digest: snap.digest };
    record("finalized snapshot exported by the button", { entries: 4, digest: snap.digest });
    const reimport = await importFiles({ "snapshot.json": readFileSync(snapText, "utf8") });
    expect(reimport).toMatch(/snapshot\.json snapshot-export/);
    record("own export re-imported and verified against the fork");

    // 4. startAttempt, gated on the verified snapshot and rechecked at review
    const start = await ownerSend("start");
    record("startAttempt via review and wallet", start.tx.slice(0, 160));
    await mine(2);
    t = await readTree(client, rt);
    const snapshotHash = await client.readContract({ address: ADDRESS, abi, functionName: "snapshotHash" }) as Hex;
    const ctx = attemptContext(1, ADDRESS, t.activeAttempt, snapshotHash, t.rulesHash);

    // 5. the fixed Goal body and an unpaid record (refused), then the paid admitted record, then bind
    const ph = projectionHash(snap, ctx);
    const body = { requestKey: REQUEST_KEY, action: "goal.start", input: buildGoal(`https://judging.test.invalid/v1/projections/${ph.slice(2)}.json`, ph) };
    const bindTx = { status: "proposal, not sent", chainId: 1, from: OWNER, to: ADDRESS, value: "0x0", functionName: "bindGoal", data: encodeFunctionData({ abi, functionName: "bindGoal", args: [`0x${GOAL_ID.replaceAll("-", "")}`] }) };
    const rec = { id: "99999999-2222-4333-8444-555555555555", step: "goal", status: "admitted", attempt: String(t.activeAttempt), requestKey: REQUEST_KEY, jobId: GOAL_ID, payer: OWNER, ownerTransaction: bindTx };
    await importFiles({ "goal-body.json": body, "unpaid.json": { ...rec, payment: { status: "failed", paid: false, transactionHash: null } }, "bad-attempt.json": { ...rec, attempt: "pending" } });
    expect(await page.locator("[data-testid=goal-admission]").innerText()).toMatch(/Not bindable/);
    expect(await page.locator("[data-testid=review-bind]").isDisabled()).toBe(true);
    record("unpaid admitted record and malformed attempt refused; bind blocked");
    await importFiles({ "paid.json": { ...rec, payment: { status: "confirmed", paid: true, transactionHash: `0x${"cd".repeat(32)}` } } });
    expect(await page.locator("[data-testid=goal-admission]").innerText()).toMatch(/admitted for this request/);
    const bind = await ownerSend("bind");
    record("bindGoal via review and wallet", bind.tx.slice(0, 160));
    await mine(3);

    // 6. judging evidence: 50 accepted submissions; judge-07 first returns fenced JSON in prose, then a corrected retry
    const fields = { chain: 1n, contract: ADDRESS, round: 1n, attempt: BigInt(ctx.attempt), snapshot: ctx.snapshot, rules: ctx.rules, wishes: 4n };
    const per: Record<number, [number, number, number]> = { 1: [10, 0, 0], 2: [40, 0, 0], 3: [5, 0, 0], 4: [30, 0, 0] };
    const reports = new Map<string, string>();
    const mk = async (malformed: boolean) => {
      const subs: unknown[] = [], resFiles: unknown[] = [];
      for (let i = 1; i <= 50; i++) {
        const key = `judge-${String(i).padStart(2, "0")}`, node = `item_${String(i).padStart(4, "0")}`;
        let text = encodeReport(fields, key, [1, 2, 3, 4].map((id) => per[id])) as string;
        if (malformed && i === 7) text = "Here is my report:\n```json\n" + text + "\n```\nThanks.";
        const hash = await sha256Text(text), bytes = Buffer.byteLength(text);
        reports.set(hash, text);
        const sh = (i.toString(16).padStart(2, "0") + (malformed ? "a" : "b")).repeat(22).slice(0, 64);
        if (i === 7 && !malformed) subs.push({ hash: "77".repeat(32), nodeKey: node, attempt: 1, outcome: "failed", accepted: false, seat: { agentId: String(500 + i) }, artifacts: [] });
        subs.push({ hash: sh, nodeKey: node, attempt: i === 7 && !malformed ? 2 : 1, outcome: "completed", accepted: true, seat: { tokenId: String(i), agentId: String(500 + i) }, artifacts: [{ name: "result", path: `artifacts/goal/items/${key}/result.md`, hash, bytes }] });
        resFiles.push({ name: "result", path: `artifacts/goal/items/${key}/result.md`, hash, bytes, submissionHash: sh, url: `https://api.imd.fun/artifacts/${hash}` });
      }
      return { result: { jobId: GOAL_ID, state: "complete", complete: true, files: resFiles }, submissions: { jobId: GOAL_ID, count: subs.length, submissions: subs } };
    };
    await page.route("https://api.imd.fun/artifacts/*", (r) => { const h = r.request().url().split("/").pop()!; const t2 = reports.get(h); return r.fulfill(t2 ? { status: 200, contentType: "text/markdown", body: t2 } : { status: 404, body: "" }); });
    const bad = await mk(true);
    await importFiles({ "result.json": bad.result, "submissions.json": bad.submissions });
    await section("Judging evidence");
    await page.getByRole("button", { name: "Check imported Goal" }).click();
    await page.waitForSelector("[data-testid=panel-check]", { timeout: 60_000 });
    await page.waitForFunction(() => /Imported Goal/.test(document.querySelector("[data-testid=panel-check]")?.textContent ?? ""), null, { timeout: 60_000 });
    const blocked = (await page.locator("[data-testid=panel-check]").innerText()).replace(/\s+/g, " ");
    expect(blocked).toMatch(/49 of 50 valid/); expect(blocked).toMatch(/judge-07 malformed/);
    record("malformed report blocks with retry status", blocked.slice(0, 200));
    const good = await mk(false);
    await importFiles({ "result2.json": good.result, "submissions2.json": good.submissions });
    await page.getByRole("button", { name: "Check imported Goal" }).click();
    await page.waitForFunction(() => /50 of 50 valid/.test(document.querySelector("[data-testid=panel-check]")?.textContent ?? ""), null, { timeout: 60_000 });
    const okPanel = (await page.locator("[data-testid=panel-check]").innerText()).replace(/\s+/g, " ");
    expect(okPanel).toMatch(/Winners \[2, 4, 1, 3\]/);
    record("corrected accepted resubmission: 50 valid, sum ranking, N=4 < 10 all win", okPanel.slice(0, 160));

    // 7. signed results: wrong signature, wrong request binding, then the bound one; settle; duplicate refused
    await importFiles({ "oracle.json": { id: "88888888-2222-4333-8444-555555555555", step: "oracle", status: "admitted", attempt: ctx.attempt, oracleRequestId: ORACLE_REQ, jobId: PANEL_JOB } });
    const fromBlock = BigInt(snap.cutoffBlocks.lastBefore.number) - (BigInt(snap.cutoffBlocks.lastBefore.number) - BigInt(rt.manifest.deployBlock));
    const toBlock = BigInt(snap.cutoffBlocks.lastBefore.number);
    const doc = await client.readContract({ address: ADDRESS, abi, functionName: "questionDocument", args: [fromBlock, toBlock] }) as string;
    const blk = await client.getBlock();
    const att = { requestId: uuidWord(ORACLE_REQ), chainId: 1n, questionHash: keccak256(toHex(doc)), answerType: 5,
      answer: encodeAbiParameters([{ type: "bytes32[]" }], [[2n, 4n, 1n, 3n].map((i) => toHex(i, { size: 32 }))]), figure: 0n, fromBlock, toBlock,
      blockHash: snap.cutoffBlocks.lastBefore.hash, panelJobId: uuidWord(PANEL_JOB), panelSize: 50, quorum: 50, agreed: 50, issuedAt: blk.timestamp, expiresAt: blk.timestamp + 3600n };
    const sign = async (a: typeof att, who = SIGNER) => who.sign({ hash: await client.readContract({ address: ADDRESS, abi, functionName: "attestationDigest", args: [a] }) as Hex });
    const settlementFile = async (a: typeof att, sig: Hex) => ({ outcome: "verdict", separation: { judges: 50, panel: 50, shared: 0 }, winners: [2, 4, 1, 3].map((id) => ({ id, numerator: 1, denominator: 4 })), packageSha256: null, transaction: { to: ADDRESS, data: encodeFunctionData({ abi, functionName: "settle", args: [a, sig] }) } });
    const verify = async () => { await section("Signed result and settlement"); await page.click("[data-testid=verify-settlement]"); await wait(4000); return (await page.locator("section.ops").innerText()).replace(/\s+/g, " "); };
    await importFiles({ "wrong-sig.json": await settlementFile(att, await sign(att, alice)) });
    expect(await verify()).toMatch(/Settlement unavailable/);
    record("wrong signature refused");
    const other = { ...att, requestId: uuidWord("0123abcd-0000-4000-8000-0000000000cc") };
    await importFiles({ "wrong-binding.json": await settlementFile(other, await sign(other)) });
    expect(await verify()).toMatch(/Settlement unavailable/);
    record("wrong request binding refused");
    await importFiles({ "settlement.json": await settlementFile(att, await sign(att)) });
    expect(await verify()).toMatch(/Supported: review step 6/);
    const settle = await ownerSend("settle");
    record("settle via review and wallet (SIMULATED signer)", settle.tx.slice(0, 160));
    await mine(3);
    const after = await readTree(client, rt);
    expect(after.settled).toBe(true); expect(after.winners).toEqual([2, 4, 1, 3]);
    expect(await verify()).toMatch(/Settlement unavailable/);
    record("duplicate settlement refused after settling", { winners: after.winners, settledAmount: after.settledAmount });

    // 8. claims: alice has two wins and a referral credit, one claim pays all; a second claim is impossible
    const share = after.settledAmount! / 4n;
    const before = await readAccount(client, rt, alice.address, after.blockNumber);
    expect(before.claimable).toBe(aliceAcct.claimable + share * 2n);
    await as(alice.address);
    await tab("Account");
    await page.waitForSelector("[data-testid=claim]:enabled", { timeout: 60_000 });
    await page.click("[data-testid=claim]");
    const claimTx = await txDone();
    await mine(3);
    const end = await readTree(client, rt);
    expect((await readAccount(client, rt, alice.address, end.blockNumber)).claimable).toBe(0n);
    await page.waitForFunction(() => (document.querySelector("[data-testid=claim]") as HTMLButtonElement | null)?.disabled === true, null, { timeout: 60_000 });
    await expect(createWalletClient({ account: alice, chain, transport: http(RPC) }).writeContract({ address: ADDRESS, abi, functionName: "claim", args: [], chain, account: alice })).rejects.toBeTruthy();
    expect(end.balance).toBe(end.giftPool + end.totalClaimable);
    log.settlement = { winners: after.winners, settledAmount: after.settledAmount, aliceClaimed: before.claimable, claimTx: claimTx.replace(/\s+/g, " ").slice(0, 200), endBalance: end.balance, endTotalClaimable: end.totalClaimable };
    record("multiple wins + referral claimed once; Claim disabled; second claim reverts");
    expect(log.pageErrors).toEqual([]);
  }, 900_000);
});
