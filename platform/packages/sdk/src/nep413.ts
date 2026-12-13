// NEP-413 signed messages, checked without a wallet and without the network: the digest is
// sha256(u32le(2^31 + 413) ‖ borsh{ message, nonce[32], recipient, callbackUrl: None }) and the signature is ed25519
// over it. Browser-safe. The app checks approvals the same way (app/src/server/implicit.ts).

import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { utf8ToBytes } from "@noble/hashes/utils";
import { baseDecode } from "near-api-js";

function borshString(s: string): Uint8Array {
  const b = utf8ToBytes(s);
  const out = new Uint8Array(4 + b.length);
  new DataView(out.buffer).setUint32(0, b.length, true);
  out.set(b, 4);
  return out;
}

export function nep413Digest(message: string, recipient: string, nonce: Uint8Array): Uint8Array {
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, 2 ** 31 + 413, true);
  const parts = [prefix, borshString(message), nonce, borshString(recipient), Uint8Array.of(0)];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { all.set(p, i); i += p.length; }
  return sha256(all);
}

/** True when `signature` is the ed25519 key's NEP-413 signature over `message` for `recipient` with `nonce`. */
export function verifyNep413(publicKey: string, message: string, recipient: string, nonce: Uint8Array, signature: Uint8Array): boolean {
  if (!publicKey.startsWith("ed25519:") || signature.length !== 64) return false;
  try {
    return ed25519.verify(signature, nep413Digest(message, recipient, nonce), baseDecode(publicKey.slice(8)));
  } catch {
    return false;
  }
}

/** The message a buyer signs to approve a warned recipient for its agent (nonce sha256(message), recipient the agreement). */
export const preflightApprovalMessage = (agreement: string, recipient: string) => `accord:preflight:v1:${agreement}:${recipient}`;
