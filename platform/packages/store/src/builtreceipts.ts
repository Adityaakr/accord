// Built `accord.receipt.v1` files, kept so a receipt is built once (app/src/server/receiptroute.ts). A receipt proves
// an event in a final block against a head that is final too: rebuilding it later would only reach a newer head,
// which proves the event no better. So a built receipt never changes and the row is write-once; a second build of
// the same key changes nothing. Postgres only: the local JSON store would rewrite about 25 KB per event on every
// write, so without DATABASE_URL `get` finds nothing and `put` keeps nothing (the app's in-memory cache still
// serves). The text is kept exactly as built; whoever reads it checks it like any other receipt.

import type pg from "pg";

export const BUILT_RECEIPT_SCHEMA = `
create table if not exists built_receipts (key text primary key check (length(key) <= 400), agreement text not null check (length(agreement) <= 64),
  tx text not null check (length(tx) <= 64), receipts text not null, built_at timestamptz not null default now());
create index if not exists built_receipts_agreement on built_receipts (agreement);
`;

interface Backend {
  db(): Promise<pg.Pool | null>;
}

export function builtReceiptStore(b: Backend) {
  return {
    /** Whether receipts are kept at all (Postgres configured). */
    async durable(): Promise<boolean> {
      return (await b.db()) !== null;
    },
    /** The receipts' JSON text kept under `key`, or null. */
    async get(key: string): Promise<string | null> {
      const p = await b.db();
      if (!p) return null;
      const r = await p.query("select receipts from built_receipts where key = $1", [key]);
      return (r.rows[0] as { receipts: string } | undefined)?.receipts ?? null;
    },
    /** Keeps the receipts' JSON text under `key` unless the key is already there; never overwrites. */
    async put(key: string, agreement: string, tx: string, receipts: string): Promise<void> {
      const p = await b.db();
      if (!p) return;
      await p.query("insert into built_receipts (key, agreement, tx, receipts) values ($1, $2, $3, $4) on conflict (key) do nothing", [key, agreement, tx, receipts]);
    },
  };
}

export type BuiltReceiptStore = ReturnType<typeof builtReceiptStore>;
