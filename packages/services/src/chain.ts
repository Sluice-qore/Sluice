import { createPublicClient, createWalletClient, defineChain, getContractAddress, http } from "viem";
import type { Abi, ContractConstructorArgs, ContractFunctionArgs, ContractFunctionName, Hash, TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { classifyEvmWindowRejection } from "@qorechain/sdk";
import { adjudicatorAbi, exitGovernorAbi, getLogsChunked, hatchAbi, operatorsAbi, promiseCourtAbi } from "@exitgov/core";
import type { Address } from "@exitgov/core";
import { adjudicatorBytecode, exitGovernorBytecode, hatchBytecode } from "./artifact.js";
import { diana } from "./config.js";
import type { Actor } from "./keys.js";

export const dianaChain = defineChain({
  id: diana.evmChainId,
  name: "QoreChain diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [diana.evmRpc] } },
});

// The public RPC answers 503 "too many concurrent requests" and Cloudflare's 429 under load, and a
// busy getLogs can take half a minute: wait for it, and back off and retry (viem retries both codes).
const transport = () => http(diana.evmRpc, { timeout: 60_000, retryCount: 6, retryDelay: 1_000 });

export const publicClient = createPublicClient({ chain: dianaChain, transport: transport() });

export function walletFor(actor: Actor) {
  return createWalletClient({ chain: dianaChain, transport: transport(), account: privateKeyToAccount(actor.privateKey) });
}

type Writable = ContractFunctionName<typeof exitGovernorAbi, "nonpayable" | "payable">;
type CourtWritable = ContractFunctionName<typeof promiseCourtAbi, "nonpayable">;
type OpsWritable = ContractFunctionName<typeof operatorsAbi, "nonpayable" | "payable">;

export function write<F extends Writable>(
  actor: Actor,
  rollup: Address,
  functionName: F,
  args: ContractFunctionArgs<typeof exitGovernorAbi, "nonpayable" | "payable", F>,
  value?: bigint,
): Promise<TransactionReceipt> {
  return send(actor, rollup, exitGovernorAbi as Abi, functionName, args as readonly unknown[], value);
}

export function writeCourt<F extends CourtWritable>(
  actor: Actor,
  court: Address,
  functionName: F,
  args: ContractFunctionArgs<typeof promiseCourtAbi, "nonpayable", F>,
): Promise<TransactionReceipt> {
  return send(actor, court, promiseCourtAbi as Abi, functionName, args as readonly unknown[]);
}

/** A call to the operators contract: bonds, takeovers, withdrawals and attestations (SPEC section 17). */
export function writeOps<F extends OpsWritable>(
  actor: Actor,
  operators: Address,
  functionName: F,
  args: ContractFunctionArgs<typeof operatorsAbi, "nonpayable" | "payable", F>,
  value?: bigint,
): Promise<TransactionReceipt> {
  return send(actor, operators, operatorsAbi as Abi, functionName, args as readonly unknown[], value);
}

/** Simulate, send and wait. A revert surfaces with its decoded error before any gas is spent. */
async function send(
  actor: Actor,
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
  value?: bigint,
): Promise<TransactionReceipt> {
  const account = privateKeyToAccount(actor.privateKey);
  const { request } = await publicClient.simulateContract({ address, abi, functionName, args, account, value });
  const gasPrice = await publicClient.getGasPrice();
  const hash = await walletFor(actor)
    .writeContract({ ...request, gasPrice } as never)
    .catch((e: unknown) => {
      // The chain refuses an EVM transaction with no window that admits it; viem calls that "invalid parameters".
      const kind = classifyEvmWindowRejection(e);
      throw kind ? new Error(`${actor.name}'s EVM window refused the transaction (${kind}): open one with "exitgov window ${actor.name} <QOR>"`) : e;
    });
  return confirm(hash);
}

/** The first line of an error, with the HTTP status or transport detail when the RPC refused it. */
export function errorText(e: unknown): string {
  const lines = (e instanceof Error ? e.message : String(e)).split("\n").map((l) => l.trim());
  const extra = lines.filter((l) => l.startsWith("Status:") || l.startsWith("Details:"));
  return extra.length ? `${lines[0]} (${extra.join("; ")})` : lines[0]!;
}

/** One chunk at a time: every service reads the same RPC, which refuses many requests at once. */
export const getLogs = (address: Address, fromBlock: bigint, toBlock: bigint) =>
  getLogsChunked(publicClient, address, fromBlock, toBlock, 1);

export async function confirm(hash: Hash): Promise<TransactionReceipt> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
  return receipt;
}

