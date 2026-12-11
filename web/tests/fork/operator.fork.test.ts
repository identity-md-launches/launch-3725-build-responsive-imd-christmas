// The operator controls against a LOCAL anvil fork of Ethereum mainnet running the deployed contract.
// Opt-in: IMD_FORK=1 IMD_MAINNET_RPC=<mainnet rpc> npx vitest run tests/fork/operator.fork.test.ts
// SIMULATED: the owner is impersonated on the fork only; the oracle signer is anvil's public test key #3.
// Nothing here is sent to mainnet. No fixture winner, order or sales opening ever leaves the fork.
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseEther, toHex,
  type Abi, type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import abiJson from "../../public/abi/ImdChristmasTreeV3.json";
import manifest from "../../deployment/mainnet.json";
import { readAccount, readTree, sendTx, type TxPhase } from "../../src/chain";
import { REQUIRED_GATES } from "../../src/release";
import { buildSnapshot, verifySnapshotFile } from "../../src/operator/snapshot";
import { verifySettlement } from "../../src/operator/settlement";
import { ownerSteps, prepareReview } from "../../src/operator/actions";
import type { Runtime } from "../../src/config";

const RUN = process.env.IMD_FORK === "1";
const PORT = 8548, URL_ = `http://127.0.0.1:${PORT}`;
const abi = abiJson as Abi;
const ADDRESS = manifest.contracts[0].address as Address;
const OWNER = manifest.expectedOwner as Address;
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"] as const;
const SIMULATED_SIGNER = privateKeyToAccount("0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"); // anvil #3, fork only
const [alice, bob, carol] = KEYS.map((k) => privateKeyToAccount(k));
const chain = { ...mainnet, rpcUrls: { default: { http: [URL_] } } };
const rt: Runtime = {
  manifest: { ...(manifest as Record<string, unknown>), version: 1, assets: [],
    release: { releasedAt: "SIMULATED", checkedAt: "SIMULATED", block: null, ready: true, salesAuthorized: true, serviceUrl: "https://judging.test.invalid",
      gates: REQUIRED_GATES.map((id) => ({ id, label: id, status: "verified", evidence: "SIMULATED on a local fork", missing: null })) } } as never,
  chain, address: ADDRESS, abi, explorer: "https://etherscan.io", rpcUrls: [URL_],
};
const log: Record<string, unknown> = { simulated: true, contract: ADDRESS };
let anvil: ChildProcess, client: PublicClient;
const test = createTestClient({ chain, mode: "anvil", transport: http(URL_, { timeout: 180_000 }) }); // mining 80 blocks on a fork can exceed the 10 s default
const wallet = (a: typeof alice): WalletClient => createWalletClient({ account: a, chain, transport: http(URL_) });
const ownerWallet = createWalletClient({ account: OWNER, chain, transport: http(URL_) }) as WalletClient;
const send = async (w: WalletClient, label: string, functionName: string, args: readonly unknown[] = [], value?: bigint) => {
  const seen: TxPhase[] = [];
  const receipt = await sendTx(client, w, rt, { label, functionName, args, value }, (p) => seen.push(p));
  return { seen, receipt };
};
const mine = (blocks = 3) => test.mine({ blocks });
const Z = "0x0000000000000000000000000000000000000000" as Address;

