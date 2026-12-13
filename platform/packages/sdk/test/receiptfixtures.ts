// Replays the RPC answers recorded by scripts/record-receipt-fixtures.mjs, so receipts are built and checked with no
// network: a request that was not recorded throws.
import { readFileSync } from "node:fs";
import { ReceiptBuilder, jcs, type AccordReceipt } from "../src/index.js";

export interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }

export function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`./fixtures/receipts/${name}.json`, import.meta.url), "utf8")) as Fixture;
}

export function replayBuilder(f: Fixture): ReceiptBuilder {
  const call = async <T>(method: string, params: object): Promise<T> => {
    const key = jcs({ method, params });
    if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 160)}`);
    return structuredClone(f.calls[key]) as T;
  };
  return new ReceiptBuilder({ network: f.network, call, now: () => f.built_at });
}

/** Every receipt of the fixture's transactions. */
export async function receiptsOf(name: string): Promise<AccordReceipt[]> {
  const f = fixture(name);
  const b = replayBuilder(f);
  const out: AccordReceipt[] = [];
  for (const tx of f.txs) out.push(...(await b.forTransaction(f.agreement, tx)));
  return out;
}
