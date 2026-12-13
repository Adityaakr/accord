import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pqCheck, pqKeySha256, verifyPq } from "../src/pq.js";
import { verifyEd25519 } from "../src/verify.js";

// Written by accord-jobkit's `the_cross_implementation_vector_is_current` (RustCrypto ml-dsa inside the enclave
// build); checked here with @noble/post-quantum, so the two implementations agree on FIPS 204 and on the signed bytes.
const vector = JSON.parse(readFileSync(new URL("../../../fixtures/jobs/pq/vector.json", import.meta.url), "utf8")) as {
  pq_pubkey: string; signing_pubkey: string; output: Record<string, unknown>; pq_key_output: Record<string, unknown>;
};
const key = Uint8Array.from(Buffer.from(vector.pq_pubkey, "base64"));
const pins = { "accord-v2.testnet": { 8: { payee: vector.pq_pubkey } } };

describe("ML-DSA-65 co-signature", () => {
  it("verifies the enclave build's signature with another implementation", () => {
    expect(verifyPq(vector.output, key)).toBe(true);
    expect(verifyEd25519(vector.output, vector.signing_pubkey)).toBe(true);
    expect(pqKeySha256(key)).toBe(vector.output.pq_pubkey_sha256);
  });

  it("refuses a changed output, a moved signature and another key", () => {
    expect(verifyPq({ ...vector.output, rating: "block" }, key)).toBe(false);
    expect(verifyPq({ ...vector.output, n: 1, rating: "allow", agreement: "a2.accord-v2.testnet" }, key)).toBe(false);
    const other = Uint8Array.from(key);
    other[10]! ^= 1;
    expect(verifyPq(vector.output, other)).toBe(false);
    expect(verifyPq({ ...vector.output, pq_pubkey_sha256: pqKeySha256(other) }, other)).toBe(false);
  });

  it("checks only under a key the reader pins", () => {
    expect(pqCheck(vector.output, "accord-v2.testnet", 8, "payee", pins).status).toBe("ok");
    expect(pqCheck(vector.output, "accord-v2.testnet", 8, "sealed_table", pins).status).toBe("unpinned");
    expect(pqCheck(vector.output, "accord-v2.testnet", 9, "payee", pins).status).toBe("unpinned");
    expect(pqCheck({ ...vector.output, n: 2 }, "accord-v2.testnet", 8, "payee", pins).status).toBe("fail");
    const { sig_pq: _s, ...plain } = vector.output;
    expect(pqCheck(plain, "accord-v2.testnet", 8, "payee", pins).status).toBe("absent");
  });

  it("reads the pq_pubkey output: the whole key under the job's ed25519 key", () => {
    expect(verifyEd25519(vector.pq_key_output, vector.signing_pubkey)).toBe(true);
    expect(vector.pq_key_output.pq_pubkey).toBe(vector.pq_pubkey);
    expect(vector.pq_key_output.pq_pubkey_sha256).toBe(pqKeySha256(key));
  });
});
