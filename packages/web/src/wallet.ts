import { classifyEvmWindowRejection, toEvmAddress } from "@qorechain/evm/window";
import { seal } from "@qorechain/qoreseal";
import { renderSVG } from "uqr";
import { bytesToHex, createWalletClient, custom, encodeAbiParameters, hexToBytes, isAddress, keccak256, parseEther } from "viem";
import type { EIP1193Provider } from "viem";
import {
  commitment,
  exitGovernorAbi,
  hatchAbi,
  readReceipt,
  exitText,
  guardText,
  KIND_CANCEL,
  KIND_FREEZE,
  KIND_UNFREEZE,
  policyText,
  promiseText,
  referenceHash,
  signinText,
  transferText,
  userTxHash,
  verifyText,
  ZERO_ADDRESS,
} from "@exitgov/core";
import type { AccountProof, Address, GuardKind, Hex } from "@exitgov/core";
import { api, chain, client, config, deploymentName, hatch, ops, rollup, sequencerApi } from "./config.js";
import { syncEvents } from "./events.js";
import { esc, qor, short, utc, who } from "./format.js";
import { checkAccount, checkPayment } from "./receipt.js";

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

/** Numbers come from the services as decimal strings. */
interface PolicyJson {
  cap: string;
  allowance: string;
  last: string;
  guardian: Address;
  frozen: boolean;
  pending: boolean;
  pendingCap: string;
  pendingGuardian: Address;
  pendingAt: string;
}

interface AccountJson {
  balance: string;
  nonce: string;
  policy: PolicyJson;
}

interface MyPayout {
  batch: string;
  index: number;
  to: Address;
  amount: string;
  final: boolean;
}

interface Guarded {
  account: Address;
  frozen: boolean;
  pending: boolean;
  pendingAt: string;
}

/** An operator's signed promise to include a transfer, backed by its bond (SPEC section 14). */
interface PromiseJson {
  sequencer: Address;
  txHash: Hex;
  to: Address;
  amount: string;
  batch: string;
  by: string;
  signature: Hex;
  pubkey: Hex;
}

/** A payment this browser made, for its promise and its proof of payment later. */
interface Sent {
  txHash: Hex;
  to: Address;
  amount: string;
  reference: string;
  promise: PromiseJson | null;
}

let me: { bech32: string; evm: Address } | null = null;
/** Session tokens by service URL, from one signed sign-in text (SPEC section 19). */
const tokens = new Map<string, string>();
// While an action is in flight, a refresh would bring its buttons back.
let acting = false;

const sentKey = () => `exitgov:sent:${deploymentName}:${me?.evm}`;
function sent(): Sent[] {
  try {
    return JSON.parse(localStorage.getItem(sentKey()) ?? "[]") as Sent[];
  } catch {
    return [];
  }
}
function remember(s: Sent) {
  try {
    localStorage.setItem(sentKey(), JSON.stringify([s, ...sent()].slice(0, 20)));
  } catch {
    // a convenience only: without storage the payment is still made, just not listed here
  }
}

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
  signin = { expires: expires.toString(), signature: await sign(signinText(config.rollup, me.evm, expires)) };
  await Promise.all([...config.operatorApis.values(), ...config.watchtowerApis].map(session));
  await refresh(el);
}

/** The sign-in this page signed at connect, reused for any service, the sequencer that takes over included. */
let signin: { expires: string; signature: Hex } | null = null;

/** A session with the service, opened with the stored sign-in if there is none yet; null if the service is down or refuses. */
async function session(url: string): Promise<string | null> {
  const known = tokens.get(url);
  if (known || !me || !signin) return known ?? null;
  const res = await api<{ token: string }>(url, "/session", { account: me.evm, ...signin }).catch(() => null);
  if (res) tokens.set(url, res.token);
  return res?.token ?? null;
}

async function sequencerAccount(): Promise<AccountJson | null> {
  const url = await sequencerApi().catch(() => null);
  const token = url && (await session(url));
  if (!url || !token) return null;
  return (await api<{ pending: AccountJson }>(url, `/account/${account()}`, undefined, token).catch(() => null))?.pending ?? null;
}

