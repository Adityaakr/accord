// /api/receipt/<agreement>/<tx>'s answers, pure of server-only so they are testable: `accord.receipt.v1` files
// (packages/sdk/src/receipt.ts) for the Accord events one transaction emitted on one agreement, built from public
// chain data by the SDK's ReceiptBuilder. 400 for a malformed agreement id, transaction hash, receipt id or log index
// (before any RPC call), 404 when the transaction has no Accord event of that agreement (or is unknown to the RPC),
// 503 with Retry-After when the RPC is busy. One event answers with one receipt; several with a bundle
// (`accord.receipts.v1`). `?download=1` adds a Content-Disposition so a browser saves the file.
//
// Building costs a dozen archival RPC calls, so built receipts are kept in memory for a few hours per (agreement,
// tx, receipt, log), at most MAX entries. The record a receipt binds never changes; only the head the proofs lead to
// would be newer on a rebuild, and an older final head proves the event just as well.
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

/** Built receipts by key, oldest first; an entry past its time or past the cap is dropped. */
export class ReceiptCache {
  private readonly map = new Map<string, { at: number; receipts: AccordReceipt[] }>();
  constructor(private readonly ttlMs = TTL_MS, private readonly max = MAX, private readonly now: () => number = Date.now) {}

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
  return /UNKNOWN_TRANSACTION|doesn't exist|does not exist|not reached from transaction/i.test(msg);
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
  let receipts = cache?.get(key);
  if (!receipts) {
    try {
      receipts = await build(q.agreement, q.tx, only);
    } catch (e) {
      if (!isRpcBusy(e) && isUnknownTx(e)) return Response.json({ error: `transaction ${q.tx} was not found on this network` }, { status: 404 });
      return chainErrorResponse(e);
    }
    if (receipts.length) cache?.set(key, receipts);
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
