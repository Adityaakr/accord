import type { ReceiptStatus, ReceiptVerdict } from "@accord/sdk/receipt"

/* What /verify's receipt section shows, with no runtime import of the verifier: the page loads the verifier
   (lib/receiptCheck.ts and the SDK's curves) only when a receipt is checked. */

export type Network = "testnet" | "mainnet"
export interface CheckedReceipt { verdict: ReceiptVerdict; network: Network }
/** A Black Box recording (`accord.blackbox.v1`) dropped here: its on-chain receipts are checked on this page; its agent
 *  records from the receipt log are checked on /blackbox/<agreement>, which this names. */
export interface RecordingNote { agreement: string; logRecords: number }
export type FileCheck = { ok: true; receipts: CheckedReceipt[]; recording?: RecordingNote } | { ok: false; error: string }

/** The two receipts this site serves as samples, built from recorded testnet answers (packages/sdk/scripts/write-sample-receipts.mjs). */
export const SAMPLE_RECEIPTS = [
  { file: "/receipts/a13-revoke.receipt.json", label: "a13", note: "agent key revoked" },
  { file: "/receipts/a6-negotiation.receipt.json", label: "a6", note: "negotiation, all seven" },
] as const

const count = (v: ReceiptVerdict, s: ReceiptStatus) => v.domains.filter((d) => d.status === s).length

/** The CLI's last line for a verdict: `ok · 4 pass · 0 fail · 3 absent`. */
export const verdictSummary = (v: ReceiptVerdict): string =>
  `${v.ok ? "ok" : "not ok"} · ${count(v, "pass")} pass · ${count(v, "fail")} fail · ${count(v, "absent")} absent`

/** Where to compare a receipt's head with NEAR's own chain: the explorer's page for that block hash. */
export const blockUrl = (network: Network, hash: string): string =>
  `https://${network === "mainnet" ? "" : "testnet."}nearblocks.io/blocks/${encodeURIComponent(hash)}`
