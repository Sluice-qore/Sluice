import { ZERO_ADDRESS } from "./types.js";
import type { Address, Policy } from "./types.js";

// An account's spending cap, guardian and waiting change (SPEC section 6). Must match
// contracts/src/lib/Policies.sol exactly; each function returns an updated copy.

const HOUR = 3600n;

export function clearPending(p: Policy): Policy {
  return { ...p, pending: false, pendingCap: 0n, pendingGuardian: ZERO_ADDRESS, pendingAt: 0n };
}

/** allowance = min(cap, allowance + cap * elapsed / 3600), in the contract's overflow-free form. */
export function refill(p: Policy, now: bigint): Policy {
  if (p.cap === 0n) return p;
  const elapsed = now > p.last ? now - p.last : 0n;
  const add = (p.cap / HOUR) * elapsed + ((p.cap % HOUR) * elapsed) / HOUR;
  return { ...p, allowance: add >= p.cap - p.allowance ? p.cap : p.allowance + add, last: now };
}

export function setCap(p: Policy, c: bigint, now: bigint): Policy {
  const q = refill(p, now);
  if (c === 0n) return { ...q, cap: 0n, allowance: 0n, last: 0n };
  if (q.cap === 0n) return { ...q, cap: c, allowance: c, last: now };
  return { ...q, cap: c, allowance: q.allowance > c ? c : q.allowance };
}

/** Applies a waiting change whose time has come, as of the time it took effect. It also unfreezes the account. */
export function settle(p: Policy, now: bigint): Policy {
  if (!p.pending || now < p.pendingAt) return p;
  return clearPending({ ...setCap(p, p.pendingCap, p.pendingAt), guardian: p.pendingGuardian, frozen: false });
}

/** The policy after spending `amount`, or null when the account is frozen or over its allowance. */
export function spend(p: Policy, amount: bigint, now: bigint): Policy | null {
  let q = settle(p, now);
  if (q.frozen) return null;
  if (q.cap !== 0n) {
    q = refill(q, now);
    if (amount > q.allowance) return null;
    q = { ...q, allowance: q.allowance - amount };
  }
  return q;
}

/** The owner's change: immediate if it only tightens, otherwise it waits `delay`. */
export function change(p: Policy, c: bigint, g: Address, now: bigint, delay: bigint): Policy {
  const q = settle(p, now);
  const sameGuardian = BigInt(q.guardian) === 0n || g.toLowerCase() === q.guardian.toLowerCase();
  const tightens = !q.frozen && (q.cap === 0n || (c !== 0n && c <= q.cap)) && sameGuardian;
  if (tightens) return clearPending({ ...setCap(q, c, now), guardian: g });
  return { ...q, pending: true, pendingCap: c, pendingGuardian: g, pendingAt: now + delay };
}