async function deployed(hash: Hash) {
  const receipt = await confirm(hash);
  if (!receipt.contractAddress) throw new Error(`no contract address in ${hash}`);
  return { address: receipt.contractAddress.toLowerCase() as Address, hash, block: Number(receipt.blockNumber) };
}

export async function deployAdjudicator(actor: Actor) {
  const gasPrice = await publicClient.getGasPrice();
  return deployed(await walletFor(actor).deployContract({ abi: adjudicatorAbi, bytecode: adjudicatorBytecode, gasPrice }));
}

export type GovernorConfig = ContractConstructorArgs<typeof exitGovernorAbi>[0];

/**
 * Deploys the hatch, then the governor it names (SPEC section 15). The hatch is given the address
 * the governor will have, from the deployer's nonce, and the governor's constructor refuses any
 * other hatch, so this account must send nothing else in between: stop its services first.
 */
export async function deployGovernor(actor: Actor, config: Omit<GovernorConfig, "hatch">, hatchDelay: bigint, bond: bigint) {
  const gasPrice = await publicClient.getGasPrice();
  const nonce = await publicClient.getTransactionCount({ address: actor.evm, blockTag: "pending" });
  const governorAt = getContractAddress({ from: actor.evm, nonce: BigInt(nonce + 1) }).toLowerCase() as Address;
  const hatch = await deployed(
    await walletFor(actor).deployContract({ abi: hatchAbi, bytecode: hatchBytecode, args: [governorAt, hatchDelay, config.adjudicator], nonce, gasPrice }),
  );
  const governor = await deployed(
    await walletFor(actor).deployContract({
      abi: exitGovernorAbi,
      bytecode: exitGovernorBytecode,
      args: [{ ...config, hatch: hatch.address }],
      value: bond,
      nonce: nonce + 1,
      // 9.08M gas on diana in version 5: the governor creates its Operators and PromiseCourt
      // contracts (EVIDENCE row 84). The RPC estimates no more than 5M, so the limit is set by hand.
      gas: 11_500_000n,
      gasPrice,
    }),
  );
  if (governor.address !== governorAt) throw new Error(`the governor landed at ${governor.address}, not ${governorAt}`);
  return { hatch, governor };
}

export function writeHatch<F extends ContractFunctionName<typeof hatchAbi, "nonpayable">>(
  actor: Actor,
  hatch: Address,
  functionName: F,
  args: ContractFunctionArgs<typeof hatchAbi, "nonpayable", F>,
): Promise<TransactionReceipt> {
  return send(actor, hatch, hatchAbi as Abi, functionName, args as readonly unknown[]);
}

export function readHatch<F extends ContractFunctionName<typeof hatchAbi, "view" | "pure">>(
  hatch: Address,
  functionName: F,
  args?: ContractFunctionArgs<typeof hatchAbi, "view" | "pure", F>,
) {
  return publicClient.readContract({ address: hatch, abi: hatchAbi, functionName, args } as never);
}

export function read<F extends ContractFunctionName<typeof exitGovernorAbi, "view" | "pure">>(
  rollup: Address,
  functionName: F,
  args?: ContractFunctionArgs<typeof exitGovernorAbi, "view" | "pure", F>,
) {
  return publicClient.readContract({ address: rollup, abi: exitGovernorAbi, functionName, args } as never);
}

export function readOps<F extends ContractFunctionName<typeof operatorsAbi, "view" | "pure">>(
  operators: Address,
  functionName: F,
  args?: ContractFunctionArgs<typeof operatorsAbi, "view" | "pure", F>,
) {
  return publicClient.readContract({ address: operators, abi: operatorsAbi, functionName, args } as never);
}
