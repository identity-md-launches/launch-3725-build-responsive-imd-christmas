// Settlement is offered only for a signed oracle result that the deployed verifier would accept: the
// digest comes from the contract itself (attestationDigest), the signature must recover to the frozen
// oracleSigner, and every binding the contract checks is re-checked here against current chain state.
import { decodeAbiParameters, decodeFunctionData, keccak256, recoverAddress, toBytes, type Address, type Hex, type PublicClient } from "viem";
import type { Runtime } from "../config";
import { ZERO } from "../lib";

export interface Check { id: string; label: string; ok: boolean; detail: string }
export interface Attestation {
  requestId: Hex; chainId: bigint; questionHash: Hex; answerType: number; answer: Hex; figure: bigint; fromBlock: bigint; toBlock: bigint;
  blockHash: Hex; panelJobId: Hex; panelSize: number; quorum: number; agreed: number; issuedAt: bigint; expiresAt: bigint;
}
/**
 * The offchain associations service/src/attestation.mjs checks: the admitted oracle request (requestId and
 * panel job as uuidWord), the window {fromBlock: deploy block, toBlock: last pre-cutoff block} and the hash
 * of that block, from the verified finalized snapshot.
 */
export interface OracleBinding { requestId: Hex; panelJobId: Hex; fromBlock: bigint; toBlock: bigint; blockHash: Hex }
export interface SettlementReview { checks: Check[]; supported: boolean; attestation: Attestation | null; signature: Hex | null; winners: number[]; block: bigint | null }

