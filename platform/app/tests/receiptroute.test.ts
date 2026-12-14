// /api/receipt/<agreement>/<tx>: malformed input is a 400 before any RPC call, a transaction with no Accord event of
// the agreement is a 404, a busy RPC a 503 with Retry-After; one event is one receipt, several a bundle; ?download=1
// names the file; built receipts are cached per (agreement, tx, receipt, log), for a while and up to a cap, and for
// good in a durable store when there is one; one build per key at a time.
import { describe, expect, it } from "vitest";
import { RpcUnavailableError, type AccordReceipt } from "@accord/sdk";
import { ReceiptCache, receiptFileName, receiptResponse, type BuildReceipts, type DurableReceipts } from "../src/server/receiptroute";

const TX = "9xQ3n2vC4mTq8yS1dE7fG5hJ6kL3pR2wX4zA8bN1cV7";
const RID = "4fGh7JkLmN2pQrS5tUvW8xYz1aBcDeF3gH6iJ9kLmNo";
const AG = "a6.accord-v2.testnet";
const never: BuildReceipts = async () => { throw new Error("the RPC must not be called"); };
const fake = (event: string, logIndex = 0): AccordReceipt =>
  ({ schema: "accord.receipt.v1", record: { event, chain: { tx_hash: TX, receipt_id: RID, log_index: logIndex } }, binding_hash: `sha256:${event}` }) as unknown as AccordReceipt;

describe("/api/receipt/<agreement>/<tx>", () => {
  it("400s malformed input before any RPC call", async () => {
    const cases = [
      { agreement: "Bad..id", tx: TX },
      { agreement: AG, tx: "short" },
      { agreement: AG, tx: `${TX}0l` },
      { agreement: AG, tx: TX, receipt: RID },
      { agreement: AG, tx: TX, log: "0" },
      { agreement: AG, tx: TX, receipt: "nope", log: "0" },
      { agreement: AG, tx: TX, receipt: RID, log: "-1" },
      { agreement: AG, tx: TX, receipt: RID, log: "x" },
    ];
    for (const q of cases) {
      const r = await receiptResponse(q, never);
      expect(r.status, JSON.stringify(q)).toBe(400);
      expect(((await r.json()) as { error: string }).error).toBeTruthy();
    }
  });

  it("404s a transaction with no Accord event of the agreement, and an unknown transaction", async () => {
    expect((await receiptResponse({ agreement: AG, tx: TX }, async () => [])).status).toBe(404);
    const unknown = await receiptResponse({ agreement: AG, tx: TX }, async () => { throw new Error("Transaction 9xQ doesn't exist"); });
    expect(unknown.status).toBe(404);
  });

  it("503s with Retry-After when the RPC is busy", async () => {
    const busy = () => new RpcUnavailableError("EXPERIMENTAL_tx_status", true, 5, { url: "https://archival-rpc.testnet.fastnear.com", error: Object.assign(new Error("Rate limits exceeded"), { cause: 429 }) });
    const r = await receiptResponse({ agreement: AG, tx: TX }, async () => { throw busy(); });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
  });

  it("answers one receipt as itself and several as a bundle, and passes the event to pick", async () => {
    let seen: unknown;
    const one = await receiptResponse({ agreement: AG, tx: TX, receipt: RID, log: "2" }, async (_a, _t, only) => { seen = only; return [fake("payment_sent", 2)]; });
    expect(one.status).toBe(200);
    expect(seen).toEqual({ receiptId: RID, logIndex: 2 });
    expect(((await one.json()) as { schema: string }).schema).toBe("accord.receipt.v1");
    expect(one.headers.get("content-disposition")).toBeNull();
    const many = await receiptResponse({ agreement: AG, tx: TX }, async (_a, _t, only) => { expect(only).toBeUndefined(); return [fake("funded"), fake("item_reserved", 1)]; });
    const body = (await many.json()) as { schema: string; receipts: unknown[] };
    expect(body.schema).toBe("accord.receipts.v1");
    expect(body.receipts).toHaveLength(2);
  });

  it("names the download after the agreement, the event and the transaction", async () => {
    const r = await receiptResponse({ agreement: AG, tx: TX, receipt: RID, log: "0", download: "1" }, async () => [fake("act_refused")]);
    expect(r.headers.get("content-disposition")).toBe(`attachment; filename="${AG}-act_refused-${TX.slice(0, 8)}.receipt.json"`);
    expect(receiptFileName(AG, TX, [fake("funded"), fake("item_reserved")])).toBe(`${AG}-events-${TX.slice(0, 8)}.receipt.json`);
  });

  it("builds once per key while cached, and not an empty answer", async () => {
    const cache = new ReceiptCache();
    let calls = 0;
    const build: BuildReceipts = async () => { calls += 1; return [fake("funded")]; };
    await receiptResponse({ agreement: AG, tx: TX }, build, cache);
    await receiptResponse({ agreement: AG, tx: TX }, build, cache);
    expect(calls).toBe(1);
    // one event of a transaction whose receipts are kept is picked from them
    const one = await receiptResponse({ agreement: AG, tx: TX, receipt: RID, log: "0" }, build, cache);
    expect(one.status).toBe(200);
    expect(calls).toBe(1);
    // an event the kept receipts do not hold is built
    await receiptResponse({ agreement: AG, tx: TX, receipt: RID, log: "3" }, build, cache);
    expect(calls).toBe(2);
    let empty = 0;
    await receiptResponse({ agreement: AG, tx: TX.replace("9", "8") }, async () => { empty += 1; return []; }, cache);
    await receiptResponse({ agreement: AG, tx: TX.replace("9", "8") }, async () => { empty += 1; return []; }, cache);
    expect(empty).toBe(2);
  });

  it("drops entries past their time and past the cap", () => {
    let t = 0;
    const cache = new ReceiptCache(1000, 2, () => t);
    cache.set("a", [fake("funded")]);
    cache.set("b", [fake("funded")]);
    cache.set("c", [fake("funded")]);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBeUndefined();
    t = 1001;
    expect(cache.get("b")).toBeUndefined();
  });

  it("shares one build between requests for the same key at once", async () => {
    const cache = new ReceiptCache();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const build: BuildReceipts = async () => { calls += 1; await gate; return [fake("funded")]; };
    const both = Promise.all([receiptResponse({ agreement: AG, tx: TX }, build, cache), receiptResponse({ agreement: AG, tx: TX }, build, cache)]);
    release();
    const [a, b] = await both;
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(calls).toBe(1);
    // a failed build is not kept: the next request builds again
    let failing = 0;
    const busy: BuildReceipts = async () => { failing += 1; throw new RpcUnavailableError("EXPERIMENTAL_tx_status", true, 1, { url: "https://rpc.example", error: new Error("429") }); };
    const tx2 = TX.replace("9", "7");
    expect((await receiptResponse({ agreement: AG, tx: tx2 }, busy, cache)).status).toBe(503);
    expect((await receiptResponse({ agreement: AG, tx: tx2 }, busy, cache)).status).toBe(503);
    expect(failing).toBe(2);
  });
});

