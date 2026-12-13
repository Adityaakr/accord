// The deal room's Receipts tab, pure so it is testable: where each timeline event's receipt is downloaded from, and
// checking a receipt file in the browser. `verifyReceipt` needs no network and no clock: every answer comes from the
// file itself.
import { receiptsIn, verifyReceipt, type ReceiptVerdict } from "@accord/sdk";
import { withBase } from "./basePath";

/** An activity entry's key, `${tx}:${receiptId}:${logIndex}`, as its parts; null for any other shape. */
export function entryRef(key: string): { tx: string; receiptId: string; logIndex: number } | null {
  const m = /^([1-9A-HJ-NP-Za-km-z]{43,44}):([1-9A-HJ-NP-Za-km-z]{43,44}):(\d{1,4})$/.exec(key);
  return m ? { tx: m[1]!, receiptId: m[2]!, logIndex: Number(m[3]) } : null;
}

/** The app's receipt route for one event, saved as a file. Null when the key is not an event's. */
export function receiptHref(agreement: string, key: string): string | null {
  const r = entryRef(key);
  if (!r) return null;
  return withBase(`/api/receipt/${encodeURIComponent(agreement)}/${r.tx}?receipt=${r.receiptId}&log=${r.logIndex}&download=1`);
}

export type FileCheck = { ok: true; verdicts: ReceiptVerdict[] } | { ok: false; error: string };

/** A receipt file's text, checked: one verdict per receipt in it (a single receipt or a bundle). */
export function checkReceiptText(text: string): FileCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file is not JSON." };
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "The file is not a receipt." };
  let receipts: ReturnType<typeof receiptsIn>;
  try {
    receipts = receiptsIn(parsed);
  } catch (e) {
    return { ok: false, error: `The file is not checked: ${(e as Error).message}.` };
  }
  if (receipts.length === 0) return { ok: false, error: "The file holds no receipts." };
  return { ok: true, verdicts: receipts.map((r) => verifyReceipt(r)) };
}