describe.skipIf(!RUN)("operator controls on a mainnet fork (SIMULATED)", () => {
  beforeAll(async () => {
    anvil = spawn("anvil", ["--fork-url", process.env.IMD_MAINNET_RPC!, "--port", String(PORT), "--chain-id", "1", "--silent"], { stdio: "ignore" });
    client = createPublicClient({ chain, transport: http(URL_) }) as PublicClient;
    for (let i = 0; i < 120; i++) { try { await client.getBlockNumber({ cacheTime: 0 }); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
    const fb = await client.getBlock();
    log.forkBlock = { number: fb.number!.toString(), hash: fb.hash, note: "fork head (anvil block = upstream block at fork time)" };
    // The contract emitted no events on mainnet before the fork (verified: no wishes, no settlement), so log scans start
    // at the fork head; this keeps eth_getLogs within the upstream provider's range limit. Test configuration only.
    (rt.manifest as { deployBlock: number }).deployBlock = Number(await client.getBlockNumber({ cacheTime: 0 })) + 1;
    for (const a of [alice, bob, carol]) await test.setBalance({ address: a.address, value: parseEther("10") });
    await test.setBalance({ address: OWNER, value: parseEther("1") });
    await test.impersonateAccount({ address: OWNER });
  }, 90_000);
  afterAll(() => {
    anvil?.kill();
    try { mkdirSync("../test/scratch", { recursive: true }); writeFileSync("../test/scratch/operator-fork-log.json", JSON.stringify(log, (_, v) => typeof v === "bigint" ? v.toString() : v, 2)); } catch { /* scratch only */ }
  });

  it("N=0 after the cutoff: no snapshot, startAttempt blocked and reverts (separate fresh fork)", async () => {
    const P2 = 8549, U2 = `http://127.0.0.1:${P2}`;
    const a2 = spawn("anvil", ["--fork-url", process.env.IMD_MAINNET_RPC!, "--port", String(P2), "--chain-id", "1", "--silent"], { stdio: "ignore" });
    try {
      const chain2 = { ...mainnet, rpcUrls: { default: { http: [U2] } } };
      const c2 = createPublicClient({ chain: chain2, transport: http(U2) }) as PublicClient;
      for (let i = 0; i < 120; i++) { try { await c2.getBlockNumber({ cacheTime: 0 }); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
      const t2 = createTestClient({ chain: chain2, mode: "anvil", transport: http(U2, { timeout: 180_000 }) });
      const rt2 = { ...rt, chain: chain2, rpcUrls: [U2] } as Runtime;
      const t0 = await readTree(c2, rt2);
      await t2.setNextBlockTimestamp({ timestamp: t0.deadline + 5n });
      await t2.mine({ blocks: 80 });
      expect(await buildSnapshot(c2, rt2)).toMatchObject({ ok: false, stop: "no-entries" });
      const t = await readTree(c2, rt2);
      const start = ownerSteps(rt2, t, { caller: OWNER, now: t.blockTime, bindWindow: 3600n })[2];
      expect(start.state).toBe("blocked");
      expect(start.pre.find((x) => !x.ok)?.text).toMatch(/N = 0|Terms not set/);
      await expect(prepareReview(c2, rt2, OWNER, "1:owner", { ...start, argValues: [] })).rejects.toThrow(/Simulation reverted|owner-only/);
    } finally { a2.kill(); }
  }, 120_000);

  it("purchases: one entry each, repeat buyers, 25/60/10/5 with referrer and 85% without", async () => {
    await ownerWallet.writeContract({ address: ADDRESS, abi, functionName: "setJudgingTerms", args: [SIMULATED_SIGNER.address, 50, 50, 50, "SIMULATED fork question", []], chain, account: OWNER });
    await mine();
    expect((await readTree(client, rt)).oracleSigner).toBe(SIMULATED_SIGNER.address);
    // openSales through the site's review path: gates pass only in this SIMULATED release record
    const t0 = await readTree(client, rt);
    const open = ownerSteps(rt, t0, { release: rt.manifest.release, caller: OWNER, now: t0.blockTime, bindWindow: 3600n })[1];
    expect(open.pre.filter((x) => !x.ok).map((x) => x.text)).toEqual([]);
    expect(open.state).toBe("ready");
    await expect(prepareReview(client, rt, alice.address, "1:alice", open)).rejects.toThrow(/owner-only|Unauthorized|reverted/);
    const rv = await prepareReview(client, rt, OWNER, "1:owner", open);
    expect(rv.gas > 0n && rv.maxFeePerGas > 0n).toBe(true);
    await send(ownerWallet, "Open sales (SIMULATED)", "openSales");
    await mine();
    const buys: [typeof alice, number, number, string, Address, string][] = [
      [alice, 10, 1, "Peace for all", Z, "0.001"], [bob, 20, 7, "Warm homes", alice.address, "0.02"], [carol, 30, 3, "Clean rivers", Z, "0.003"],
      [alice, 40, 4, "Second wish", Z, "0.005"], [alice, 50, 2, "Third wish", Z, "0.002"],
    ];
    for (const [w, slot, kind, text, ref, eth] of buys) await send(wallet(w), "Buy", "buy", [slot, kind, 0xc8102e, text, ref], parseEther(eth));
    await expect(send(wallet(bob), "Empty", "buy", [60, 1, 1, "", Z], parseEther("0.001"))).rejects.toBeTruthy();
    await mine();
    const t = await readTree(client, rt);
    expect(t.wishCount).toBe(5n);
    const gifts = parseEther("0.00085") + parseEther("0.012") + parseEther("0.00255") + parseEther("0.00425") + parseEther("0.0017");
    expect(t.giftPool).toBe(gifts);
    expect((await readAccount(client, rt, alice.address, t.blockNumber)).claimable).toBe(parseEther("0.005"));
    expect(t.balance).toBe(t.giftPool + t.totalClaimable);
    log.accounting = { wishCount: t.wishCount, giftPool: t.giftPool, totalClaimable: t.totalClaimable, balance: t.balance, aliceReferral: parseEther("0.005") };
  }, 180_000);

  it("snapshot export, start, bind, signed-result verification (wrong signature, wrong binding), settlement once, claims", async () => {
    const t0 = await readTree(client, rt);
    await test.setNextBlockTimestamp({ timestamp: t0.deadline + 10n });
    await mine(80);
    const snap = await buildSnapshot(client, rt);
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.snapshot.entries.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
    expect(await verifySnapshotFile(JSON.parse(snap.bytes), { client, rt })).toEqual([]);
    log.snapshot = { cutoffBlocks: snap.snapshot.cutoffBlocks, onchain: snap.snapshot.onchain, digest: snap.snapshot.digest, entries: snap.snapshot.entries.length };

    let t = await readTree(client, rt);
    const start = ownerSteps(rt, t, { release: rt.manifest.release, caller: OWNER, now: t.blockTime, bindWindow: 3600n, cutoffSnapshot: { ok: true, text: "verified above" } })[2];
    expect(start.state).toBe("ready");
    await send(ownerWallet, "Start attempt", "startAttempt");
    await mine();
    // SIMULATED: a reviewed body and admitted, fee-paid record are assumed here; the browser review itself is in tests/revision.test.ts.
    const goal = { reviewed: true, reviewErrors: [], jobId: "0123abcd-0000-4000-8000-00000000000f", bytes16: "0x0123abcd00004000800000000000000f" as Hex, admitted: true, admissionErrors: [] };
    t = await readTree(client, rt);
    const bind = ownerSteps(rt, t, { release: rt.manifest.release, caller: OWNER, now: t.blockTime, bindWindow: 3600n, goal, feeApproved: true })[4];
    expect(bind.state).toBe("ready");
    expect(bind.args[0].value).toBe(goal.bytes16);
    await send(ownerWallet, "Bind Goal", "bindGoal", bind.argValues);
    await mine(5);

    const head = await client.getBlockNumber({ cacheTime: 0 });
    const fromBlock = head - 2n, toBlock = head - 1n;
    const doc = await client.readContract({ address: ADDRESS, abi, functionName: "questionDocument", args: [fromBlock, toBlock] }) as string;
    const winners = [4n, 2n, 1n, 5n, 3n]; // N = 5 < 10: every entry wins
    const blk = await client.getBlock();
    const att = { requestId: keccak256(toHex("SIMULATED-request")), chainId: 1n, questionHash: keccak256(toHex(doc)), answerType: 5,
      answer: encodeAbiParameters([{ type: "bytes32[]" }], [winners.map((i) => toHex(i, { size: 32 }))]), figure: 0n, fromBlock, toBlock,
      blockHash: (await client.getBlock({ blockNumber: toBlock })).hash!, panelJobId: keccak256(toHex("SIMULATED-panel")), panelSize: 50, quorum: 50, agreed: 50,
      issuedAt: blk.timestamp, expiresAt: blk.timestamp + 3600n };
    const digest = await client.readContract({ address: ADDRESS, abi, functionName: "attestationDigest", args: [att] }) as Hex;
    const good = await SIMULATED_SIGNER.sign({ hash: digest });
    const data = (a: typeof att, s: Hex) => encodeFunctionData({ abi, functionName: "settle", args: [a, s] });
    const expected = winners.map(Number);

    const wrongSig = await verifySettlement(client, rt, { to: ADDRESS, data: data(att, await alice.sign({ hash: digest })) }, { expectedWinners: expected });
    expect(wrongSig.supported).toBe(false);
    expect(wrongSig.checks.find((c) => c.id === "signature")!.ok).toBe(false);
    const badDoc = { ...att, questionHash: keccak256(toHex("other question")) };
    const wrongBind = await verifySettlement(client, rt, { to: ADDRESS, data: data(badDoc, await SIMULATED_SIGNER.sign({ hash: await client.readContract({ address: ADDRESS, abi, functionName: "attestationDigest", args: [badDoc] }) as Hex })) }, { expectedWinners: expected });
    expect(wrongBind.checks.find((c) => c.id === "binding")!.ok).toBe(false);
    expect(wrongBind.supported).toBe(false);
    const wrongWinners = await verifySettlement(client, rt, { to: ADDRESS, data: data(att, good) }, { expectedWinners: [1, 2, 3, 4, 5] });
    expect(wrongWinners.checks.find((c) => c.id === "recomputed")!.ok).toBe(false);
    const binding = { requestId: att.requestId, panelJobId: att.panelJobId, fromBlock, toBlock, blockHash: att.blockHash }; // SIMULATED oracle request record
    const otherRequest = await verifySettlement(client, rt, { to: ADDRESS, data: data(att, good) }, { expectedWinners: expected, caller: carol.address, binding: { ...binding, requestId: keccak256(toHex("another request")) } });
    expect(otherRequest.supported).toBe(false);
    expect(otherRequest.checks.find((c) => c.id === "request-binding")!.ok).toBe(false);
    const ok = await verifySettlement(client, rt, { to: ADDRESS, data: data(att, good) }, { expectedWinners: expected, caller: carol.address, binding });
    expect(ok.checks.filter((c) => !c.ok)).toEqual([]);
    expect(ok.supported).toBe(true);

    t = await readTree(client, rt);
    const settleStep = ownerSteps(rt, t, { release: rt.manifest.release, caller: carol.address, now: t.blockTime, bindWindow: 3600n, settlementSupported: true, settlementArgs: [ok.attestation, ok.signature] })[5];
    expect(settleStep.state).toBe("ready");
    const s = await send(wallet(carol), "Settle (SIMULATED signer)", "settle", settleStep.argValues);
    expect(s.seen.at(-1)?.phase).toBe("done");
    await mine();
    const dup = await verifySettlement(client, rt, { to: ADDRESS, data: data(att, good) }, { expectedWinners: expected });
    expect(dup.checks.find((c) => c.id === "request")!.ok).toBe(false);
    expect(dup.supported).toBe(false);
    await expect(send(wallet(carol), "Settle again", "settle", [att, good])).rejects.toBeTruthy();

    const after = await readTree(client, rt);
    expect(after.settled).toBe(true);
    expect(after.winners).toEqual([1, 2, 3, 4, 5]);
    const share = after.settledAmount! / 5n;
    const aliceAcct = await readAccount(client, rt, alice.address, after.blockNumber);
    expect(aliceAcct.claimable).toBe(parseEther("0.005") + share * 3n); // three wins + referral, one claim
    // pending receipt: automine off, the claim waits as pending until a block is mined
    await test.setAutomine(false);
    const seen: TxPhase[] = [];
    const p = sendTx(client, wallet(alice), rt, { label: "Claim", functionName: "claim" }, (x) => seen.push(x));
    for (let i = 0; i < 60 && !seen.some((x) => x.phase === "pending"); i++) await new Promise((r) => setTimeout(r, 250));
    expect(seen.at(-1)?.phase).toBe("pending");
    await mine(1);
    await test.setAutomine(true);
    const rc = await p;
    expect(rc?.status).toBe("success");
    expect(seen.at(-1)?.phase).toBe("done");
    await expect(send(wallet(alice), "Claim again", "claim")).rejects.toBeTruthy();
    await mine(3);
    const end = await readTree(client, rt);
    expect(end.balance).toBe(end.giftPool + end.totalClaimable);
    log.settlement = { winners: after.winners, settledAmount: after.settledAmount, aliceClaimed: aliceAcct.claimable, claimTx: rc?.transactionHash, endBalance: end.balance, endTotalClaimable: end.totalClaimable };
  }, 240_000);

  it("RPC failure: reads report unavailable, never zero", async () => {
    const dead = createPublicClient({ chain, transport: http("http://127.0.0.1:1", { retryCount: 0 }) }) as PublicClient;
    expect(await buildSnapshot(dead, rt)).toMatchObject({ ok: false, stop: "rpc" });
    const v = await verifySettlement(dead, rt, { to: ADDRESS, data: "0x" });
    expect(v.supported).toBe(false);
    await expect(readTree(dead, rt)).rejects.toBeTruthy();
  }, 60_000);
});
