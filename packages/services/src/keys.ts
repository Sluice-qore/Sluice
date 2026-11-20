import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deriveSealKeys } from "@qorechain/qoreseal";
import { deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import type { Address, PqKey } from "@exitgov/core";
import { KEYS_DIR } from "./config.js";

export interface Actor {
  name: string;
  /** qor1… */
  cosmos: string;
  evm: Address;
  privateKey: `0x${string}`;
  publicKey: `0x${string}`;
  pq: PqKey;
  seal: ReturnType<typeof deriveSealKeys>;
  /** The SDK account object, for EthNativeSigner. */
  unified: Awaited<ReturnType<typeof deriveUnifiedAccount>>;
}

const file = (name: string) => resolve(KEYS_DIR, `${name}.json`);

export function createKey(name: string): void {
  if (!/^[a-z0-9-]{1,32}$/.test(name)) throw new Error(`bad name: ${name}`);
  if (existsSync(file(name))) throw new Error(`${name} already exists`);
  mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(file(name), JSON.stringify({ mnemonic: generateMnemonic(256) }) + "\n", { mode: 0o600 });
  chmodSync(file(name), 0o600);
}

export async function loadActor(name: string): Promise<Actor> {
  if (!existsSync(file(name))) throw new Error(`no key for ${name}; run: exitgov keys new ${name}`);
  const { mnemonic } = JSON.parse(readFileSync(file(name), "utf8")) as { mnemonic: string };
  const unified = await deriveUnifiedAccount(mnemonic);
  return {
    name,
    cosmos: unified.cosmos,
    evm: unified.evm.toLowerCase() as Address,
    privateKey: unified.privateKey as `0x${string}`,
    publicKey: unified.publicKey as `0x${string}`,
    pq: { publicKey: unified.pqc.publicKey, secretKey: unified.pqc.secretKey },
    seal: deriveSealKeys({ mnemonic }),
    unified,
  };
}

export function keyNames(): string[] {
  if (!existsSync(KEYS_DIR)) return [];
  return readdirSync(KEYS_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .sort();
}
