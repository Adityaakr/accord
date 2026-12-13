// The receipt log's sealing key (receiptlog.ts): an ed25519 key in NEAR's `ed25519:<base58>` form, the same form every
// Accord key in `.env` takes. Kept apart from the verifier so `receiptlog.ts` stays browser-safe (no near-api-js).

import { KeyPair, type KeyPairString } from "near-api-js";
import type { ReceiptKey } from "./receiptlog.js";

export function receiptKey(secret: string): ReceiptKey {
  const kp = KeyPair.fromString(secret.trim() as KeyPairString);
  if (!kp.getPublicKey().toString().startsWith("ed25519:")) throw new Error("a receipt key is an ed25519 key");
  return { publicKey: kp.getPublicKey().toString(), sign: (m) => kp.sign(m).signature };
}
