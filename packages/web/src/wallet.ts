import { classifyEvmWindowRejection, toEvmAddress } from "@qorechain/evm/window";
import { bytesToHex, createWalletClient, custom, isAddress, parseEther } from "viem";
import type { EIP1193Provider } from "viem";
import { exitGovernorAbi, exitText, signinText, transferText } from "@exitgov/core";
import type { Address, Hex } from "@exitgov/core";
import { api, chain, client, config, rollup } from "./config.js";
import { syncEvents } from "./events.js";
import { esc, qor, short } from "./format.js";
import { checkAccount } from "./receipt.js";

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
}

interface MyPayout {
  batch: string;
  index: number;
  to: Address;
  amount: string;
  final: boolean;
}

let me: { bech32: string; evm: Address } | null = null;
/** Session tokens by service URL, from one signed sign-in text (SPEC section 17). */
const tokens = new Map<string, string>();
// While a bind is in flight, a refresh would bring its button back.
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

const sign = async (text: string) => pqSignature(await qorex().signArbitrary(config.chainId, me!.bech32, text));

/** Connects QoreX and signs in to every service with one signature, for eight hours. */
export async function connect(el: HTMLElement) {
  const q = qorex();
  await q.enable(config.chainId);
  const { bech32Address } = await q.getKey(config.chainId);
  me = { bech32: bech32Address, evm: toEvmAddress(bech32Address) };
  const expires = BigInt(Math.floor(Date.now() / 1000) + 8 * 3600);
  const signature = await sign(signinText(config.rollup, me.evm, expires));
  for (const url of [config.sequencerApi, ...config.watchtowerApis]) {
    try {
      const { token } = await api<{ token: string }>(url, "/session", { account: me.evm, expires: expires.toString(), signature });
      tokens.set(url, token);
    } catch {
      // that service is down or refused; the panel says which data is missing
    }
  }
  await refresh(el);
}

async function sequencerAccount(): Promise<RollupAccount | null> {
  const token = tokens.get(config.sequencerApi);
  if (!token) return null;
  return (await api<{ pending: RollupAccount }>(config.sequencerApi, `/account/${account()}`, undefined, token).catch(() => null))?.pending ?? null;
}

async function watchtowerAccount(): Promise<{ url: string; account: RollupAccount; payouts: MyPayout[] } | null> {
  for (const url of config.watchtowerApis) {
    const token = tokens.get(url);
    if (!token) continue;
    const res = await api<{ account: RollupAccount; payouts: MyPayout[] }>(url, `/account/${account()}`, undefined, token).catch(() => null);
    if (res) return { url, ...res };
  }
  return null;
}

/** How much of each claimed payout the budget has paid so far. */
async function paidSoFar(): Promise<Map<string, { amount: bigint; paid: bigint }>> {
  const claimIds = new Map<bigint, string>();
  const out = new Map<string, { amount: bigint; paid: bigint }>();
  for (const ev of await syncEvents()) {
    if (ev.eventName === "ExitClaimed") claimIds.set(ev.args.claimId, `${ev.args.batchIndex}:${ev.args.position}`);
    if (ev.eventName === "ExitPaid") {
      const key = claimIds.get(ev.args.claimId);
      if (!key) continue;
      const p = out.get(key) ?? { amount: ev.args.amount + ev.args.remaining, paid: 0n };
      p.paid += ev.args.amount;
      out.set(key, p);
    }
  }
  return out;
}