export async function verifySettlement(
  client: PublicClient, rt: Runtime, tx: { to: string; data: Hex }, opts: { expectedWinners?: number[] | null; binding?: OracleBinding | null; caller?: Address; now?: bigint } = {},
): Promise<SettlementReview> {
  const checks: Check[] = [];
  const add = (id: string, label: string, ok: boolean, detail = "") => checks.push({ id, label, ok, detail });
  const fail = (): SettlementReview => ({ checks, supported: false, attestation: null, signature: null, winners: [], block: null });
  if (tx.to.toLowerCase() !== rt.address.toLowerCase()) { add("target", "Transaction targets the deployed contract", false, `to ${tx.to}`); return fail(); }
  let a: Attestation, signature: Hex;
  try {
    const d = decodeFunctionData({ abi: rt.abi, data: tx.data });
    if (d.functionName !== "settle") throw new Error(`calldata is ${d.functionName}`);
    [a, signature] = d.args as unknown as [Attestation, Hex];
  } catch (e) { add("decode", "Calldata decodes as settle(attestation, signature) with the verified ABI", false, (e as Error).message.split("\n")[0]); return fail(); }
  add("decode", "Calldata decodes as settle(attestation, signature) with the verified ABI", true);
  let block: bigint;
  try {
    block = await client.getBlockNumber({ cacheTime: 0 });
    const head = await client.getBlock({ blockNumber: block });
    const now = opts.now ?? head.timestamp;
    const read = <T,>(fn: string, args: readonly unknown[] = []) => client.readContract({ address: rt.address, abi: rt.abi, functionName: fn, args, blockNumber: block } as never) as Promise<T>;
    const [signer, settled, active, wishCount, minPanel, minQuorum, minAgreed, used] = await Promise.all([
      read<Address>("oracleSigner"), read<boolean>("settled"), read<bigint>("activeAttempt"), read<bigint>("wishCount"),
      read<number>("minPanelSize"), read<number>("minQuorum"), read<number>("minAgreed"), read<boolean>("usedRequestIds", [a.requestId]),
    ]);
    add("signer-set", "Oracle signer is frozen in the contract", signer !== ZERO, signer === ZERO ? "oracleSigner() is unset: settlement is unavailable" : signer);
    let recovered: Address | null = null;
    try { recovered = await recoverAddress({ hash: await read<Hex>("attestationDigest", [a]), signature }); } catch { /* reported below */ }
    add("signature", "Signature recovers to the frozen signer over the contract's own digest", !!recovered && signer !== ZERO && recovered.toLowerCase() === signer.toLowerCase(), recovered ? `recovered ${recovered}` : "signature does not recover");
    add("type", "Answer type is bytes32[] (5)", Number(a.answerType) === 5, `answerType ${a.answerType}`);
    add("domain", "Chain domain is Ethereum mainnet (1) and the digest is bound to this contract", a.chainId === BigInt(rt.chain.id) && rt.chain.id === 1, `chainId ${a.chainId}`);
    let attempt: readonly [Address, bigint, bigint, Hex, number] | null = null;
    if (active > 0n) attempt = await read("attempts", [active]);
    add("attempt", "An attempt is active with a bound Goal", !!attempt && Number(attempt[4]) === 1 && attempt[2] > 0n && !/^0x0+$/.test(attempt[3]), attempt ? `attempt #${active}, Goal ${attempt[3]}` : "no active attempt");
    let docHash: Hex | null = null;
    if (a.fromBlock <= a.toBlock) try { docHash = keccak256(toBytes(await read<string>("questionDocument", [a.fromBlock, a.toBlock]))); } catch { docHash = null; }
    add("binding", "Question hash binds chain, contract, attempt, Goal, rules and snapshot", docHash === a.questionHash, docHash ? `contract document ${docHash}` : "question document unavailable");
    add("panel", "Panel meets the frozen minimums and a majority agreed", a.panelSize >= minPanel && a.quorum >= minQuorum && a.agreed >= minAgreed && a.agreed * 2 > a.panelSize, `${a.agreed}/${a.panelSize} agreed, quorum ${a.quorum}; minimums ${minPanel}/${minQuorum}/${minAgreed}`);
    let winners: number[] = [];
    try { winners = (decodeAbiParameters([{ type: "bytes32[]" }], a.answer)[0] as Hex[]).map((h) => Number(BigInt(h))); } catch { winners = []; }
    const want = Number(wishCount < 10n ? wishCount : 10n);
    const unique = new Set(winners).size === winners.length && winners.every((w) => w >= 1 && w <= Number(wishCount));
    add("winners", `Winners are min(10, N) = ${want} distinct snapshot IDs`, wishCount > 0n && winners.length === want && unique, `[${winners.join(", ")}]`);
    if (opts.expectedWinners) add("recomputed", "Winners equal the ranking recomputed from 50 valid reports", opts.expectedWinners.join(",") === winners.join(","), `expected [${opts.expectedWinners.join(", ")}]`);
    else add("recomputed", "Winners equal the ranking recomputed from 50 valid reports", false, "no complete, validated report set imported");
    add("request", "Request ID is new and the round is not settled", a.requestId !== `0x${"0".repeat(64)}` && !used && !settled, settled ? "already settled" : used ? "request ID already used (duplicate settlement)" : a.requestId);
    const bnd = opts.binding ?? null;
    add("request-binding", "Request ID and panel job are the admitted oracle request's", !!bnd && a.requestId.toLowerCase() === bnd.requestId.toLowerCase() && a.panelJobId.toLowerCase() === bnd.panelJobId.toLowerCase(),
      bnd ? `signed ${a.requestId} / ${a.panelJobId}; expected ${bnd.requestId} / ${bnd.panelJobId}` : "no admitted oracle request record imported");
    add("window-binding", "Window and block hash are the finalized snapshot's cutoff evidence", !!bnd && a.fromBlock === bnd.fromBlock && a.toBlock === bnd.toBlock && a.blockHash.toLowerCase() === bnd.blockHash.toLowerCase(),
      bnd ? `signed ${a.fromBlock}–${a.toBlock} ${a.blockHash}; expected ${bnd.fromBlock}–${bnd.toBlock} ${bnd.blockHash}` : "no verified finalized snapshot");
    add("window", "Evidence window is ordered and already mined", a.fromBlock <= a.toBlock && a.toBlock < block, `blocks ${a.fromBlock}–${a.toBlock}, head ${block}`);
    add("expiry", "Issued after the bind, not in the future, and not expired", !!attempt && a.issuedAt >= attempt[2] && a.issuedAt <= now && now <= a.expiresAt, `issued ${a.issuedAt}, expires ${a.expiresAt}, now ${now}`);
    try {
      await client.simulateContract({ address: rt.address, abi: rt.abi, functionName: "settle", args: [a, signature], account: opts.caller ?? rt.manifest.expectedOwner, blockNumber: block } as never);
      add("simulate", "Simulation against current state succeeds", true, `block ${block}`);
    } catch (e) { add("simulate", "Simulation against current state succeeds", false, ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]); }
    return { checks, supported: checks.every((c) => c.ok), attestation: a, signature, winners, block };
  } catch (e) {
    add("rpc", "Current chain state could be read", false, (e as Error).message.split("\n")[0]);
    return fail();
  }
}
