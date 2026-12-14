// Built receipts (src/builtreceipts.ts) are write-once by key and returned as the exact text kept; without Postgres
// nothing is kept. The Postgres half runs against a stand-in pool that answers the store's two statements, and
// against a real database when ACCORD_TEST_DATABASE_URL is set.
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { BUILT_RECEIPT_SCHEMA, builtReceiptStore } from "../src/builtreceipts.js";

/** A pool that keeps rows in a map and answers the insert-unless-there and the select by key. */
function standIn() {
  const rows = new Map<string, { agreement: string; tx: string; receipts: string }>();
  const pool = {
    async query(sql: string, args: string[]) {
      if (/^insert into built_receipts/.test(sql)) {
        const [key, agreement, tx, receipts] = args as [string, string, string, string];
        if (rows.has(key)) return { rowCount: 0, rows: [] };
        rows.set(key, { agreement, tx, receipts });
        return { rowCount: 1, rows: [] };
      }
      if (/^select receipts from built_receipts where key = \$1$/.test(sql)) {
        const r = rows.get(args[0]!);
        return { rowCount: r ? 1 : 0, rows: r ? [{ receipts: r.receipts }] : [] };
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  };
  return { rows, pool: pool as unknown as pg.Pool };
}

describe("built receipts", () => {
  it("keeps the first text under a key, never overwrites it, and returns it byte for byte", async () => {
    const { rows, pool } = standIn();
    const s = builtReceiptStore({ db: async () => pool });
    expect(await s.durable()).toBe(true);
    const text = '{"schema":"accord.receipts.v1","receipts":[{"binding_hash":"sha256:ab"}]}';
    await s.put("testnet|a1.accord-v2.testnet|TX1||", "a1.accord-v2.testnet", "TX1", text);
    await s.put("testnet|a1.accord-v2.testnet|TX1||", "a1.accord-v2.testnet", "TX1", "[]");
    expect(rows.size).toBe(1);
    expect(await s.get("testnet|a1.accord-v2.testnet|TX1||")).toBe(text);
    expect(await s.get("testnet|a1.accord-v2.testnet|TX2||")).toBeNull();
  });

  it("keeps nothing and finds nothing without Postgres", async () => {
    const s = builtReceiptStore({ db: async () => null });
    expect(await s.durable()).toBe(false);
    await s.put("k", "a1.accord-v2.testnet", "TX1", "[]");
    expect(await s.get("k")).toBeNull();
  });

  it("creates its table with a bounded key", () => {
    expect(BUILT_RECEIPT_SCHEMA).toMatch(/create table if not exists built_receipts \(key text primary key check \(length\(key\) <= 400\)/);
  });
});

describe.skipIf(!process.env.ACCORD_TEST_DATABASE_URL)("built receipts (Postgres)", () => {
  it("is write-once in a real database", async () => {
    const { default: pgm } = await import("pg");
    const pool = new pgm.Pool({ connectionString: process.env.ACCORD_TEST_DATABASE_URL, max: 1 });
    try {
      await pool.query(BUILT_RECEIPT_SCHEMA);
      const s = builtReceiptStore({ db: async () => pool });
      const key = `test|${Date.now()}|${Math.random()}`;
      await s.put(key, "a1.accord-v2.testnet", "TX1", "first");
      await s.put(key, "a1.accord-v2.testnet", "TX1", "second");
      expect(await s.get(key)).toBe("first");
      await pool.query("delete from built_receipts where key = $1", [key]);
    } finally {
      await pool.end();
    }
  });
});
