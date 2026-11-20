import { pair } from "./hashing.js";
import { ZERO32 } from "./types.js";
import type { Address, Hex } from "./types.js";

const DEPTH = 160;

/**
 * Sparse Merkle tree of depth 160 keyed by address, with H(0, 0) = 0. Internal nodes are
 * cached, so an update or a proof touches 160 nodes.
 */
export class SparseMerkleTree {
  private nodes = new Map<string, Hex>();

  private get(level: number, prefix: bigint): Hex {
    return this.nodes.get(`${level}:${prefix}`) ?? ZERO32;
  }

  private put(level: number, prefix: bigint, value: Hex) {
    const k = `${level}:${prefix}`;
    if (BigInt(value) === 0n) this.nodes.delete(k);
    else this.nodes.set(k, value);
  }

  set(account: Address, leaf: Hex) {
    const key = BigInt(account);
    this.put(0, key, leaf);
    for (let l = 1; l <= DEPTH; l++) {
      const p = key >> BigInt(l);
      this.put(l, p, pair(this.get(l - 1, p << 1n), this.get(l - 1, (p << 1n) | 1n)));
    }
  }

  root(): Hex {
    return this.get(DEPTH, 0n);
  }

  siblings(account: Address): Hex[] {
    const key = BigInt(account);
    return Array.from({ length: DEPTH }, (_, l) => this.get(l, (key >> BigInt(l)) ^ 1n));
  }

  clone(): SparseMerkleTree {
    const t = new SparseMerkleTree();
    t.nodes = new Map(this.nodes);
    return t;
  }
}
