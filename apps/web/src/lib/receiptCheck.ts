import { receiptsIn, verifyReceipt, type AccordReceipt, type ReceiptStatus, type ReceiptVerdict } from "@accord/sdk/receipt"

/* /verify's receipt check: a dropped `accord.receipt.v1` file (one receipt, or a bundle) checked in this browser by
   @accord/sdk's own verifier (platform/packages/sdk/src/receipt.ts, the same code as `accord receipt verify` and the
   deal room's Receipts tab). Pure: no network, no clock, nothing uploaded. Every answer comes from the file. */

/** No receipt comes near this: a negotiation's receipt is about 50 KB. Larger files are refused before they are read. */
export const MAX_RECEIPT_FILE_BYTES = 20 * 1024 * 1024

export type Network = "testnet" | "mainnet"
export interface CheckedReceipt { verdict: ReceiptVerdict; network: Network }
export type FileCheck = { ok: true; receipts: CheckedReceipt[] } | { ok: false; error: string }

/** The two receipts this site serves as samples, built from recorded testnet answers (packages/sdk/scripts/write-sample-receipts.mjs). */
export const SAMPLE_RECEIPTS = [
  { file: "/receipts/a13-revoke.receipt.json", label: "a13", note: "agent key revoked" },
  { file: "/receipts/a6-negotiation.receipt.json", label: "a6", note: "negotiation, all seven" },
] as const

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
  if (receipts.length === 0) return { ok: false, error: "The file holds no receipts." }
  return { ok: true, receipts: receipts.map((r) => ({ verdict: verifyReceipt(r), network: networkOf(r) })) }
}

/** A chosen or dropped file: refused unread when it is too large to be a receipt. */
export async function checkReceiptFile(file: Blob): Promise<FileCheck> {
  if (file.size > MAX_RECEIPT_FILE_BYTES) return { ok: false, error: "The file is larger than 20 MB, which no receipt is." }
  return checkReceiptText(await file.text())
}

const count = (v: ReceiptVerdict, s: ReceiptStatus) => v.domains.filter((d) => d.status === s).length

/** The CLI's last line for a verdict: `ok · 4 pass · 0 fail · 3 absent`. */
export const verdictSummary = (v: ReceiptVerdict): string =>
  `${v.ok ? "ok" : "not ok"} · ${count(v, "pass")} pass · ${count(v, "fail")} fail · ${count(v, "absent")} absent`

/** Where to compare a receipt's head with NEAR's own chain: the explorer's page for that block hash. */
export const blockUrl = (network: Network, hash: string): string =>
  `https://${network === "mainnet" ? "" : "testnet."}nearblocks.io/blocks/${encodeURIComponent(hash)}`
