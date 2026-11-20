// Read-only probe: how does QoreChain's pqcVerify precompile treat valid, wrong and
// malformed inputs? Uses eth_call only, with a throwaway key generated in memory.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { createPublicClient, encodeFunctionData, http, parseAbi, toHex } from "viem";

const RPC = process.env.EVM_RPC ?? "https://evm-testnet.qore.host";
const PQC_VERIFY = "0x0000000000000000000000000000000000000a01" as const;
const abi = parseAbi(["function pqcVerify(bytes pubkey, bytes signature, bytes message) view returns (bool)"]);
const client = createPublicClient({ transport: http(RPC) });

const enc = new TextEncoder();
const message = enc.encode("qorechain-msg-v1|qorechain-diana|exitgov:probe");
const { publicKey, secretKey } = ml_dsa87.keygen(new Uint8Array(32).fill(7));
const signature = ml_dsa87.sign(message, secretKey);
if (!ml_dsa87.verify(signature, message, publicKey)) throw new Error("local verify failed");

const flipped = signature.slice();
flipped[100] = flipped[100]! ^ 0x01;
const random = crypto.getRandomValues(new Uint8Array(4627));
const highHint = signature.slice();
highHint.fill(0xff, signature.length - 91); // corrupt the hint section encoding

const cases: Array<[string, Uint8Array, Uint8Array, Uint8Array]> = [
  ["valid signature", publicKey, signature, message],
  ["one bit flipped in signature", publicKey, flipped, message],
  ["random 4627-byte signature", publicKey, random, message],
  ["malformed hint bytes", publicKey, highHint, message],
  ["signature 100 bytes", publicKey, signature.slice(0, 100), message],
  ["signature empty", publicKey, new Uint8Array(0), message],
  ["pubkey 100 bytes", publicKey.slice(0, 100), signature, message],
  ["message changed", publicKey, signature, enc.encode("qorechain-msg-v1|qorechain-diana|exitgov:probX")],
  ["message empty", publicKey, signature, new Uint8Array(0)],
];

for (const [name, pk, sig, msg] of cases) {
  const data = encodeFunctionData({ abi, functionName: "pqcVerify", args: [toHex(pk), toHex(sig), toHex(msg)] });
  try {
    const res = await client.call({ to: PQC_VERIFY, data, gas: 1_000_000n });
    const ret = res.data ?? "0x";
    console.log(`${name.padEnd(32)} ok   returned ${(ret.length - 2) / 2} bytes: ${ret}`);
  } catch (e) {
    const msg2 = (e as Error).message.split("\n").find((l) => /revert|error|execution/i.test(l)) ?? (e as Error).message.split("\n")[0];
    console.log(`${name.padEnd(32)} FAIL ${msg2}`);
  }
}

// Gas: estimate a direct call with the valid inputs.
const gasData = encodeFunctionData({ abi, functionName: "pqcVerify", args: [toHex(publicKey), toHex(signature), toHex(message)] });
const gas = await client.estimateGas({ to: PQC_VERIFY, data: gasData }).catch((e) => `estimate failed: ${(e as Error).message.split("\n")[0]}`);
console.log(`estimateGas for a direct valid call (includes 21,000 base and calldata): ${gas}`);