async function watchtowerAccount(): Promise<{ url: string; account: AccountJson; payouts: MyPayout[]; guarding: Guarded[] } | null> {
  for (const url of config.watchtowerApis) {
    const token = tokens.get(url);
    if (!token) continue;
    const res = await api<{ account: AccountJson; payouts: MyPayout[]; guarding: Guarded[] }>(url, `/account/${account()}`, undefined, token).catch(() => null);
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

/** The account's rules in words (SPEC section 6). */
function describePolicy(p: PolicyJson): string[] {
  const cap = BigInt(p.cap);
  const lines: string[] = [];
  lines.push(cap === 0n ? "No spending cap: the whole balance can leave at once." : `Spending cap: ${qor(cap)} an hour; ${qor(BigInt(p.allowance))} could leave at the last update.`);
  if (BigInt(p.guardian) !== 0n) lines.push(`Guardian <code>${esc(short(p.guardian))}</code> can freeze this account at once, but cannot spend from it.`);
  if (p.frozen) lines.push("<b>Frozen</b> by its guardian: nothing can leave until the guardian unfreezes it, or a change you make takes effect.");
  if (p.pending) {
    const g = BigInt(p.pendingGuardian) === 0n ? "no guardian" : `guardian ${short(p.pendingGuardian)}`;
    const c = BigInt(p.pendingCap) === 0n ? "no cap" : `a cap of ${qor(BigInt(p.pendingCap))} an hour`;
    lines.push(`A change to ${esc(c)} and ${esc(g)} takes effect at ${utc(Number(p.pendingAt))}. Your guardian can cancel it until then.`);
  }
  return lines;
}

/** Checks a promise in the browser: the signature, the signing operator's bound key, and the bond behind it. */
async function promiseStatus(p: PromiseJson): Promise<string> {
  const text = promiseText(config.rollup, p.sequencer, p.txHash, p.to, BigInt(p.amount), BigInt(p.batch), BigInt(p.by));
  const [bound, bond, isOperator] = await Promise.all([rollup.read.keyHash([p.sequencer]), ops.read.bondOf([p.sequencer]), ops.read.isOperator([p.sequencer])]);
  const signed = isOperator && verifyText(hexToBytes(p.pubkey), config.chainId, text, p.signature) && bound === keccak256(p.pubkey);
  if (!signed) return `<span class="pill bad">bad promise</span> the signature does not verify under an operator's bound key`;
  return `<span class="pill ok">promised</span> signed by ${esc(who(p.sequencer))}: in batch ${esc(p.batch)} or earlier, by ${utc(Number(p.by))}, or its bond pays ${qor(BigInt(p.amount))}. The bond holds ${qor(bond)}`;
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
    for (const l of describePolicy(pending.policy)) lines.push(`<li>${l}</li>`);
  } else {
    lines.push(`<li>The active sequencer is not answering this page. If it ignores you, force your exit on chain below: a bonded watcher takes over if it stays silent.</li>`);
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
      lines.push(`<li>Your payout of ${qor(BigInt(p.amount))} to <code>${esc(short(p.to))}</code> (batch ${esc(p.batch)}): ${state}</li>`);
    }
    for (const g of verified.guarding) {
      const toggle = g.frozen
        ? `<button type="button" data-guard="${KIND_UNFREEZE}" data-account="${esc(g.account)}">Unfreeze</button>`
        : `<button type="button" data-guard="${KIND_FREEZE}" data-account="${esc(g.account)}">Freeze</button>`;
      const cancel = g.pending ? ` <button type="button" data-guard="${KIND_CANCEL}" data-account="${esc(g.account)}">Cancel its change</button>` : "";
      const state = `${g.frozen ? "frozen" : "not frozen"}${g.pending ? `, a change waiting until ${utc(Number(g.pendingAt))}` : ""}`;
      lines.push(`<li>You guard <code>${esc(short(g.account))}</code>: ${state}. ${toggle}${cancel}</li>`);
    }
  } else {
    lines.push("<li>No watchtower is answering this page, so your payouts and the accounts you guard cannot be listed.</li>");
  }
  if (verified) await saveLatestProof(verified.url, tokens.get(verified.url)!, a);
  const [hatchOpen, batchCount, exitedAt] = await Promise.all([rollup.read.hatchOpen(), hatch.read.batches(), hatch.read.exitedAt([a])]);
  if (hatchOpen && exitedAt !== batchCount) {
    const saved = savedProof(a);
    const last = (batchCount - 1n).toString();
    lines.push(
      saved?.batch === last
        ? `<li><b>The rollup is closed.</b> This browser saved your receipt for its last vouched batch, ${esc(last)}: ${qor(saved.proof.balance)}. <button type="button" id="hatch-saved">Leave with it</button></li>`
        : `<li><b>The rollup is closed.</b> Leaving needs your receipt for its last vouched batch, ${esc(last)}${saved ? `; this browser saved one for batch ${esc(saved.batch)}` : ""}. An operator or a reader can give you one, or use a receipt file: <input type="file" id="hatch-file" accept="application/json" /></li>`,
    );
  }
  for (const s of sent()) {
    const status = s.promise ? await promiseStatus(s.promise) : `<span class="pill mute">no promise</span> the bond already covered other promises`;
    lines.push(
      `<li>You paid ${qor(BigInt(s.amount))} to <code>${esc(short(s.to))}</code>${s.reference ? ` for “${esc(s.reference)}”` : ""}. ${status}
        <button type="button" data-proof="${esc(s.txHash)}" data-reference="${esc(s.reference)}">Proof of payment</button></li>`,
    );
  }

  el.innerHTML = `<p>Connected and signed in: <code>${esc(me.bech32)}</code> (<code>${esc(a)}</code>)</p><ul class="facts">${lines.join("")}</ul><div id="wallet-out"></div>`;
  const out = el.querySelector<HTMLElement>("#wallet-out")!;
  const failInto = (e: Error) => (out.innerHTML = `<p class="bad">${esc(e.message)}</p>`);
  el.querySelector("#bind")?.addEventListener("click", () => act(el, async () => api(await sequencerApi(), "/bind", { account: a })));
  el.querySelector("#my-receipt")?.addEventListener("click", () => checkAccount(out, a, tokens.get(verified!.url)!, verified!.url, false).catch(failInto));
  el.querySelectorAll<HTMLButtonElement>("[data-guard]").forEach((b) =>
    b.addEventListener("click", () => act(el, () => guard(Number(b.dataset.guard) as GuardKind, b.dataset.account as Address, out))),
  );
  el.querySelectorAll<HTMLButtonElement>("[data-proof]").forEach((b) =>
    b.addEventListener("click", () => checkPayment(out, b.dataset.proof as Hex, b.dataset.reference ?? "", false).catch(failInto)),
  );
  el.querySelector("#hatch-saved")?.addEventListener("click", () => act(el, () => hatchExit(savedProof(a)!.proof, out)));
  el.querySelector<HTMLInputElement>("#hatch-file")?.addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    act(el, async () => {
      const r = readReceipt(await file.text());
      if (r.kind !== "account" || r.rollup.toLowerCase() !== config.rollup) throw new Error("That file is not an account receipt for this deployment.");
      return hatchExit(r.account, out);
    });
  });
}

