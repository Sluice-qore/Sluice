import { classifyEvmWindowRejection, toEvmAddress } from "@qorechain/evm/window";
import { bytesToHex, createWalletClient, custom, isAddress, parseEther } from "viem";
import type { EIP1193Provider } from "viem";
import { exitGovernorAbi, exitText, transferText } from "@exitgov/core";
import type { AccountProof, Address, Hex } from "@exitgov/core";
import { latestFinalBatch } from "./board.js";
import { api, chain, client, config, rollup } from "./config.js";
import { syncEvents } from "./events.js";
import { esc, qor } from "./format.js";

// QoreX signs "qorechain-msg-v1|<chain id>|" + data with the account's registered ML-DSA-87 key
// (signArbitrary, QoreSign message signing v1). The contract checks exactly those bytes.

interface QorexNative {
  capabilities?: string[];
  enable(chainId: string): Promise<void>;
  getKey(chainId: string): Promise<{ bech32Address: string }>;
  signArbitrary(chainId: string, signer: string, data: string): Promise<unknown>;
}

declare global {
  interface Window {
    qorex?: { native?: QorexNative };
    ethereum?: EIP1193Provider;
  }
}

interface RollupAccount {
  balance: string;
  nonce: string;
  exitTotal: string;
}

let me: { bech32: string; evm: Address } | null = null;
// While a claim or bind is in flight, a refresh would bring its button back.
let acting = false;

function qorex(): QorexNative {
  const q = window.qorex?.native;
  if (!q) throw new Error("QoreX was not found in this browser. Install the QoreX extension, or open this page in the QoreX app's browser.");
  if (q.capabilities && !q.capabilities.includes("signArbitrary")) throw new Error("This QoreX version cannot sign messages (no signArbitrary).");
  return q;
}

function account(): Address {
  if (!me) throw new Error("Connect QoreX first.");
  return me.evm;
}

