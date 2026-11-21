import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Address, Hex } from "@exitgov/core";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const KEYS_DIR = resolve(ROOT, ".keys");

/**
 * Which deployment the commands act on: a file in deployments/. "diana-v3" is the main version 3
 * deployment and "diana-v3-drill" its short-fused twin; "diana-v2" and "diana-drill" are version 2,
 * and "diana" version 1.
 */
export const DEPLOYMENT = process.env.DEPLOYMENT ?? "diana-v3";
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
  /** Version 3: the promise court the governor created. */
  promiseCourt?: Address;
  /**
   * Version 3: the ML-KEM-1024 keys a deposit's opening is sealed to (the sequencer's, the
   * watchers' and the auditor's), copied from the registry at deployment so the page can seal
   * without QoreChain's REST API, which browsers cannot call.
   */
  kemKeys?: Hex[];
}

export const deploymentFile = (name = DEPLOYMENT) => resolve(ROOT, "deployments", `${name}.json`);

/**
 * The rollups and promise courts of every version 2 and 3 deployment. An account has one EVM
 * window, and opening one replaces the last, so services sharing an account across deployments
 * open it for all of them instead of replacing each other's.
 */
export function windowTargets(): Address[] {
  const dir = resolve(ROOT, "deployments");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(resolve(dir, f), "utf8")) as Deployment)
    .filter((d) => d.version >= 2)
    .flatMap((d) => (d.promiseCourt ? [d.rollup, d.promiseCourt] : [d.rollup]))
    .sort();
}

export function loadDeployment(): Deployment {
  const file = deploymentFile();
  if (!existsSync(file)) throw new Error(`no deployment named ${DEPLOYMENT}: run "exitgov deploy" first`);
  return JSON.parse(readFileSync(file, "utf8"));
}