export async function refresh(el: HTMLElement) {
  if (!me || acting) return;
  const a = me.evm;
  const [keyHash, pending, verified, paid] = await Promise.all([rollup.read.keyHash([a]), sequencerAccount(), watchtowerAccount(), paidSoFar()]);
  const bound = BigInt(keyHash) !== 0n;

  const lines = [
    `<li><span class="pill ${bound ? "ok" : "warn"}">${bound ? "key bound" : "key not bound"}</span>
      ${bound ? "the contract holds the hash of this account's ML-DSA-87 key" : `the contract has not taken this account's key yet. <button type="button" id="bind">Bind my key</button>`}</li>`,
  ];
  if (pending) {
    lines.push(`<li>In the rollup: ${qor(BigInt(pending.balance))} to spend, next nonce ${esc(pending.nonce)}</li>`);
  } else {
    lines.push(`<li>The sequencer at ${esc(config.sequencerApi)} is not answering this page. If it ignores you, force your exit on chain below.</li>`);
  }
  if (verified) {
    lines.push(`<li>A watchtower's verified copy holds ${qor(BigInt(verified.account.balance))} for you. <button type="button" id="my-receipt">Check my settled balance</button></li>`);
    for (const p of verified.payouts) {
      const status = paid.get(`${p.batch}:${p.index}`);
      const state = !p.final
        ? "waiting for its batch to be final"
        : !status
          ? "final; a watchtower claims it shortly"
          : status.paid === status.amount
            ? "paid in full"
            : `claimed; ${qor(status.paid)} paid so far, from the exit budget`;
      lines.push(`<li>Your exit of ${qor(BigInt(p.amount))} to <code>${esc(short(p.to))}</code> (batch ${esc(p.batch)}): ${state}</li>`);
    }
  } else {
    lines.push("<li>No watchtower is answering this page, so your exits cannot be listed.</li>");
  }

  el.innerHTML = `<p>Connected and signed in: <code>${esc(me.bech32)}</code> (<code>${esc(a)}</code>)</p><ul class="facts">${lines.join("")}</ul><div id="my-receipt-out"></div>`;
  el.querySelector("#bind")?.addEventListener("click", () => act(el, () => api(config.sequencerApi, "/bind", { account: a })));
  el.querySelector("#my-receipt")?.addEventListener("click", () =>
    checkAccount(el.querySelector<HTMLElement>("#my-receipt-out")!, a, tokens.get(verified!.url)!, verified!.url, false).catch((e: Error) => {
      el.querySelector("#my-receipt-out")!.innerHTML = `<p class="bad">${esc(e.message)}</p>`;
    }),
  );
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

function amountOf(qorText: string, minimum: bigint): bigint {
  const amount = parseEther(qorText);
  if (amount < minimum || amount % 10n ** 12n !== 0n) throw new Error(`The amount must be at least ${qor(minimum)}, in whole uqor (at most 6 decimals).`);
  return amount;
}

function destination(raw: string): Address {
  const to = raw.trim().toLowerCase();
  if (!isAddress(to)) throw new Error("The destination must be a 0x address.");
  return to as Address;
}

/** Builds the exact text, has QoreX sign it, and sends it to the sequencer. */
export async function send(kind: "transfer" | "exit", toRaw: string, amountQor: string, out: HTMLElement) {
  const from = account();
  const to = kind === "exit" && !toRaw.trim() ? from : destination(toRaw);
  const amount = amountOf(amountQor, kind === "exit" ? await rollup.read.minExit() : 10n ** 12n);
  const pending = await sequencerAccount();
  if (!pending) throw new Error("The sequencer is not answering. To leave anyway, force your exit on chain.");
  const nonce = BigInt(pending.nonce);
  const text = (kind === "transfer" ? transferText : exitText)(config.rollup, from, to, amount, nonce);
  out.innerHTML = `<p>QoreX shows you this text to sign with your ML-DSA-87 key:</p><pre>${esc(text)}</pre>`;
  const signature = await sign(text);
  await api(config.sequencerApi, "/tx", { kind, from, to, amount: amount.toString(), nonce: nonce.toString(), signature });
  out.insertAdjacentHTML("beforeend", `<p class="ok">Signed, and accepted by the sequencer for its next batch.</p>`);
}

/**
 * Signs an exit and has a watchtower queue it on chain, past the sequencer. The nonce comes from
 * the watchtower's verified copy, since the sequencer may be the problem.
 */
export async function force(toRaw: string, amountQor: string, out: HTMLElement) {
  const from = account();
  const to = toRaw.trim() ? destination(toRaw) : from;
  const amount = amountOf(amountQor, await rollup.read.minExit());
  const verified = await watchtowerAccount();
  if (!verified) throw new Error("No watchtower is answering this page, so the exit cannot be relayed.");
  const nonce = BigInt(verified.account.nonce);
  const text = exitText(config.rollup, from, to, amount, nonce);
  out.innerHTML = `<p>QoreX shows you this text to sign. A watchtower then queues it on chain, where the contract checks your signature:</p><pre>${esc(text)}</pre>`;
  const signature = await sign(text);
  const res = await api<{ inboxIndex: string; tx: Hex }>(verified.url, "/force", { account: from, to, amount: amount.toString(), nonce: nonce.toString(), signature });
  out.insertAdjacentHTML(
    "beforeend",
    `<p class="ok">Queued on chain as inbox entry ${esc(res.inboxIndex)} (<code>${esc(res.tx)}</code>). The sequencer's next batches must take it; if it stops instead, the escape hatch opens.</p>`,
  );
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
  const value = amountOf(amountQor, await rollup.read.minDeposit());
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
