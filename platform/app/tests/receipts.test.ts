// The deal room's Receipts tab: each timeline event links to its own receipt under the base path, and a receipt file
// is checked in the browser with no network (here a real one, built from the SDK's recorded testnet answers).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ReceiptBuilder, jcs, receiptFile, RECEIPT_DOMAINS, type AccordReceipt } from "@accord/sdk";
import { checkReceiptText, entryRef, receiptHref } from "../src/lib/receipts";

const TX = "9xQ3n2vC4mTq8yS1dE7fG5hJ6kL3pR2wX4zA8bN1cV7";
const RID = "4fGh7JkLmN2pQrS5tUvW8xYz1aBcDeF3gH6iJ9kLmNo";

interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }
async function recorded(name: string): Promise<AccordReceipt[]> {
  const f = JSON.parse(readFileSync(new URL(`../../packages/sdk/test/fixtures/receipts/${name}.json`, import.meta.url), "utf8")) as Fixture;
  const call = async <T>(method: string, params: object): Promise<T> => {
    const key = jcs({ method, params });
    if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 120)}`);
    return structuredClone(f.calls[key]) as T;
  };
  const b = new ReceiptBuilder({ network: f.network, call, now: () => f.built_at });
  const out: AccordReceipt[] = [];
  for (const tx of f.txs) out.push(...(await b.forTransaction(f.agreement, tx)));
  return out;
}

describe("receipt links", () => {
  it("reads an activity key and links to the event's receipt under the base path", () => {
    expect(entryRef(`${TX}:${RID}:3`)).toEqual({ tx: TX, receiptId: RID, logIndex: 3 });
    expect(receiptHref("a6.accord-v2.testnet", `${TX}:${RID}:3`))
      .toBe(`/app/api/receipt/a6.accord-v2.testnet/${TX}?receipt=${RID}&log=3&download=1`);
  });
  it("links nothing for a key that is not an event's", () => {
    expect(receiptHref("a6.accord-v2.testnet", "r12")).toBeNull();
    expect(receiptHref("a6.accord-v2.testnet", `${TX}:${RID}`)).toBeNull();
    expect(entryRef(`${TX}:${RID}:x`)).toBeNull();
  });
});

describe("checking a receipt file in the browser", () => {
  it("says plainly when the file is not JSON or holds nothing", () => {
    expect(checkReceiptText("{not json")).toEqual({ ok: false, error: "The file is not JSON." });
    expect(checkReceiptText("[]")).toEqual({ ok: false, error: "The file holds no receipts." });
    const many = checkReceiptText(JSON.stringify(Array.from({ length: 1001 }, () => ({}))));
    expect(many).toMatchObject({ ok: false, error: expect.stringMatching(/1001 receipts in one file, more than 1000/) });
  });
  it("fails a JSON file that is not a receipt, on every domain it names", () => {
    const c = checkReceiptText(JSON.stringify({ hello: "world" }));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.verdicts).toHaveLength(1);
    expect(c.verdicts[0]!.ok).toBe(false);
    expect(c.verdicts[0]!.domains.map((d) => d.name)).toEqual([...RECEIPT_DOMAINS]);
  });
  it("passes a real receipt and a bundle, and fails one with its record changed", async () => {
    const list = await recorded("a13-revoke");
    expect(list.length).toBeGreaterThan(0);
    const single = checkReceiptText(JSON.stringify(list[0]));
    expect(single.ok && single.verdicts[0]!.ok).toBe(true);
    const bundle = checkReceiptText(JSON.stringify(receiptFile([...list, ...list])));
    expect(bundle.ok && bundle.verdicts.length === list.length * 2 && bundle.verdicts.every((v) => v.ok)).toBe(true);
    const forged = structuredClone(list[0]!);
    forged.record.actor.account = "mallory.testnet";
    const bad = checkReceiptText(JSON.stringify(forged));
    expect(bad.ok && bad.verdicts[0]!.ok).toBe(false);
  });
});
