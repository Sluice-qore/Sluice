import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address } from "@exitgov/core";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const KEYS_DIR = resolve(ROOT, ".keys");
export const STATE_DIR = resolve(ROOT, ".state");

export interface Network {
  chainId: string;
  evmChainId: number;
  rest: string;
  rpc: string;
  evmRpc: string;
  explorer: string;
}

export const diana: Network = {
  chainId: "qorechain-diana",
  evmChainId: 9800,
  rest: process.env.QORE_REST ?? "https://api-testnet.qore.host",
  rpc: process.env.QORE_RPC ?? "https://rpc-testnet.qore.host",
  evmRpc: process.env.QORE_EVM_RPC ?? "https://evm-testnet.qore.host",
  explorer: "https://explore.qore.network",
};

/** Written by `exitgov deploy`; read by every other command. */
export interface Deployment {
  network: string;
  rollup: Address;
  adjudicator: Address;
  deployTx: string;
  deployBlock: number;
  sequencer: Address;
  watchers: Address[];
  auditor: Address;
}

export function loadDeployment(): Deployment {
  return JSON.parse(readFileSync(resolve(ROOT, "deployments/diana.json"), "utf8"));
}