function pqSignature(sig: unknown): Hex {
  const o = (typeof sig === "string" ? JSON.parse(sig) : sig) as { pq?: { signature?: string } };
  const b64 = o.pq?.signature;
  if (typeof b64 !== "string") throw new Error("QoreX signed with the classical key only. Register an ML-DSA-87 key for this account in QoreX first.");
  return bytesToHex(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
}

export async function connect(el: HTMLElement) {
  const q = qorex();
  await q.enable(config.chainId);
  const { bech32Address } = await q.getKey(config.chainId);
  me = { bech32: bech32Address, evm: toEvmAddress(bech32Address) };
  await refresh(el);
}

/** The account's exit total in a verified batch, from the first watchtower that answers. */
async function exitTotalAt(a: Address, batch: bigint): Promise<bigint | null> {
  for (const url of config.watchtowerApis) {
    try {
      return BigInt((await api<{ proof: AccountProof }>(url, `/proof/${a}?batch=${batch}`)).proof.exitTotal);
    } catch {
      // ask the next watchtower
    }
  }
  return null;
}

async function claimsOf(a: Address) {
  const claims = new Map<bigint, { amount: bigint; paid: bigint; vetoed: boolean }>();
  for (const ev of await syncEvents()) {
    switch (ev.eventName) {
      case "ExitQueued":
        if (ev.args.account.toLowerCase() === a) claims.set(ev.args.claimId, { amount: ev.args.amount, paid: 0n, vetoed: false });
        break;
      case "ExitPaid": {
        const c = claims.get(ev.args.claimId);
        if (c) c.paid += ev.args.amount;
        break;
      }
      case "ClaimVetoed": {
        const c = claims.get(ev.args.claimId);
        if (c) c.vetoed = true;
        break;
      }
    }
  }
  return claims;
}

export async function refresh(el: HTMLElement) {
  if (!me || acting) return;
  const a = me.evm;
  const [keyHash, claimed, queueHead, [, , refillPerHour], latestFinal, claims, view] = await Promise.all([
    rollup.read.keyHash([a]),
    rollup.read.claimedTotal([a]),
    rollup.read.queueHead(),
    rollup.read.budgetNow(),
    latestFinalBatch(),
    claimsOf(a),
    api<{ pending: RollupAccount }>(config.sequencerApi, `/account/${a}`).catch(() => null),
  ]);
  const bound = BigInt(keyHash) !== 0n;
  const finalExits = latestFinal >= 0n ? await exitTotalAt(a, latestFinal) : 0n;

  const lines = [
    `<li><span class="pill ${bound ? "ok" : "warn"}">${bound ? "key bound" : "key not bound"}</span>
      ${bound ? "the contract holds the hash of this account's ML-DSA-87 key" : `the contract has not taken this account's key yet. <button type="button" id="bind">Bind my key</button>`}</li>`,
  ];
  if (view) {
    const exited = BigInt(view.pending.exitTotal);
    lines.push(`<li>In the rollup: ${qor(BigInt(view.pending.balance))} to spend, next nonce ${esc(view.pending.nonce)}; ${qor(exited)} sent to exit so far</li>`);
    if (finalExits !== null && exited > finalExits) lines.push(`<li>${qor(exited - finalExits)} of that waits for its batch to become final</li>`);
  } else {
    lines.push(`<li>The sequencer at ${esc(config.sequencerApi)} is not reachable from this page, so balances are unknown.</li>`);
  }
  if (finalExits === null) {
    lines.push("<li>No watchtower is reachable, so the page cannot tell what is final.</li>");
  } else if (finalExits > claimed) {
    lines.push(`<li><b>${qor(finalExits - claimed)} is final and not yet claimed.</b> <button type="button" id="claim">Claim it</button></li>`);
  }
  for (const [id, c] of claims) {
    const state = c.vetoed
      ? "dropped by every watcher's signature"
      : c.paid === c.amount
        ? "paid in full to this account on QoreChain"
        : id === queueHead
          ? `${qor(c.paid)} paid so far; first in the queue`
          : `${qor(c.paid)} paid so far; ${id - queueHead} ${id - queueHead === 1n ? "claim" : "claims"} ahead`;
    lines.push(`<li>Claim ${id}: ${qor(c.amount)}, ${state}</li>`);
  }
  if ([...claims.values()].some((c) => !c.vetoed && c.paid < c.amount)) {
    lines.push(`<li class="note">The exit budget releases ${qor(refillPerHour)} an hour, and the watchtowers pay the queue every few minutes.</li>`);
  }

  el.innerHTML = `<p>Connected: <code>${esc(me.bech32)}</code> (<code>${esc(a)}</code>)</p><ul class="facts">${lines.join("")}</ul>`;
  el.querySelector("#bind")?.addEventListener("click", () => act(el, () => api(config.sequencerApi, "/bind", { account: a })));
  el.querySelector("#claim")?.addEventListener("click", () => act(el, claim));
}

async function act(el: HTMLElement, fn: () => Promise<unknown>) {
  el.querySelectorAll("button").forEach((b) => (b.disabled = true));
  acting = true;
  try {
    await fn();
  } catch (e) {
    el.insertAdjacentHTML("beforeend", `<p class="bad">${esc((e as Error).message)}</p>`);
    return;
  } finally {
    acting = false;
  }
  await refresh(el);
}

/** Asks a watchtower to claim this account's final exits; the payout can only go to the account. */
async function claim() {
  const a = account();
  for (const url of config.watchtowerApis) {
    try {
      return await api(url, "/claim", { account: a });
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
    }
  }
  throw new Error("No watchtower is reachable from this page. claimExit is open to anyone, so the exit can also be claimed from any EVM wallet.");
}

/** Builds the exact text, has QoreX sign it, and sends it to the sequencer. */
export async function send(kind: "transfer" | "exit", toRaw: string, amountQor: string, out: HTMLElement) {
  const from = account();
  const amount = parseEther(amountQor);
  if (amount <= 0n || amount % 10n ** 12n !== 0n) throw new Error("The amount must be positive, in whole uqor (at most 6 decimals).");
  const to = toRaw.trim().toLowerCase();
  if (kind === "transfer" && !isAddress(to)) throw new Error("The recipient must be a 0x address.");
  const { pending } = await api<{ pending: RollupAccount }>(config.sequencerApi, `/account/${from}`);
  const nonce = BigInt(pending.nonce);
  const text = kind === "transfer" ? transferText(config.rollup, from, to as Address, amount, nonce) : exitText(config.rollup, from, amount, nonce);
  out.innerHTML = `<p>QoreX shows you this text to sign with your ML-DSA-87 key:</p><pre>${esc(text)}</pre>`;
  const signature = pqSignature(await qorex().signArbitrary(config.chainId, me!.bech32, text));
  await api(config.sequencerApi, "/tx", {
    kind,
    from,
    to: kind === "transfer" ? to : undefined,
    amount: amount.toString(),
    nonce: nonce.toString(),
    signature,
  });
  out.insertAdjacentHTML("beforeend", `<p class="ok">Signed, and accepted by the sequencer for its next batch.</p>`);
}

const WINDOW_HELP: Record<string, string> = {
  "no-window": "This account has no EVM window open. Open one in QoreX or the QoreChain Dashboard, then deposit again.",
  exhausted: "This account's EVM window is used up. Open a new one in QoreX or the QoreChain Dashboard, then deposit again.",
  "no-pqc-key": "This account has no ML-DSA-87 key registered. Register one in QoreX first.",
};

/**
 * Deposits through an injected EVM wallet. A deposit is an EVM transaction from the account
 * itself, so the wallet must hold the same account as QoreX, inside an open EVM window.
 */
export async function deposit(amountQor: string, out: HTMLElement) {
  const a = account();
  const provider = window.ethereum;
  if (!provider) throw new Error("No EVM wallet found in this browser. A deposit is an EVM transaction, so it needs one that holds this account, such as MetaMask.");
  const value = parseEther(amountQor);
  const min = await rollup.read.minDeposit();
  if (value < min || value % 10n ** 12n !== 0n) throw new Error(`Deposit at least ${qor(min)}, in whole uqor (at most 6 decimals).`);
  const wallet = createWalletClient({ chain, transport: custom(provider) });
  const [from] = await wallet.requestAddresses();
  if (from?.toLowerCase() !== a) throw new Error(`The EVM wallet is on ${from}, but QoreX is on ${a}. Switch the EVM wallet to the same account: a deposit credits whoever sends it.`);
  await wallet.switchChain({ id: chain.id }).catch(() => wallet.addChain({ chain }));
  let hash: Hex;
  try {
    hash = await wallet.writeContract({ account: from, address: config.rollup, abi: exitGovernorAbi, functionName: "deposit", value });
  } catch (e) {
    const kind = classifyEvmWindowRejection(e);
    throw new Error(kind && WINDOW_HELP[kind] ? WINDOW_HELP[kind] : (e as Error).message.split("\n")[0]);
  }
  out.innerHTML = `<p>Deposit sent: <code>${esc(hash)}</code>. Waiting for its block…</p>`;
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`The deposit reverted: ${hash}`);
  out.innerHTML = `<p class="ok">Deposited ${qor(value)} in block ${r.blockNumber}. The sequencer credits it in its next batch.</p>`;
}
