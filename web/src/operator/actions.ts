// The owner's remaining actions, in order, with ABI signatures, decoded arguments and preconditions read
// from chain state. Eligibility is derived by simulating from the caller with the verified ABI: a call the
// deployed code refuses with Unauthorized is shown as owner-only, never promised as permissionless.
import { type Abi, type AbiFunction, type AbiParameter, type Address, type PublicClient } from "viem";
import type { Runtime } from "../config";
import type { TreeState } from "../chain";
import { formatEth, ZERO, ZERO32 } from "../lib";
import { openGates, purchasesAllowed, releaseProblems, type ReleaseRecord } from "../release";

const fmtType = (p: AbiParameter): string => (p.type.startsWith("tuple") ? `(${((p as { components?: AbiParameter[] }).components ?? []).map(fmtType).join(",")})${p.type.slice(5)}` : p.type);
export function signatureOf(abi: Abi, name: string): string {
  const f = abi.find((x) => x.type === "function" && x.name === name) as AbiFunction | undefined;
  return f ? `${name}(${f.inputs.map(fmtType).join(",")})` : `${name}: not in the verified ABI`;
}
export function argNames(abi: Abi, name: string): AbiParameter[] {
  return ((abi.find((x) => x.type === "function" && x.name === name) as AbiFunction | undefined)?.inputs ?? []) as AbiParameter[];
}
const show = (v: unknown): string => typeof v === "bigint" ? v.toString() : Array.isArray(v) ? `[${v.map(show).join(", ")}]` : v && typeof v === "object" ? `{${Object.entries(v).map(([k, x]) => `${k}: ${show(x)}`).join(", ")}}` : String(v);

export interface Pre { ok: boolean; text: string }
export interface Step {
  n: number; key: string; title: string; kind: "contract" | "offchain"; functionName?: string; signature: string | null;
  args: { name: string; type: string; value: string }[]; argValues?: readonly unknown[]; pre: Pre[]; state: "done" | "ready" | "blocked"; note: string;
}
export interface StepContext {
  release?: ReleaseRecord; caller?: Address; now: bigint; bindWindow: bigint;
  termsArgs?: readonly unknown[] | null; goal?: { jobId: string; bytes16: `0x${string}`; items: number } | null; feeApproved?: boolean;
  settlementSupported?: boolean; settlementArgs?: readonly unknown[] | null; claimable?: bigint | null;
}

