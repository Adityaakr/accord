import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PQ_KEYS, pqKeySha256 } from "../src/pq.js";
import { verifyEd25519 } from "../src/verify.js";

// The pins are what the release published, and each is the key its attested pubkey run named by hash.
const f = JSON.parse(readFileSync(new URL("../../../fixtures/releases/accord-v2.testnet/8/pq.json", import.meta.url), "utf8")) as {
  jobs: Record<string, { pq_pubkey: string; pq_pubkey_sha256: string; pq_pubkey_run: { output: Record<string, unknown> }; pubkey_run: { signing_pubkey: string; output: Record<string, unknown> } }>;
};

describe("release 8's pinned ML-DSA-65 keys", () => {
  for (const job of ["sealed_table", "payee", "observer"] as const) {
    it(`${job}: pinned, named by the pubkey run, published under the release's key`, () => {
      const j = f.jobs[job]!;
      expect(PQ_KEYS["accord-v2.testnet"]?.[8]?.[job]).toBe(j.pq_pubkey);
      const key = Uint8Array.from(Buffer.from(j.pq_pubkey, "base64"));
      expect(pqKeySha256(key)).toBe(j.pubkey_run.output.pq_pubkey_sha256);
      expect(verifyEd25519(j.pubkey_run.output, j.pubkey_run.signing_pubkey)).toBe(true);
      expect(verifyEd25519(j.pq_pubkey_run.output, j.pubkey_run.signing_pubkey)).toBe(true);
      expect(j.pq_pubkey_run.output.pq_pubkey).toBe(j.pq_pubkey);
    });
  }
});
