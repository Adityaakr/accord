// EIP-191 (`personal_sign`) recovery, as the Sealed Table does it for NEAR AI's per-response signatures
// (jobs/sealed-table/src/nearai.rs `recover_eip191`): keccak256("\x19Ethereum Signed Message:\n" ‖ len ‖ text), the
// secp256k1 key recovered from the 65-byte signature (r ‖ s ‖ v, v 27/28 or 0/1, high s normalised), and its
// address (the last 20 bytes of keccak256 of the uncompressed key). Browser-safe.

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

/** The lowercase 0x address that signed `text`, or null when the signature does not recover. */
export function recoverEip191(text: string, signatureHex: string): string | null {
  try {
    const sig = hexToBytes(signatureHex.replace(/^0x/i, ""));
    if (sig.length !== 65) return null;
    const msg = utf8ToBytes(text);
    const digest = keccak_256(new Uint8Array([...utf8ToBytes(`\x19Ethereum Signed Message:\n${msg.length}`), ...msg]));
    const v = sig[64]! >= 27 ? sig[64]! - 27 : sig[64]!;
    if (v > 3) return null;
    let s = secp256k1.Signature.fromCompact(sig.slice(0, 64)).addRecoveryBit(v);
    if (s.hasHighS()) s = s.normalizeS().addRecoveryBit(v ^ 1);
    const point = s.recoverPublicKey(digest).toRawBytes(false);
    return `0x${bytesToHex(keccak_256(point.slice(1)).slice(12))}`;
  } catch {
    return null;
  }
}

/** One model response the Sealed Table recorded: NEAR AI signed `"<model>:<request_hash>:<response_hash>"`. */
export interface ResponseRecord { chat_id?: string; request_hash: string; response_hash: string; signature: string; signer: string }

/** The text NEAR AI's TEE signs for one completion. */
export const responseText = (model: string, r: Pick<ResponseRecord, "request_hash" | "response_hash">) => `${model}:${r.request_hash}:${r.response_hash}`;

export interface ResponseCheck { ok: boolean; recovered: (string | null)[]; why?: string }

/**
 * Recovers every response's signer from its signature over the text NEAR AI signs, and requires it to equal the
 * signer the enclave recorded and to be one of `verified` (the model keys whose attestation the enclave verified).
 */
export function checkResponses(model: string, responses: ResponseRecord[], verified: string[]): ResponseCheck {
  const allowed = new Set(verified.map((a) => a.toLowerCase()));
  const recovered = responses.map((r) => recoverEip191(responseText(model, r), r.signature));
  const bad = responses.findIndex((r, i) => recovered[i] === null || recovered[i] !== r.signer.toLowerCase());
  if (bad >= 0) return { ok: false, recovered, why: `response ${bad + 1}: ${recovered[bad] === null ? "signature does not recover" : `recovers to ${recovered[bad]}, not the recorded ${responses[bad]!.signer}`}` };
  const stranger = recovered.findIndex((a) => !allowed.has(a!));
  if (stranger >= 0) return { ok: false, recovered, why: `response ${stranger + 1} was signed by ${recovered[stranger]}, not a model key the enclave verified` };
  return { ok: true, recovered };
}
