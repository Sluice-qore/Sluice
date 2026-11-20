import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address } from "@exitgov/core";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const KEYS_DIR = resolve(ROOT, ".keys");

/**
 * Which deployment the commands act on: a file in deployments/. "diana" is version 1;
 * "diana-v2" is the main version 2 deployment and "diana-drill" its short-fused twin.
 */
export const DEPLOYMENT = process.env.DEPLOYMENT ?? "diana-v2";
export const STATE_DIR = resolve(ROOT, ".state", DEPLOYMENT);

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
  version: number;
  rollup: Address;
  adjudicator: Address;
  deployTx: string;
  deployBlock: number;
  sequencer: Address;
  watchers: Address[];
  auditor: Address;
}

export const deploymentFile = (name = DEPLOYMENT) => resolve(ROOT, "deployments", `${name}.json`);

export function loadDeployment(): Deployment {
  const file = deploymentFile();
  if (!existsSync(file)) throw new Error(`no deployment named ${DEPLOYMENT}: run "exitgov deploy" first`);
  return JSON.parse(readFileSync(file, "utf8"));
}
