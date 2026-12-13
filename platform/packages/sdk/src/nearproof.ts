// NEAR light-client checks with no network: an execution outcome's Merkle path to a block's outcome root, that block's
// path to a head's block Merkle root, and the head's approvals by its epoch's block producers. The same rules as
// nearcore's light client (`near-primitives` `merkle`, `views::LightClientBlockView`) and the NEAR light client spec
// (nomicon.io/ChainSpec/LightClient). Pure and browser-safe, so `verifyReceipt` (receipt.ts) runs offline.

import { sha256 } from "@noble/hashes/sha2";
import { ed25519 } from "@noble/curves/ed25519";
import { base58Decode as baseDecode, base58Encode as baseEncode } from "./base58.js";
import { fromBase64 } from "./bytes.js";

/** One step of a Merkle path: the sibling hash and which side it is on. */
export interface MerklePathItem { hash: string; direction: "Left" | "Right" }

export interface ExecutionOutcomeView {
  logs: string[];
  receipt_ids: string[];
  gas_burnt: number | string;
  tokens_burnt: string;
  executor_id: string;
  status: Record<string, unknown> | string;
  metadata?: unknown;
}

/** `ExecutionOutcomeWithIdView`: what `tx` and `EXPERIMENTAL_light_client_proof` return for one outcome. */
export interface OutcomeWithId { id: string; block_hash: string; proof: MerklePathItem[]; outcome: ExecutionOutcomeView }

export interface BlockHeaderInnerLite {
  height: number | string;
  epoch_id: string;
  next_epoch_id: string;
  prev_state_root: string;
  outcome_root: string;
  /** nanoseconds; the RPC gives both `timestamp` (a number, lossy) and `timestamp_nanosec` (a string) */
  timestamp?: number;
  timestamp_nanosec: string;
  next_bp_hash: string;
  block_merkle_root: string;
}

export interface BlockHeaderLite { prev_block_hash: string; inner_rest_hash: string; inner_lite: BlockHeaderInnerLite }

/** `EXPERIMENTAL_light_client_proof`'s result. */
export interface LightClientProof {
  outcome_proof: OutcomeWithId;
  outcome_root_proof: MerklePathItem[];
  block_header_lite: BlockHeaderLite;
  block_proof: MerklePathItem[];
}

/** `next_light_client_block`'s result: a final block's light header and the approvals of the block two after it. */
export interface LightClientBlock extends BlockHeaderLite {
  next_block_inner_hash: string;
  next_bps?: unknown[] | null;
  approvals_after_next: (string | null)[];
}

/** One block producer of an epoch, in the order its approvals are listed (`EXPERIMENTAL_validators_ordered`). */
export interface BlockProducer { account_id: string; public_key: string; stake: string }

/** Most block producers an epoch's approvals are checked against (NEAR epochs have about `100` at most; testnet `20`). */
export const MAX_BLOCK_PRODUCERS = 128;
/** Deepest Merkle path checked (a block Merkle path is about log2 of the height, under `40`). */
export const MAX_MERKLE_DEPTH = 64;

const enc = new TextEncoder();

function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
}

function u64(v: number | string | bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
  return b;
}

function u128(v: string | bigint): Uint8Array {
  const b = new Uint8Array(16);
  let x = BigInt(v);
  for (let i = 0; i < 16; i++) { b[i] = Number(x & 0xffn); x >>= 8n; }
  return b;
}

function str(s: string): Uint8Array {
  const b = enc.encode(s);
  return cat(u32(b.length), b);
}

/** A base58 CryptoHash as its 32 bytes; throws on anything else. */
export function hash32(b58: string): Uint8Array {
  const b = baseDecode(b58);
  if (b.length !== 32) throw new Error(`not a 32-byte hash: ${b58}`);
  return b;
}

/** `PartialExecutionStatus`: Unknown 0, Failure 1 (its detail is not hashed), SuccessValue 2, SuccessReceiptId 3. */
function statusBytes(s: ExecutionOutcomeView["status"]): Uint8Array {
  if (typeof s === "string") return Uint8Array.of(s === "Unknown" ? 0 : 1);
  if ("SuccessValue" in s) {
    const v = fromBase64(String(s.SuccessValue ?? ""));
    return cat(Uint8Array.of(2), u32(v.length), v);
  }
  if ("SuccessReceiptId" in s) return cat(Uint8Array.of(3), hash32(String(s.SuccessReceiptId)));
  if ("Failure" in s) return Uint8Array.of(1);
  return Uint8Array.of(0);
}

/**
 * The hash an outcome contributes to its shard's outcome root: sha256(borsh([id, sha256(borsh(partial outcome)),
 * sha256(log) for each log])). The logs are hashed in, so a proven outcome proves its NEP-297 event lines.
 */
export function outcomeHash(o: Pick<OutcomeWithId, "id" | "outcome">): Uint8Array {
  const oc = o.outcome;
  const partial = cat(
    u32(oc.receipt_ids.length), ...oc.receipt_ids.map(hash32), u64(oc.gas_burnt), u128(oc.tokens_burnt),
    str(oc.executor_id), statusBytes(oc.status),
  );
  const hashes = [hash32(o.id), sha256(partial), ...oc.logs.map((l) => sha256(enc.encode(l)))];
  return sha256(cat(u32(hashes.length), ...hashes));
}

/** The root a Merkle path leads to from `leaf`. */
export function merkleRoot(leaf: Uint8Array, path: MerklePathItem[]): Uint8Array {
  let node = leaf;
  for (const p of path) node = p.direction === "Left" ? sha256(cat(hash32(p.hash), node)) : sha256(cat(node, hash32(p.hash)));
  return node;
}

