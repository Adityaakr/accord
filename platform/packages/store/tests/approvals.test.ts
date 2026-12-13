// Preflight approvals are append-only and keep the signer's key: a re-approval adds a row, the same signature twice is
// one row, and rows written before the key was kept read back with `public_key: null`. On the JSON-file backend, and
// on Postgres when ACCORD_TEST_DATABASE_URL is set.
import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "accord-approvals-"));
const file = path.join(dir, "store.json");
const FIELDS = ["agreement", "recipient", "buyer", "public_key", "signature", "approved_at"];

for (const backend of ["file", ...(process.env.ACCORD_TEST_DATABASE_URL ? ["postgres"] : [])] as const) {
  describe(`preflight approvals (${backend})`, () => {
    let s: typeof import("../src/index.js");
    const run = Math.random().toString(36).slice(2, 8);
    const agreement = `a1-${run}.accord-v2.testnet`;
    const base = { agreement, recipient: `r-${run}.testnet`, buyer: `buyer-${run}.testnet`, public_key: "ed25519:Key1" };

    beforeAll(async () => {
      process.env.ACCORD_STORE_FILE = file;
      if (backend === "postgres") process.env.DATABASE_URL = process.env.ACCORD_TEST_DATABASE_URL;
      else delete process.env.DATABASE_URL;
      const { vi } = await import("vitest");
      vi.resetModules();
      s = await import("../src/index.js");
    });

    it("keeps the signer's key and returns exactly the agreed fields", async () => {
      await s.saveApproval({ ...base, signature: "sig-1" });
      const rows = await s.approvals(agreement);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]!)).toEqual(FIELDS);
      expect(rows[0]).toMatchObject({ ...base, signature: "sig-1" });
      expect(typeof rows[0]!.approved_at).toBe("string");
      expect(Number.isNaN(Date.parse(rows[0]!.approved_at))).toBe(false);
    });

    it("adds a re-approval as a new row and never overwrites the first", async () => {
      await s.saveApproval({ ...base, public_key: "ed25519:Key2", signature: "sig-2" });
      const rows = await s.approvals(agreement);
      expect(rows.map((r) => [r.signature, r.public_key])).toEqual([["sig-1", "ed25519:Key1"], ["sig-2", "ed25519:Key2"]]);
    });

    it("stores the same signature once", async () => {
      await s.saveApproval({ ...base, signature: "sig-1" });
      expect((await s.approvals(agreement)).filter((r) => r.signature === "sig-1")).toHaveLength(1);
    });

    it("reads only the asked agreement", async () => {
      expect(await s.approvals(`other-${run}.testnet`)).toEqual([]);
    });
  });
}

describe("preflight approvals written before the key was kept (file)", () => {
  it("read back with public_key null", async () => {
    const legacyFile = path.join(dir, "legacy.json");
    writeFileSync(legacyFile, JSON.stringify({ approvals: [{ agreement: "old.testnet", recipient: "r.testnet", buyer: "b.testnet", signature: "s0", approved_at: "2026-11-10T00:00:00.000Z" }] }));
    process.env.ACCORD_STORE_FILE = legacyFile;
    delete process.env.DATABASE_URL;
    const { vi } = await import("vitest");
    vi.resetModules();
    const s = await import("../src/index.js");
    expect(await s.approvals("old.testnet")).toEqual([
      { agreement: "old.testnet", recipient: "r.testnet", buyer: "b.testnet", public_key: null, signature: "s0", approved_at: "2026-11-10T00:00:00.000Z" },
    ]);
    // a new approval is appended next to it
    await s.saveApproval({ agreement: "old.testnet", recipient: "r.testnet", buyer: "b.testnet", public_key: "ed25519:K", signature: "s1" });
    const stored = JSON.parse(readFileSync(legacyFile, "utf8")) as { approvals: unknown[] };
    expect(stored.approvals).toHaveLength(2);
  });
});