/** The account proof this browser last fetched from a watchtower, kept so it can leave through the hatch on its own (SPEC section 15). */
interface SavedProof {
  batch: string;
  proof: AccountProof;
}

const proofKey = (a: Address) => `exitgov:${config.rollup}:${a}:proof`;

function savedProof(a: Address): SavedProof | null {
  try {
    const raw = localStorage.getItem(proofKey(a));
    if (!raw) return null;
    const { batch, proof } = JSON.parse(raw) as { batch: string; proof: Record<string, unknown> & { policy: Record<string, unknown> } };
    const big = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : v]));
    return { batch, proof: { ...big(proof), policy: big(proof.policy) } as unknown as AccountProof };
  } catch {
    return null;
  }
}

/** Saves the account's receipt for the newest vouched batch, the one the hatch would open at. */
async function saveLatestProof(url: string, token: string, a: Address) {
  const vouched = await rollup.read.attestedCount();
  if (vouched === 0n) return;
  const res = await api<SavedProof>(url, `/proof/${a}?batch=${vouched - 1n}`, undefined, token).catch(() => null);
  if (!res) return;
  try {
    localStorage.setItem(proofKey(a), JSON.stringify(res));
  } catch {
    // storage is off in this browser; the hatch can still take a receipt file
  }
}