describe("the durable receipt store behind the cache", () => {
  const store = () => {
    const rows = new Map<string, string>();
    const puts: string[] = [];
    const durable: DurableReceipts = {
      get: async (k) => rows.get(k) ?? null,
      put: async (k, _a, _t, text) => { puts.push(k); if (!rows.has(k)) rows.set(k, text); },
    };
    return { rows, puts, durable };
  };

  it("keeps each build under the network's scope, and a new process answers from it with no build", async () => {
    const { rows, puts, durable } = store();
    let calls = 0;
    const build: BuildReceipts = async () => { calls += 1; return [fake("funded"), fake("item_reserved", 1)]; };
    const first = await receiptResponse({ agreement: AG, tx: TX }, build, new ReceiptCache(undefined, undefined, undefined, durable, "testnet"));
    expect(calls).toBe(1);
    expect(puts).toEqual([`testnet|${AG}|${TX}||`]);
    // a restarted app: empty memory, the same store
    const later = new ReceiptCache(undefined, undefined, undefined, durable, "testnet");
    const again = await receiptResponse({ agreement: AG, tx: TX }, never, later);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(await first.text());
    const one = await receiptResponse({ agreement: AG, tx: TX, receipt: RID, log: "1" }, never, later);
    expect(((await one.json()) as { record: { event: string } }).record.event).toBe("item_reserved");
    expect(rows.size).toBe(1);
    // another network's scope does not see it
    let other = 0;
    await receiptResponse({ agreement: AG, tx: TX }, async () => { other += 1; return [fake("funded")]; }, new ReceiptCache(undefined, undefined, undefined, durable, "mainnet"));
    expect(other).toBe(1);
  });

  it("keeps nothing for an empty build, and reads a broken or failing store as a miss", async () => {
    const { rows, durable } = store();
    await receiptResponse({ agreement: AG, tx: TX }, async () => [], new ReceiptCache(undefined, undefined, undefined, durable, "testnet"));
    expect(rows.size).toBe(0);
    rows.set(`testnet|${AG}|${TX}||`, "{not json");
    let calls = 0;
    const build: BuildReceipts = async () => { calls += 1; return [fake("funded")]; };
    expect((await receiptResponse({ agreement: AG, tx: TX }, build, new ReceiptCache(undefined, undefined, undefined, durable, "testnet"))).status).toBe(200);
    expect(calls).toBe(1);
    const down: DurableReceipts = { get: async () => { throw new Error("db down"); }, put: async () => { throw new Error("db down"); } };
    const r = await receiptResponse({ agreement: AG, tx: TX }, build, new ReceiptCache(undefined, undefined, undefined, down, "testnet"));
    expect(r.status).toBe(200);
    expect(calls).toBe(2);
  });
});
