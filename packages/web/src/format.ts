import { config } from "./config.js";

export function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** wei → "1.25 QOR", trimmed to at most six decimals. */
export function qor(wei: bigint): string {
  const uqor = wei / 10n ** 12n;
  const whole = uqor / 1_000_000n;
  const frac = (uqor % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} QOR`;
}

export function short(a: string): string {
  const x = a.toLowerCase();
  return `${x.slice(0, 6)}…${x.slice(-4)}`;
}

export function who(a: string): string {
  const x = a.toLowerCase();
  if (x === config.sequencer) return "the first sequencer";
  const w = config.watchers.indexOf(x as `0x${string}`);
  if (w >= 0) return `watcher ${w + 1}`;
  const r = config.readers.indexOf(x as `0x${string}`);
  if (r >= 0) return `reader ${r + 1}`;
  return short(a);
}

/** "the first sequencer" → "The first sequencer", for a name that opens a line. */
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const plural =(n: bigint | number, word: string) => `${n} ${word}${BigInt(n) === 1n ? "" : "s"}`;

export function ago(unixSeconds: number): string {
  const s = Math.max(0, Math.round(Date.now() / 1000 - unixSeconds));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export function utc(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(11, 16) + " UTC";
}

export const FRAUD: Record<number, string> = {
  1: "an invalid transaction: a bad signature, an overspent cap, a frozen account or a deposit credited without its opening",
  2: "a wrong state: an account, a total or a blind",
  3: "a bad first transition",
  4: "a bad last transition",
  5: "a broken chain of transitions",
  6: "an empty transition",
  7: "data that does not match",
  8: "data that was never revealed",
  9: "a payout sent to the wrong address",
};

export const ALARM: Record<number, string> = { 1: "invariant broken", 2: "data unavailable", 3: "manual" };
