import type { BlackboxEntry, BlackboxStatus } from "@accord/sdk/blackbox"

/* What /blackbox shows for an entry, with no runtime import of the verifier (lib/blackboxCheck.ts loads it on
   demand). Labels follow the deal room's Activity tab (platform/app/src/lib/activity.ts) word for word, so the app
   and the site name each event the same way. */

/** A NEAR account id: 2 to 64 characters of lowercase letters, digits, - and _, in dot-separated parts */
export const isAccountId = (v: string) => v.length >= 2 && v.length <= 64 && /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(v)

export const recordingPath = (agreement: string) => `/blackbox/${agreement}`

type D = Record<string, unknown>
const num = (x: unknown) => (typeof x === "number" ? x : typeof x === "string" && /^\d+$/.test(x) ? Number(x) : null)
const str = (x: unknown) => (typeof x === "string" ? x : null)
/** Token units (6 decimals) as `11.00 tUSDC`. */
export const usdc = (raw: unknown): string | null => {
  const n = num(raw)
  return n === null ? null : `${(n / 1e6).toFixed(2)} tUSDC`
}

const EVENTS: Record<string, (d: D) => string> = {
  agreement_created: () => "Room created",
  mandate_committed: (d) => (d.role === "vendor" ? "Vendor's mandate sealed" : "Buyer's mandate sealed"),
  negotiation_requested: (d) => `Negotiation requested${num(d.attempt) ? ` · attempt ${num(d.attempt)}` : ""}`,
  terms_proposed: () => "Terms proposed by the Sealed Table",
  negotiation_failed: (d) => `Negotiation attempt ${num(d.attempt) ?? ""} failed`.replace("  ", " "),
  no_deal: () => "No deal",
  cancelled: () => "Room cancelled",
  terms_approved: () => "Terms approved",
  executing: () => "Agreement executing",
  funded: () => "Escrow funded",
  recipient_proposed: (d) => `Recipient proposed${num(d.version) ? ` · v${num(d.version)}` : ""}`,
  recipient_proven: () => "Recipient proven by Payee",
  recipient_proof_failed: () => "Payee could not prove the recipient",
  recipient_approved: () => "Recipient approved by the authority",
  recipient_accepted: () => "Recipient accepted",
  recipient_active: () => "Recipient active",
  recipient_change_cancelled: () => "Recipient change cancelled",
  delivery_submitted: (d) => `Delivery submitted · item ${num(d.item)}`,
  delivery_accepted: (d) => (d.by === "window" ? `Delivery accepted when the window lapsed · item ${num(d.item)}` : `Delivery accepted · item ${num(d.item)}`),
  delivery_disputed: (d) => `Delivery disputed · item ${num(d.item)}`,
  agent_key_installed: () => "Agent key installed",
  agent_key_revoked: (d) => (d.reason === "replaced" ? "Agent key replaced" : d.reason === "canary" ? "Agent key revoked by a canary request" : "Agent key revoked"),
  payment_sent: (d) => `Paid item ${num(d.item)}`,
  payment_settled: (d) => `Transfer settled · item ${num(d.item)}`,
  payment_failed: (d) => `Transfer failed · item ${num(d.item)}`,
  act_refused: (d) => (str(d.recipient) ? `Refused a payment to ${str(d.recipient)}` : "Refused"),
  duplicate_payment: (d) => `Duplicate payment held · item ${num(d.item)}`,
  lock_resolved: (d) => `Payment lock resolved · item ${num(d.item)}`,
  item_reserved: (d) => `Set aside for the vendor · item ${num(d.item)}`,
  item_unfunded: (d) => `Item ${num(d.item)} unfunded`,
  exception_requested: (d) => `Exception requested · item ${num(d.item)}`,
  exception_approved: (d) => `Exception approved · item ${num(d.item)}`,
  exception_rejected: (d) => `Exception rejected · item ${num(d.item)}`,
  mutual_close_requested: () => "Early close requested",
  closing_cleared: () => "Close request cleared",
  settled: () => "Settled",
  refund_failed: () => "Refund failed",
  near_withdrawn: () => "NEAR withdrawn",
  observation_recorded: (d) => `Observation · period ${(num(d.period) ?? 0) + 1} slot ${num(d.slot)}${d.pass === false ? " · missed" : ""}`,
  observation_conflict: (d) => `Conflicting observation · period ${(num(d.period) ?? 0) + 1}`,
  period_closed: (d) => `Period ${(num(d.period) ?? 0) + 1} closed · ${str(d.outcome) ?? ""}`.trim(),
  period_resolved: (d) => `Period ${(num(d.period) ?? 0) + 1} resolved · ${d.pay ? "pays" : "does not pay"}`,
}

/** Events shown in the refusal colour: the contract said no, or the agent lost its key. */
export const RED_EVENTS = new Set(["act_refused", "agent_key_revoked", "payment_failed", "recipient_proof_failed", "negotiation_failed", "no_deal"])

const SERVICES: Record<string, string> = { agent: "Agent", keeper: "Keeper", relay: "Relayer", relayer: "Relayer", mcp: "MCP server", app: "App" }

