// /api/receipt/<agreement>/<tx>'s answers, pure of server-only so they are testable: `accord.receipt.v1` files
// (packages/sdk/src/receipt.ts) for the Accord events one transaction emitted on one agreement, built from public
// chain data by the SDK's ReceiptBuilder. 400 for a malformed agreement id, transaction hash, receipt id or log index
// (before any RPC call), 404 when the transaction has no Accord event of that agreement (or is unknown to the RPC),
// 503 with Retry-After when the RPC is busy. One event answers with one receipt; several with a bundle
// (`accord.receipts.v1`). `?download=1` adds a Content-Disposition so a browser saves the file.
//
// Building costs a dozen RPC calls, some of them to an archive that lets a keyless caller only about 30 before it
// refuses for minutes, so a receipt is built once: built receipts are kept per (agreement, tx, receipt, log) in memory
// for a few hours (at most MAX entries) and, when the app has Postgres, for good (@accord/store's builtReceipts).
// The record a receipt binds never changes; only the head the proofs lead to would be newer on a rebuild, and an
// older final head proves the event just as well. Two requests for the same key at once share one build, and one
// event is answered from its transaction's kept receipts when they are there.
import { isAccountId, isRpcBusy, receiptFile, type AccordReceipt } from "@accord/sdk";
import { chainErrorResponse } from "./rpcerror";

/** A NEAR transaction or receipt hash: 32 bytes in base58. */
const HASH = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;

export interface ReceiptQuery {
  agreement: string;
  tx: string;
  receipt?: string | null;
  log?: string | null;
  download?: string | null;
}

export type BuildReceipts = (agreement: string, tx: string, only?: { receiptId: string; logIndex: number }) => Promise<AccordReceipt[]>;

const TTL_MS = 3 * 60 * 60 * 1000;
const MAX = 500;

/** Where built receipts are kept for good: write-once text by key (@accord/store's builtReceipts). */
export interface DurableReceipts {
  get(key: string): Promise<string | null>;
  put(key: string, agreement: string, tx: string, receipts: string): Promise<void>;
}

/**
 * Built receipts by key: in memory, oldest first, an entry past its time or past the cap dropped; behind it, when
 * given, a durable store under `scope` (the network), read on a miss and written once per build. A durable store
 * that fails is a miss, never an error to the caller.
 */
export class ReceiptCache {
  private readonly map = new Map<string, { at: number; receipts: AccordReceipt[] }>();
  private readonly building = new Map<string, Promise<AccordReceipt[]>>();
  constructor(
    private readonly ttlMs = TTL_MS, private readonly max = MAX, private readonly now: () => number = Date.now,
    private readonly durable?: DurableReceipts, private readonly scope = "",
  ) {}

  private durableKey(key: string): string {
    return `${this.scope}|${key}`;
  }

  /** The receipts kept under `key`, from memory or else the durable store. */
  async lookup(key: string): Promise<AccordReceipt[] | undefined> {
    const hit = this.get(key);
    if (hit || !this.durable) return hit;
    try {
      const text = await this.durable.get(this.durableKey(key));
      if (text === null) return undefined;
      const receipts = JSON.parse(text) as unknown;
      if (!Array.isArray(receipts) || !receipts.length) return undefined;
      this.set(key, receipts as AccordReceipt[]);
      return receipts as AccordReceipt[];
    } catch {
      return undefined;
    }
  }

  /** Keeps a build in memory and, once, in the durable store (its failure only loses the copy). */
  async keep(key: string, agreement: string, tx: string, receipts: AccordReceipt[]): Promise<void> {
    this.set(key, receipts);
    if (!this.durable) return;
    await this.durable.put(this.durableKey(key), agreement, tx, JSON.stringify(receipts)).catch(() => undefined);
  }

  /** One build per key at a time: a second request for a key being built waits for that build. */
  once(key: string, build: () => Promise<AccordReceipt[]>): Promise<AccordReceipt[]> {
    let p = this.building.get(key);
    if (!p) {
      p = build().finally(() => this.building.delete(key));
      this.building.set(key, p);
    }
    return p;
  }