/** Queues this account's whole balance in the hatch state, paid to the account itself. An EVM transaction any wallet may send. */
async function hatchExit(proof: AccountProof, out: HTMLElement) {
  const provider = window.ethereum;
  if (!provider) throw new Error("No EVM wallet found in this browser. A hatch exit is an EVM transaction, so it needs one, from any account.");
  const wallet = createWalletClient({ chain, transport: custom(provider) });
  const [from] = await wallet.requestAddresses();
  const hash = await wallet.writeContract({ account: from!, address: config.hatch, abi: hatchAbi, functionName: "hatchExit", args: [proof] });
  out.innerHTML = `<p>Hatch exit sent: <code>${esc(hash)}</code>. Waiting for its block…</p>`;
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`The hatch exit reverted: ${hash}`);
  out.innerHTML = `<p class="ok">${qor(proof.balance)} queued to <code>${esc(proof.account)}</code> in block ${r.blockNumber}. The exit budget pays it in turn.</p>`;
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
  if (!isAddress(to)) throw new Error("The address must be a 0x address.");
  return to as Address;
}

async function nextNonce(): Promise<bigint> {
  const pending = await sequencerAccount();
  if (!pending) throw new Error("The sequencer is not answering. To leave anyway, force your exit on chain.");
  return BigInt(pending.nonce);
}

/** Shows the exact text, has QoreX sign it, and sends it to the sequencer. Returns the signature and the sequencer's answer. */
async function signAndSend(out: HTMLElement, text: string, body: Record<string, string>) {
  out.innerHTML = `<p>QoreX shows you this text to sign with your ML-DSA-87 key:</p><pre>${esc(text)}</pre>`;
  const signature = await sign(text);
  const res = await api<{ promise: PromiseJson | null }>(await sequencerApi(), "/tx", { ...body, signature });
  out.insertAdjacentHTML("beforeend", `<p class="ok">Signed, and accepted by the sequencer for its next batch.</p>`);
  return { signature, promise: res.promise };
}

/** A payment, with the reference a request asked for, and the sequencer's promise to include it. */
export async function pay(toRaw: string, amountQor: string, reference: string, out: HTMLElement) {
  const from = account();
  const to = destination(toRaw);
  const amount = amountOf(amountQor, 10n ** 12n);
  const nonce = await nextNonce();
  const ref = referenceHash(reference);
  const text = transferText(config.rollup, from, to, amount, nonce, ref);
  const { signature, promise } = await signAndSend(out, text, { kind: "transfer", from, to, amount: amount.toString(), nonce: nonce.toString(), ref });
  remember({ txHash: userTxHash(text, signature), to, amount: amount.toString(), reference, promise });
  if (promise) out.insertAdjacentHTML("beforeend", `<p>${await promiseStatus(promise)}</p>`);
}

/** An exit to any address, this account if none is given. */
export async function exit(toRaw: string, amountQor: string, out: HTMLElement) {
  const from = account();
  const to = toRaw.trim() ? destination(toRaw) : from;
  const amount = amountOf(amountQor, await rollup.read.minExit());
  const nonce = await nextNonce();
  await signAndSend(out, exitText(config.rollup, from, to, amount, nonce), { kind: "exit", from, to, amount: amount.toString(), nonce: nonce.toString() });
}

/** A new spending cap (0 for none) and guardian (empty for none). Tightening is immediate; loosening waits. */
export async function setPolicy(capQor: string, guardianRaw: string, out: HTMLElement) {
  const from = account();
  const cap = capQor.trim() === "" || Number(capQor) === 0 ? 0n : amountOf(capQor, 10n ** 12n);
  const guardian = guardianRaw.trim() ? destination(guardianRaw) : ZERO_ADDRESS;
  if (guardian === from) throw new Error("An account cannot be its own guardian.");
  const nonce = await nextNonce();
  await signAndSend(out, policyText(config.rollup, from, cap, guardian, nonce), {
    kind: "policy",
    from,
    to: guardian,
    amount: cap.toString(),
    nonce: nonce.toString(),
  });
}

const GUARD_NAMES: Record<GuardKind, string> = { [KIND_FREEZE]: "freeze", [KIND_UNFREEZE]: "unfreeze", [KIND_CANCEL]: "cancel" };

