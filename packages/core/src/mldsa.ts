import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, concat, hexToBytes, stringToBytes } from "viem";
import { signingPrefix } from "./texts.js";
import type { Hex } from "./types.js";

// QoreChain message signing v1: pure ML-DSA-87, empty context, over
// "qorechain-msg-v1|<chain id>|" || data. QoreX's signArbitrary produces the same signature.

export interface PqKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function signedBytes(chainId: string, text: string): Uint8Array {
  return concat([stringToBytes(signingPrefix(chainId)), stringToBytes(text)]);
}

export function signText(key: PqKey, chainId: string, text: string): Hex {
  return bytesToHex(ml_dsa87.sign(signedBytes(chainId, text), key.secretKey, { extraEntropy: false }));
}

export function verifyText(publicKey: Uint8Array, chainId: string, text: string, signature: Hex): boolean {
  try {
    return ml_dsa87.verify(hexToBytes(signature), signedBytes(chainId, text), publicKey);
  } catch {
    return false;
  }
}

export function pqKeyFromSeed(seed: Uint8Array): PqKey {
  const { publicKey, secretKey } = ml_dsa87.keygen(seed);
  return { publicKey, secretKey };
}