export function ownerSteps(rt: Runtime, t: TreeState, c: StepContext): Step[] {
  const isOwner = !!c.caller && c.caller.toLowerCase() === t.owner.toLowerCase();
  const owner: Pre = { ok: isOwner, text: c.caller ? (isOwner ? "Connected wallet is the owner" : `Owner-only: connected ${c.caller} is not ${t.owner}`) : `Owner-only: connect ${t.owner}` };
  // setJudgingTerms stores the signer and panel numbers; rulesHash is fixed later, by openSales.
  const termsSet = t.oracleSigner !== ZERO || t.rulesHash !== ZERO32;
  const afterCutoff = t.blockTime >= t.deadline;
  const active = t.attempts.find((a) => a.id === Number(t.activeAttempt));
  const bound = !!active && !/^0x0+$/.test(active.goalId);
  const gates = openGates(c.release).length;
  const mk = (n: number, key: string, title: string, functionName: string | undefined, argValues: readonly unknown[] | undefined, pre: Pre[], done: boolean, note: string, kind: Step["kind"] = "contract"): Step => ({
    n, key, title, kind, functionName, signature: functionName ? signatureOf(rt.abi, functionName) : null,
    args: functionName && argValues ? argNames(rt.abi, functionName).map((p, i) => ({ name: p.name ?? `arg${i}`, type: fmtType(p), value: show(argValues[i]) })) : [],
    argValues, pre, state: done ? "done" : pre.every((p) => p.ok) ? "ready" : "blocked", note,
  });
  return [
    mk(1, "freeze", "Freeze judging terms", "setJudgingTerms", c.termsArgs ?? undefined, [
      owner, { ok: !t.salesOpened, text: t.salesOpened ? "Sales already opened: terms are frozen" : "Sales not opened yet" },
      { ok: !!c.termsArgs, text: c.termsArgs ? "Validated owner proposal imported (owner.mjs setupProposals)" : "Import the operator's unsigned setJudgingTerms proposal" },
      { ok: releaseProblems(c.release).length === 0, text: gates ? `${gates} release gates open (signer commitment, panel and hosting among them)` : "All release gates verified" },
    ], t.salesOpened, "Repeatable until openSales; the signer and panel numbers become permanent at openSales."),
    mk(2, "open", "Open sales after acceptance", "openSales", [], [
      owner, { ok: termsSet, text: termsSet ? `Terms set (signer ${t.oracleSigner})` : "Terms not set: no oracle signer" },
      { ok: !t.salesOpened, text: t.salesOpened ? "Already open" : "Not yet opened" },
      { ok: !afterCutoff, text: afterCutoff ? "Cutoff passed" : "Before the 2027-01-01 00:00 UTC cutoff" },
      { ok: purchasesAllowed(c.release), text: purchasesAllowed(c.release) ? "Release accepted and owner authorised sales" : "Release gates open or owner has not authorised sales" },
    ], t.salesOpened, "IRREVERSIBLE: opens real-ETH sales and freezes the terms."),
    mk(3, "start", "Start the judging attempt", "startAttempt", [], [
      owner, { ok: afterCutoff, text: afterCutoff ? "Cutoff passed at a confirmed block" : "Waiting for 2027-01-01 00:00 UTC" },
      { ok: t.wishCount > 0n, text: t.wishCount > 0n ? `N = ${t.wishCount} paid wishes` : "N = 0: nothing to judge; stop here" },
      { ok: t.activeAttempt === 0n && !t.settled, text: t.settled ? "Already settled" : t.activeAttempt ? `Attempt #${t.activeAttempt} already active` : "No active attempt" },
      { ok: termsSet, text: termsSet ? "Terms frozen" : "Terms not set" },
    ], !!active || t.settled, "Fixes the snapshot hash. The Goal must be bound within the bind window."),
    mk(4, "fee", "Approve the Goal launch fee", undefined, undefined, [
      { ok: !!active && !bound, text: active ? (bound ? "Goal already bound" : `Attempt #${active.id} active`) : "No active attempt" },
      { ok: !!c.goal && c.goal.items === 50, text: c.goal ? `Fixed Goal with ${c.goal.items} items reviewed` : "Review the ready fixed 50-item Goal body first" },
      { ok: !!c.feeApproved, text: c.feeApproved ? "Fee shown and approved in the payer's wallet" : "Fee approval runs through the operator service (x402); not yet approved" },
    ], bound || t.settled, "Paid to IMD by the payer's wallet signature through the operator adapter. No contract call.", "offchain"),
    mk(5, "bind", "Bind the admitted Goal", "bindGoal", c.goal ? [c.goal.bytes16] : undefined, [
      owner, { ok: !!active && !bound, text: active ? (bound ? "Already bound" : `Attempt #${active.id} awaiting a Goal`) : "No active attempt" },
      { ok: !!active && t.blockTime < active.startedAt + c.bindWindow, text: active ? `Bind window ends ${new Date(Number(active.startedAt + c.bindWindow) * 1000).toISOString()}` : "Window opens at startAttempt" },
      { ok: !!c.goal, text: c.goal ? `Real Goal ID ${c.goal.jobId} returned by IMD` : "Import the admitted Goal returned by IMD" },
    ], bound || t.settled, "A wrong Goal holds the gifts until a signed failure voids the attempt."),
    mk(6, "settle", "Settle with the verified signed result", "settle", c.settlementArgs ?? undefined, [
      { ok: bound, text: bound ? "Goal bound" : "No bound Goal" },
      { ok: t.oracleSigner !== ZERO, text: t.oracleSigner !== ZERO ? `Signer ${t.oracleSigner}` : "No oracle signer frozen" },
      { ok: !!c.settlementSupported, text: c.settlementSupported ? "Signed result verified against the deployed verifier and simulated" : "No supported, verified signed result" },
    ], t.settled, "Anyone may deliver a verified result; the contract checks it again."),
    mk(7, "claim", "Claim for eligible wallets", "claim", [], [
      { ok: t.settled, text: t.settled ? "Settled" : "Not settled" },
      { ok: (c.claimable ?? 0n) > 0n, text: c.claimable == null ? "Connect a wallet to read its claimable balance" : c.claimable > 0n ? `Connected wallet can claim ${formatEth(c.claimable, 18)} ETH (all its wins together)` : "Connected wallet has nothing to claim" },
    ], false, "One claim pays every win and referral credit of the wallet."),
  ];
}

export interface Review {
  scope: string; step: number; functionName: string; args: readonly unknown[]; block: bigint; gas: bigint;
  maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; costCap: bigint; simulated: true;
}

/** Re-read and simulate from the caller at the current block, then price it. Throws with the decoded revert. */
export async function prepareReview(client: PublicClient, rt: Runtime, caller: Address, scope: string, step: Step): Promise<Review> {
  if (!step.functionName || !step.argValues) throw new Error("Nothing to send for this step.");
  const block = await client.getBlockNumber({ cacheTime: 0 });
  const params = { address: rt.address, abi: rt.abi, functionName: step.functionName, args: step.argValues, account: caller } as never;
  try { await client.simulateContract({ ...(params as object), blockNumber: block } as never); } catch (e) {
    const msg = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0];
    throw new Error(/Unauthorized/.test(msg) ? `The deployed contract refuses this call from ${caller} (Unauthorized): owner-only.` : `Simulation reverted at block ${block}: ${msg}`);
  }
  const [gas, fees] = await Promise.all([client.estimateContractGas(params), client.estimateFeesPerGas()]);
  return { scope, step: step.n, functionName: step.functionName, args: step.argValues, block, gas, maxFeePerGas: fees.maxFeePerGas!, maxPriorityFeePerGas: fees.maxPriorityFeePerGas!, costCap: gas * fees.maxFeePerGas!, simulated: true };
}