/** A guardian's freeze, unfreeze or cancellation for the account it guards. */
async function guard(kind: GuardKind, target: Address, out: HTMLElement) {
  const from = account();
  const nonce = await nextNonce();
  await signAndSend(out, guardText(config.rollup, kind, from, target, nonce), { kind: GUARD_NAMES[kind], from, to: target, amount: "0", nonce: nonce.toString() });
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
  const res = await api<{ inboxIndex: string; tx: Hex }>(verified.url, "/force", { kind: "exit", from, to, amount: amount.toString(), nonce: nonce.toString(), signature });
  out.insertAdjacentHTML(
    "beforeend",
    `<p class="ok">Queued on chain as inbox entry ${esc(res.inboxIndex)} (<code>${esc(res.tx)}</code>). The sequencer's next batches must take it. If it stops instead, a bonded watcher takes over and takes it; if every operator stops, the escape hatch opens.</p>`,
  );
}

/** A link and QR code that ask anyone to pay this account an amount, for a reference. */
export function requestLink(amountQor: string, reference: string, out: HTMLElement) {
  const to = account();
  amountOf(amountQor, 10n ** 12n);
  const url = new URL(location.href);
  url.search = new URLSearchParams({ deployment: deploymentName, pay: to, amount: amountQor.trim(), ref: reference }).toString();
  url.hash = "#/account/pay";
  out.innerHTML = `
    <div class="request">
      <div class="qr">${renderSVG(url.toString(), { border: 2 })}</div>
      <div>
        <p>Ask for ${esc(amountQor.trim())} QOR${reference ? ` for “${esc(reference)}”` : ""}: share this link, or let the payer scan the code.</p>
        <p><a href="${esc(url.toString())}">${esc(url.toString())}</a></p>
      </div>
    </div>`;
}

const WINDOW_HELP: Record<string, string> = {
  "no-window": "This account has no EVM window open. Open one in QoreX or the QoreChain Dashboard, then deposit again.",
  exhausted: "This account's EVM window is used up. Open a new one in QoreX or the QoreChain Dashboard, then deposit again.",
  "no-pqc-key": "This account has no ML-DSA-87 key registered. Register one in QoreX first.",
};

/** Deposits for this account or another, the recipient sealed to the operators (SPEC section 7). */
export async function deposit(amountQor: string, recipientRaw: string, out: HTMLElement) {
  const a = account();
  const recipient = recipientRaw.trim() ? destination(recipientRaw) : a;
  const provider = window.ethereum;
  if (!provider) throw new Error("No EVM wallet found in this browser. A deposit is an EVM transaction, so it needs one that holds this account, such as MetaMask.");
  const value = amountOf(amountQor, await rollup.read.minDeposit());
  const room = await ops.read.depositRoom();
  if (value > room) {
    throw new Error(`The rollup takes ${qor(room)} more for now: deposits stop where the operators' bonds stop covering the escrow, until they bond more.`);
  }
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const opening = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [recipient, salt]);
  const sealed = bytesToHex(
    seal({
      chainId: config.chainId,
      purpose: `exitgov-deposit:${config.rollup}`,
      recipients: config.kemKeys.map((k) => ({ mlkemPublicKey: hexToBytes(k) })),
      plaintext: hexToBytes(opening),
      mode: "mlkem",
    }),
  );
  const wallet = createWalletClient({ chain, transport: custom(provider) });
  const [from] = await wallet.requestAddresses();
  if (from?.toLowerCase() !== a) throw new Error(`The EVM wallet is on ${from}, but QoreX is on ${a}. Switch the EVM wallet to the same account.`);
  await wallet.switchChain({ id: chain.id }).catch(() => wallet.addChain({ chain }));
  let hash: Hex;
  try {
    hash = await wallet.writeContract({ account: from, address: config.rollup, abi: exitGovernorAbi, functionName: "deposit", args: [commitment(recipient, salt), sealed], value });
  } catch (e) {
    const kind = classifyEvmWindowRejection(e);
    throw new Error(kind && WINDOW_HELP[kind] ? WINDOW_HELP[kind] : (e as Error).message.split("\n")[0]);
  }
  out.innerHTML = `<p>Deposit sent: <code>${esc(hash)}</code>. Waiting for its block…</p>`;
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`The deposit reverted: ${hash}`);
  const forWhom = recipient === a ? "this account" : `<code>${esc(short(recipient))}</code>`;
  out.innerHTML = `<p class="ok">Deposited ${qor(value)} in block ${r.blockNumber} for ${forWhom}. The chain shows only a commitment; the sequencer credits it in its next batch.</p>`;
}