/** The entry's one-line name, from what its record says. */
export function entryLabel(e: BlackboxEntry): string {
  const rec = (e.record ?? {}) as D
  const data = (rec.data && typeof rec.data === "object" ? rec.data : {}) as D
  if (e.source === "chain") return (EVENTS[e.what] ?? ((_: D) => e.what.replace(/_/g, " ")))(data)
  if (e.what === "agent.intent") {
    const i = (data.intent ?? {}) as D
    return `Agent meant to pay item ${num(i.item) ?? "?"}${usdc(i.amount) ? ` · ${usdc(i.amount)}` : ""}${str(i.recipient) ? ` to ${str(i.recipient)}` : ""}`
  }
  if (e.what === "agent.outcome") return `Agent's payment ${str(data.outcome) ?? "answered"}${str(data.code) ? ` · ${str(data.code)}` : ""}`
  if (e.what === "inbox.decision") return `Agent decided on an inbox message · ${str(data.outcome) ?? "?"}`
  if (e.what === "inference") return `Model call · ${str(rec.model) ?? "a model"}`
  const ref = str(rec.ref) ?? ""
  const svc = /^service:([a-z-]+)/.exec(ref)?.[1]
  if (svc) return `${SERVICES[svc] ?? svc} ${e.what === "policy" ? "policy" : e.what === "prompt" ? "planner source" : e.what === "tool" ? "tool set" : "configuration"} sealed`
  return `${e.what} · ${ref}`
}

/** The detail beside the name: an amount, a code or a model, only where the record has one. */
export function entryDetail(e: BlackboxEntry): string {
  const rec = (e.record ?? {}) as D
  const data = (rec.data && typeof rec.data === "object" ? rec.data : {}) as D
  if (e.source === "chain") {
    if (e.what === "act_refused") return str(data.code) ?? ""
    if (e.what === "terms_proposed") {
      const items = Array.isArray(data.items) ? data.items.length : num(data.items)
      return [usdc(data.total), items ? `${items} items` : ""].filter(Boolean).join(" · ")
    }
    if (["payment_sent", "funded"].includes(e.what)) return usdc(data.amount) ?? ""
    return ""
  }
  if (e.what === "agent.intent") return str(data.trigger) ? `trigger ${str(data.trigger)}` : ""
  return ""
}

export const isRed = (e: BlackboxEntry) => (e.source === "chain" && RED_EVENTS.has(e.what)) || (e.what === "agent.outcome" && /refused|rejected|failed/.test(String(((e.record as D)?.data as D)?.outcome ?? "")))

/** `17:34:11` in UTC, and the date when it is not `day`. */
export function clock(iso: string | null): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 19)
}
export function day(iso: string | null): string {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
}

export const statusWord = (s: BlackboxStatus): string => s
export const txUrl = (network: string | null, tx: string) => `https://${network === "mainnet" ? "" : "testnet."}nearblocks.io/txns/${encodeURIComponent(tx)}`
export const accountUrl = (network: string | null, a: string) => `https://${network === "mainnet" ? "" : "testnet."}nearblocks.io/address/${encodeURIComponent(a)}`
export const blockUrl = (network: string | null, hash: string) => `https://${network === "mainnet" ? "" : "testnet."}nearblocks.io/blocks/${encodeURIComponent(hash)}`

/** `33 pass · 0 fail · 0 not checked` */
export const countsLine = (c: { pass: number; fail: number; not_checked: number }) => `${c.pass} pass · ${c.fail} fail · ${c.not_checked} not checked`

/* Plain words for a reader who is not a developer. The technical name (pass, fail, not checked) stays in the hint, shown
   on hover, and in each entry's checks when it is opened. A plain word never says more than the technical one. */
export const PLAIN_STATUS: Record<BlackboxStatus, { word: string; hint: string }> = {
  pass: { word: "checked", hint: "pass: this step matches the record it names, and nothing in it was changed" },
  fail: { word: "failed", hint: "fail: this step does not match the record it names, for example it was edited or reordered" },
  "not checked": { word: "couldn't check", hint: "not checked: this step could not be checked here, so it is neither a pass nor a fail; open it for the reason" },
}

type VerdictInput = { entries: unknown[]; counts: { pass: number; fail: number; not_checked: number }; unsigned?: number; problems: string[] }

/** The tamper verdict's tone: bad on a failed entry or a problem with the file, ok only when every entry passes. */
export function verdictTone(r: VerdictInput): "ok" | "weak" | "bad" {
  if (r.counts.fail || r.problems.length) return "bad"
  if (!r.entries.length || r.counts.not_checked || r.unsigned) return "weak"
  return "ok"
}

/** One sentence on the tamper check, in plain words. */
export function plainVerdict(r: VerdictInput, sofar = false): string {
  const n = r.entries.length
  const { pass, fail, not_checked } = r.counts
  const lead = sofar ? "So far: " : ""
  const unsigned = r.unsigned ? ` ${r.unsigned} agent ${r.unsigned === 1 ? "note is" : "notes are"} unsigned, so only partly checked.` : ""
  if (fail > 0) return `${lead}${fail} of ${n} ${n === 1 ? "step" : "steps"} ${fail === 1 ? "does not match its record" : "do not match their records"}.${unsigned}`
  if (r.problems.length) return `${lead}The file has ${r.problems.length === 1 ? "a problem" : `${r.problems.length} problems`}, so it does not pass.${unsigned}`
  if (n === 0) return sofar ? "So far: no steps read yet." : "No steps in this recording."
  if (not_checked === 0) return `${lead}All ${n} ${n === 1 ? "step" : "steps"} checked. None was edited or reordered.${unsigned}`
  return `${lead}${pass} of ${n} steps checked and none failed; ${not_checked} could not be checked here.${unsigned}`
}

/** One sentence on the completeness check (are on-chain steps missing from the file?), in plain words. */
export function plainCompleteness(status: BlackboxStatus): string {
  if (status === "pass") return "No on-chain step of this deal is missing from the file."
  if (status === "fail") return "Some on-chain steps of this deal are missing from the file."
  return "Could not check here whether on-chain steps are missing: the deal's list of on-chain steps could not be read."
}
