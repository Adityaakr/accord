// Evidence files are write-once by sha256: the first put is new, a repeat is existing and changes nothing, and get
// returns the exact bytes. File backend (no Postgres).
import { describe, expect, it } from "vitest";
import { evidenceStore, type EvidenceTables } from "../src/evidence.js";

const mem = () => {
  const d: EvidenceTables = {};
  return { d, s: evidenceStore({ db: async () => null, read: () => d, mutate: (f) => f(d) }) };
};
const hex = (n: number) => n.toString(16).padStart(64, "0");

describe("evidence files", () => {
  it("stores once, never overwrites, and returns the exact bytes", async () => {
    const { d, s } = mem();
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const row = { sha256: hex(1), bytes, agreement: "a1.accord-v2.testnet", request_nonce: hex(2), signer: "ed25519:abc" };
    expect(await s.put(row)).toBe("new");
    expect(await s.put({ ...row, bytes: new Uint8Array([9]), agreement: "other.testnet" })).toBe("existing");
    expect(d.evidenceFiles).toHaveLength(1);
    expect(d.evidenceFiles![0]).toMatchObject({ agreement: "a1.accord-v2.testnet", size: 5 });
    expect(Array.from((await s.get(hex(1)))!)).toEqual([0, 1, 2, 250, 255]);
    expect(await s.get(hex(3))).toBeNull();
  });
});
