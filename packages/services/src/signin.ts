import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { signinText, verifyText } from "@exitgov/core";
import type { Address, Hex } from "@exitgov/core";
import { diana } from "./config.js";
import { addressParam, HttpError } from "./http.js";
import { registryKey } from "./rollup.js";

const DAY = 24n * 3600n;

/**
 * Sign-in sessions (SPEC section 17). An account signs the sign-in text with the ML-DSA-87 key
 * the chain's registry holds for it and gets a token that reads its own data until the text's
 * expiry. The services hold everyone's balances; without this, anyone could read them.
 */
export class Sessions {
  private tokens = new Map<string, { account: Address; expires: bigint }>();

  constructor(private rollup: Address) {}

  async open(body: unknown) {
    const b = body as { account?: string; expires?: string; signature?: string };
    const account = addressParam(b.account);
    if (!/^\d{1,12}$/.test(b.expires ?? "")) throw new HttpError(400, "expires must be unix seconds");
    const expires = BigInt(b.expires!);
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (expires <= now || expires > now + DAY) throw new HttpError(400, "expires must be within the next 24 hours");
    if (!/^0x[0-9a-fA-F]{9254}$/.test(b.signature ?? "")) throw new HttpError(400, "signature must be 4,627 bytes of hex");
    const key = await registryKey(account);
    if (!key) throw new HttpError(403, "this account has no ML-DSA-87 key registered on chain");
    if (!verifyText(key, diana.chainId, signinText(this.rollup, account, expires), b.signature as Hex)) {
      throw new HttpError(403, "the signature does not verify under the account's registered key");
    }
    for (const [t, s] of this.tokens) if (s.expires <= now) this.tokens.delete(t);
    const token = randomBytes(32).toString("hex");
    this.tokens.set(token, { account, expires });
    return { token, account, expires };
  }

  /** Refuses a request unless it carries a live session for `account`. */
  require(req: IncomingMessage, account: Address): void {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const s = this.tokens.get(token);
    if (!s || s.expires * 1000n <= BigInt(Date.now())) {
      throw new HttpError(401, "sign in first: POST /session with the account's signed sign-in text");
    }
    if (s.account !== account) throw new HttpError(403, "a session reads only its own account");
  }
}
