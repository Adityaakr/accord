import { receiptsIn, verifyReceipt, type AccordReceipt } from "@accord/sdk/receipt"
import type { CheckedReceipt, FileCheck, Network } from "./receiptView"

export type { CheckedReceipt, FileCheck, Network }

/* /verify's receipt check: a dropped `accord.receipt.v1` file (one receipt, or a bundle) checked in this browser by
   @accord/sdk's own verifier (platform/packages/sdk/src/receipt.ts, the same code as `accord receipt verify` and the
   deal room's Receipts tab). Pure: no network, no clock, nothing uploaded. Every answer comes from the file. */

/** No receipt comes near this: a negotiation's receipt is about 50 KB. Larger files are refused before they are read. */
export const MAX_RECEIPT_FILE_BYTES = 20 * 1024 * 1024

const networkOf = (r: AccordReceipt): Network => (r?.record?.network === "mainnet" ? "mainnet" : "testnet")

/** A receipt file's text, checked: one verdict per receipt in it. */
export function checkReceiptText(text: string): FileCheck {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: "The file is not JSON." }
  }
  if (!parsed || typeof parsed !== "object") return { ok: false, error: "The file is not a receipt." }
  let receipts: AccordReceipt[]
  try {
    receipts = receiptsIn(parsed)
  } catch (e) {
    return { ok: false, error: `The file is not checked: ${(e as Error).message}.` }
  }
  const f = parsed as { schema?: unknown; subject?: { agreement?: unknown }; log?: { entries?: unknown[] } | null }
  const recording = f.schema === "accord.blackbox.v1" && typeof f.subject?.agreement === "string"
    ? { agreement: f.subject.agreement, logRecords: Array.isArray(f.log?.entries) ? f.log.entries.length : 0 } : undefined
  if (receipts.length === 0) return { ok: false, error: recording ? "The recording holds no on-chain receipts; open it on /blackbox to check its log records." : "The file holds no receipts." }
  return { ok: true, receipts: receipts.map((r) => ({ verdict: verifyReceipt(r), network: networkOf(r) })), ...(recording ? { recording } : {}) }
}

/** A chosen or dropped file: refused unread when it is too large to be a receipt. */
export async function checkReceiptFile(file: Blob): Promise<FileCheck> {
  if (file.size > MAX_RECEIPT_FILE_BYTES) return { ok: false, error: "The file is larger than 20 MB, which no receipt is." }
  return checkReceiptText(await file.text())
}