  get(key: string): AccordReceipt[] | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (this.now() - e.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return e.receipts;
  }

  set(key: string, receipts: AccordReceipt[]) {
    this.map.delete(key);
    this.map.set(key, { at: this.now(), receipts });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }

  get size() {
    return this.map.size;
  }
}

const bad = (error: string) => Response.json({ error }, { status: 400 });

/** `<agreement>-<event>-<tx8>.receipt.json`; a bundle of several events is named `events`. */
export function receiptFileName(agreement: string, tx: string, receipts: AccordReceipt[]): string {
  const events = [...new Set(receipts.map((r) => r.record.event))];
  const event = events.length === 1 && receipts.length === 1 ? events[0]! : "events";
  return `${agreement}-${event.replace(/[^a-z0-9_-]/gi, "")}-${tx.slice(0, 8)}.receipt.json`;
}

/** An RPC answer that means the transaction is not there to read, rather than that the RPC failed. */
function isUnknownTx(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  // near-api-js words nearcore's UNKNOWN_TRANSACTION as "Unknown transaction <hash>"
  return /UNKNOWN[_ ]TRANSACTION|doesn't exist|does not exist|not reached from transaction/i.test(msg);
}

export async function receiptResponse(q: ReceiptQuery, build: BuildReceipts, cache?: ReceiptCache): Promise<Response> {
  if (!isAccountId(q.agreement)) {
    return bad(`${JSON.stringify(q.agreement.slice(0, 80))} is not a NEAR account id: 2 to 64 characters, lowercase letters, digits, and single - _ or . between them`);
  }
  if (!HASH.test(q.tx)) return bad("the transaction hash must be 43 or 44 base58 characters");
  const hasReceipt = q.receipt !== undefined && q.receipt !== null && q.receipt !== "";
  const hasLog = q.log !== undefined && q.log !== null && q.log !== "";
  if (hasReceipt !== hasLog) return bad("give ?receipt= and ?log= together, or neither");
  let only: { receiptId: string; logIndex: number } | undefined;
  if (hasReceipt) {
    if (!HASH.test(q.receipt!)) return bad("?receipt= must be a receipt id: 43 or 44 base58 characters");
    if (!/^\d{1,4}$/.test(q.log!)) return bad("?log= must be the event's log index: a whole number");
    only = { receiptId: q.receipt!, logIndex: Number(q.log) };
  }

  const key = [q.agreement, q.tx, only?.receiptId ?? "", only?.logIndex ?? ""].join("|");
  let receipts = await cache?.lookup(key);
  if (!receipts && only && cache) {
    // one event of a transaction whose receipts are all kept: picked from them, with no build
    const whole = await cache.lookup([q.agreement, q.tx, "", ""].join("|"));
    const picked = whole?.filter((r) => r.record?.chain?.receipt_id === only.receiptId && r.record?.chain?.log_index === only.logIndex);
    if (picked?.length) receipts = picked;
  }
  if (!receipts) {
    try {
      const run = async () => {
        const built = await build(q.agreement, q.tx, only);
        if (built.length) await cache?.keep(key, q.agreement, q.tx, built);
        return built;
      };
      receipts = cache ? await cache.once(key, run) : await run();
    } catch (e) {
      if (!isRpcBusy(e) && isUnknownTx(e)) return Response.json({ error: `transaction ${q.tx} was not found on this network` }, { status: 404 });
      return chainErrorResponse(e);
    }
  }
  if (!receipts.length) {
    return Response.json({
      error: only
        ? `transaction ${q.tx} has no Accord event of ${q.agreement} at receipt ${only.receiptId}, log ${only.logIndex}`
        : `transaction ${q.tx} has no Accord event of ${q.agreement}`,
    }, { status: 404 });
  }

  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=3600" };
  if (q.download === "1") headers["content-disposition"] = `attachment; filename="${receiptFileName(q.agreement, q.tx, receipts)}"`;
  return new Response(JSON.stringify(receiptFile(receipts), null, 2), { status: 200, headers });
}
