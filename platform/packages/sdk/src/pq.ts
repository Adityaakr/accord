// Release 8's post-quantum co-signature: the Sealed Table's and the Payee's outputs carry `sig_pq`, an ML-DSA-65
// (FIPS 204, empty context) signature over JCS(output without `sig` and `sig_pq`), under the ed25519 `sig` that the
// contract checks. Each job's ML-DSA-65 key comes from its own protected seed inside the enclave.
//
// Where the key comes from matters: a key read from the output being checked proves nothing. The reader's pin is
// PQ_KEYS below, compiled into this SDK from each release's `pq_pubkey` runs; every pinned key must also hash to the
// `pq_pubkey_sha256` the release's attested `pubkey` run named (fixtures/releases/<n>/pq.json records both runs).

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa";
import { jcs, sha256Hex } from "./hash.js";
import { PINNED_PQ_KEYS } from "./pq-keys.js";

export const PQ_PUBKEY_BYTES = 1952;
export const PQ_SIGNATURE_BYTES = 3309;

export type PqJob = "sealed_table" | "payee" | "observer";

/**
 * ML-DSA-65 public keys (base64) per factory and release, as each job's `pq_pubkey` run published them
 * (fixtures/releases/<factory>/<n>/pq.json). A release before 8 has none; a release not listed here reads `sig_pq`
 * as not checked.
 */
export const PQ_KEYS: Record<string, Record<number, Partial<Record<PqJob, string>>>> = PINNED_PQ_KEYS;

const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The bytes `sig_pq` signs. */
export function pqSignedBytes(output: Record<string, unknown>): Uint8Array {
  const { sig: _sig, sig_pq: _pq, ...rest } = output;
  return new TextEncoder().encode(jcs(rest));
}

/** sha256 hex of a public key, as outputs name it in `pq_pubkey_sha256`. */
export function pqKeySha256(key: Uint8Array): string {
  return sha256Hex(key);
}

/** `sig_pq` verifies under `key`, and the output names that key by hash. */
export function verifyPq(output: Record<string, unknown>, key: Uint8Array): boolean {
  if (typeof output.sig_pq !== "string" || key.length !== PQ_PUBKEY_BYTES) return false;
  if (output.pq_pubkey_sha256 !== pqKeySha256(key)) return false;
  try {
    const sig = fromB64(output.sig_pq);
    return sig.length === PQ_SIGNATURE_BYTES && ml_dsa65.verify(key, pqSignedBytes(output), sig);
  } catch {
    return false;
  }
}

/** The pinned key for a job of a release, if this SDK carries one. */
export function pinnedPqKey(factory: string, release: number, job: PqJob, pins = PQ_KEYS): Uint8Array | null {
  const b64 = pins[factory]?.[release]?.[job];
  return b64 ? fromB64(b64) : null;
}

export interface PqCheck { status: "ok" | "fail" | "absent" | "unpinned"; detail: string }

/**
 * The `sig_pq` line for one signed output. `absent`: the output carries no co-signature (releases before 8, and
 * observations, which are ed25519 only). `unpinned`: it carries one, but this SDK pins no key for that release, so
 * it is not checked (checking it under a key named only by the output itself would prove nothing).
 */
export function pqCheck(output: Record<string, unknown>, factory: string, release: number, job: PqJob, pins = PQ_KEYS): PqCheck {
  if (output.sig_pq === undefined) return { status: "absent", detail: "no ML-DSA-65 co-signature" };
  const key = pinnedPqKey(factory, release, job, pins);
  if (!key) return { status: "unpinned", detail: `ML-DSA-65 co-signature present, not checked (this SDK pins no ${job} key for release ${release})` };
  if (output.pq_pubkey_sha256 !== pqKeySha256(key)) return { status: "fail", detail: "ML-DSA-65 key named in the output is not the pinned key" };
  return verifyPq(output, key)
    ? { status: "ok", detail: "ML-DSA-65 co-signature verifies under the pinned key" }
    : { status: "fail", detail: "ML-DSA-65 co-signature does not verify under the pinned key" };
}