function innerLiteBytes(l: BlockHeaderInnerLite): Uint8Array {
  return cat(
    u64(l.height), hash32(l.epoch_id), hash32(l.next_epoch_id), hash32(l.prev_state_root), hash32(l.outcome_root),
    u64(l.timestamp_nanosec ?? l.timestamp ?? 0), hash32(l.next_bp_hash), hash32(l.block_merkle_root),
  );
}

/** A block's hash from its light header: sha256(sha256(sha256(borsh(inner_lite)) ‖ inner_rest_hash) ‖ prev_block_hash). */
export function blockHash(h: BlockHeaderLite): Uint8Array {
  const inner = sha256(cat(sha256(innerLiteBytes(h.inner_lite)), hash32(h.inner_rest_hash)));
  return sha256(cat(inner, hash32(h.prev_block_hash)));
}

export const b58 = (bytes: Uint8Array): string => baseEncode(bytes);

export type ProofCheck = { ok: true; block: string; height: number; timestampNs: string } | { ok: false; why: string };

/**
 * One light-client proof against a head: the outcome's path to its block's outcome root, and that block's path to the
 * head's block Merkle root. The head must be a later block (a block's Merkle root covers the blocks before it).
 */
export function checkOutcomeProof(p: LightClientProof, head: BlockHeaderLite): ProofCheck {
  try {
    if ([p.outcome_proof.proof, p.outcome_root_proof, p.block_proof].some((x) => x.length > MAX_MERKLE_DEPTH)) return { ok: false, why: `a Merkle path is deeper than ${MAX_MERKLE_DEPTH}` };
    const shardRoot = merkleRoot(outcomeHash(p.outcome_proof), p.outcome_proof.proof);
    const blockOutcomeRoot = merkleRoot(sha256(shardRoot), p.outcome_root_proof);
    if (b58(blockOutcomeRoot) !== p.block_header_lite.inner_lite.outcome_root) return { ok: false, why: `outcome ${p.outcome_proof.id} does not lead to the block's outcome root` };
    const block = b58(blockHash(p.block_header_lite));
    if (block !== p.outcome_proof.block_hash) return { ok: false, why: `the proof's header is not block ${p.outcome_proof.block_hash}` };
    if (BigInt(p.block_header_lite.inner_lite.height) >= BigInt(head.inner_lite.height)) return { ok: false, why: "the head is not after the outcome's block" };
    if (b58(merkleRoot(hash32(block), p.block_proof)) !== head.inner_lite.block_merkle_root) return { ok: false, why: `block ${block} is not under the head's block Merkle root` };
    return { ok: true, block, height: Number(p.block_header_lite.inner_lite.height), timestampNs: String(p.block_header_lite.inner_lite.timestamp_nanosec) };
  } catch (e) {
    return { ok: false, why: `malformed proof: ${(e as Error).message}` };
  }
}

export interface ApprovalCheck { ok: boolean; signed: number; producers: number; invalid: number; stakeSigned: bigint; stakeTotal: bigint; why?: string }

/**
 * The head's finality: the approvals in `approvals_after_next` (of the block two after the head) are ed25519
 * signatures by the epoch's block producers, in order, over borsh(ApprovalInner::Endorsement(next_block_hash)) ‖
 * u64le(height + 2). `ok` when valid approvals carry more than two thirds of the producers' stake and none is invalid.
 * Who the producers are is what the caller trusts: they are as named in the receipt unless pinned.
 */
export function checkApprovals(head: LightClientBlock, producers: BlockProducer[]): ApprovalCheck {
  const fail = (why: string): ApprovalCheck => ({ ok: false, signed: 0, producers: producers.length, invalid: 0, stakeSigned: 0n, stakeTotal: 0n, why });
  try {
    if (producers.length === 0) return fail("no block producers");
    if (producers.length > MAX_BLOCK_PRODUCERS) return fail(`${producers.length} block producers, more than ${MAX_BLOCK_PRODUCERS}`);
    if (head.approvals_after_next.length !== producers.length) return fail(`${head.approvals_after_next.length} approvals for ${producers.length} producers`);
    const current = blockHash(head);
    const next = sha256(cat(hash32(head.next_block_inner_hash), current));
    const message = cat(Uint8Array.of(0), next, u64(BigInt(head.inner_lite.height) + 2n));
    let stakeTotal = 0n, stakeSigned = 0n, signed = 0, invalid = 0;
    producers.forEach((p, i) => {
      const stake = BigInt(p.stake);
      stakeTotal += stake;
      const a = head.approvals_after_next[i];
      if (!a) return;
      const sig = baseDecode(a.replace(/^ed25519:/, ""));
      const key = baseDecode(p.public_key.replace(/^ed25519:/, ""));
      let good = false;
      try { good = a.startsWith("ed25519:") && p.public_key.startsWith("ed25519:") && ed25519.verify(sig, message, key); } catch { good = false; }
      if (good) { signed++; stakeSigned += stake; } else invalid++;
    });
    const ok = invalid === 0 && stakeSigned * 3n > stakeTotal * 2n;
    return { ok, signed, producers: producers.length, invalid, stakeSigned, stakeTotal, why: ok ? undefined : invalid ? `${invalid} approval(s) do not verify` : "approvals carry two thirds of the stake or less" };
  } catch (e) {
    return fail(`malformed head or producers: ${(e as Error).message}`);
  }
}

/** sha256 over the producers as listed (account, key, stake), hex: what a user pins to trust a producer set. */
export function producersHash(producers: BlockProducer[]): string {
  const parts = producers.flatMap((p) => [str(p.account_id), str(p.public_key), str(p.stake)]);
  return [...sha256(cat(u32(producers.length), ...parts))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
