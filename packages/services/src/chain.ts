import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import type { Abi, ContractConstructorArgs, ContractFunctionArgs, ContractFunctionName, Hash, TransactionReceipt } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { classifyEvmWindowRejection } from "@qorechain/sdk";
import { adjudicatorAbi, exitGovernorAbi, getLogsChunked } from "@exitgov/core";
import type { Address } from "@exitgov/core";
import { adjudicatorBytecode, exitGovernorBytecode } from "./artifact.js";
import { diana } from "./config.js";
import type { Actor } from "./keys.js";

export const dianaChain = defineChain({
  id: diana.evmChainId,
  name: "QoreChain diana",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [diana.evmRpc] } },
});

export const publicClient = createPublicClient({ chain: dianaChain, transport: http(diana.evmRpc) });

export function walletFor(actor: Actor) {
  return createWalletClient({ chain: dianaChain, transport: http(diana.evmRpc), account: privateKeyToAccount(actor.privateKey) });
}

type Writable = ContractFunctionName<typeof exitGovernorAbi, "nonpayable" | "payable">;

/** Simulate, send and wait. A revert surfaces with its decoded error before any gas is spent. */
export async function write<F extends Writable>(
  actor: Actor,
  rollup: Address,
  functionName: F,
  args: ContractFunctionArgs<typeof exitGovernorAbi, "nonpayable" | "payable", F>,
  value?: bigint,
): Promise<TransactionReceipt> {
  const account = privateKeyToAccount(actor.privateKey);
  const { request } = await publicClient.simulateContract({
    address: rollup,
    abi: exitGovernorAbi as Abi,
    functionName,
    args: args as readonly unknown[],
    account,
    value,
  });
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

export const getLogs = (address: Address, fromBlock: bigint, toBlock: bigint) =>
  getLogsChunked(publicClient, address, fromBlock, toBlock);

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

/** Deploying the governor takes about 5.0M gas, over the RPC's 5M estimate cap, so the limit is set here. The chain charges at least half of any limit (EVIDENCE row 32). */
export async function deployGovernor(actor: Actor, config: GovernorConfig, bond: bigint) {
  const gasPrice = await publicClient.getGasPrice();
  return deployed(
    await walletFor(actor).deployContract({
      abi: exitGovernorAbi,
      bytecode: exitGovernorBytecode,
      args: [config],
      value: bond,
      gas: 6_500_000n,
      gasPrice,
    }),
  );
}

export function read<F extends ContractFunctionName<typeof exitGovernorAbi, "view" | "pure">>(
  rollup: Address,
  functionName: F,
  args?: ContractFunctionArgs<typeof exitGovernorAbi, "view" | "pure", F>,
) {
  return publicClient.readContract({ address: rollup, abi: exitGovernorAbi, functionName, args } as never);
}
