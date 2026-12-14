/* Black Box: a flight recorder for AI agents, made of Accord's own sealed records (`accord.blackbox.v1`,
   docs/blackbox.md). Every fact here comes from the recording this site serves (public/blackbox/), built from NEAR
   testnet with `accord blackbox build` on 13 Dec 2026, and every claim stays inside platform/GOAL.md and /security. */

import { LINKS } from "./links"

/** The recording this site serves: a "Try a deal" room run on 13 Dec 2026, from opening to settlement. */
export const BLACKBOX_EXAMPLE = {
  agreement: "a153.accord-v2.testnet",
  file: "/blackbox/a153.accord-v2.testnet.recording.json",
  ran: "13 Dec 2026",
  release: 8,
  events: 33,
  refusal: "ERR_PAYEE_MISMATCH",
} as const

/** A few of a153's events, as the recording holds them, for the home page preview: block time (UTC) and transaction. */
export const EXAMPLE_ROWS = [
  { at: "17:31:14", event: "agreement_created", label: "Room created", tx: "8meZp8cuGf4pu9HQCEA19HUntQdvz7PP1E52fiLv2dwN" },
  { at: "17:32:08", event: "terms_proposed", label: "Terms proposed by the Sealed Table", mono: "32.00 tUSDC · 3 items", tx: "Fju89ncGdpncb7NgJHa6PNekHxx47R2kQYebim6rvK42" },
  { at: "17:32:46", event: "agent_key_installed", label: "Agent key installed", tx: "QbXdjXpiWgqu1udLT5ZabvPTaGYDAsoR6VqGaYxfxui" },
  { at: "17:33:17", event: "payment_sent", label: "Agent paid item 1", mono: "11.00 tUSDC", tx: "ExURhrofwCkjr1zDzWDMpzMBdTa39PcR5N76TN13cipd" },
  { at: "17:34:11", event: "act_refused", label: "Redirected payment refused", mono: "ERR_PAYEE_MISMATCH", refused: true, tx: "BgPhxGZUQhYgJD7os4bpQPY3FWs48vjyR7Rs4haNtJUV" },
  { at: "17:34:24", event: "agent_key_revoked", label: "Agent key revoked", refused: true, tx: "GqWMqrxiaZiCTbmKtB48QbCLtQW5GpB4weKxsbnRfjni" },
  { at: "17:34:45", event: "settled", label: "Settled", mono: "32.00 tUSDC paid", tx: "GNTN3iYG5DnyRcRr5UgxS42Zecxc2bazF2SrQcGYpYfe" },
] as const

export const BLACKBOX_DOC = `${LINKS.repo}/blob/main/docs/blackbox.md`

/** What a recording holds, and how far each part can be checked today. */
export const HOLDS = [
  { name: "On-chain events", detail: "Every event the agreement contract emitted, each an accord.receipt.v1: the event, its transaction and NEAR light-client proofs to a head approved by the block producers the receipt names", status: "checked" },
  { name: "Agent records", detail: "What the demo agent read and meant to do before it signed, what came back, its decision for each inbox message, and the configuration Accord's services ran under, from the hash-chained receipt log", status: "checked" },
  { name: "Notary checkpoints", detail: "The log's head, written on NEAR by Accord's keeper on notary.accord-v2.testnet. Whoever checks a recording reads them from there at that moment, never from the file or the app, so a rewritten log shows. Without that read, or for a record sealed after the newest checkpoint, the anchor reads not checked", status: "checked" },
  { name: "Attestation evidence", detail: "For a negotiation: the model keys the enclave verified (TDX and GPU) in the output it signed, and the sha256 of NEAR AI's report. From release 8 the signed output also binds the sha256 of the run's evidence file (the report, Intel's collateral, NVIDIA's answers), linked from the entry: make verify re-runs those checks from the file, the browser does not", status: "partial" },
] as const

/** What a passing recording proves, and what it does not. Each line is inside GOAL.md's claims and their limits. */
export const PROVES = [
  "Each on-chain entry is in a NEAR block approved by the block producers its receipt names, and says what the chain says: change one byte of its record and its binding check fails.",
  "Each agent record hashes to the binding hash its log entry holds, and the entries chain to a head the notary holds on NEAR: an edited or reordered record the file holds fails, even one re-sealed and re-chained, once a checkpoint read from the notary covers it.",
  "A left-out record is caught by the completeness checks: the agreement's on-chain events are read and each one without a receipt in the file is named as missing, and when every entry of the log slice has its record in the file, a log record left out inside the slice is caught. Offline the on-chain check reads not checked; other rooms' entries, served as links only, and records outside the slice are not covered.",
  "Every check runs in your browser, or with the CLI: no account, no key, nothing uploaded. The only reads are the notary's checkpoints, a view call to NEAR, and the agreement's event list from the app.",
] as const

export const DOES_NOT = [
  "That the head is NEAR's own: compare its block hash with any NEAR node or explorer, or pin it with --trust-head.",
  "That the file holds every record: whoever made it chose which receipts and log records to include, and only a record it holds can fail. The completeness checks catch a left-out on-chain receipt when they can read the chain, and a left-out log record only inside a log slice whose every entry has its record.",
  "That a service sealed everything it did, or ran the configuration it sealed. The log proves only that what was sealed has not changed since.",
  "That the log was not rewritten before a notary checkpoint covered it: a record sealed after the newest checkpoint, or checked with no notary read, reads not checked. Checkpoints copied inside a file are never taken as the notary's word.",
  "Anything about a mandate's limits, the instructions or the negotiation transcript: a recording carries commitments and hashes, never those.",
] as const

/** The embeddable badge (public/blackbox/badge.svg): static, so it never shows a status the page has not checked. */
export const BADGE_PATH = "/blackbox/badge.svg"
export const BADGE_ALT = "Recorded by Accord Black Box"

/** The site's public origin, the one seo/routes.mjs prerenders for. */
export const SITE_ORIGIN = "https://accordweb-production.up.railway.app"

/** The origin a badge snippet links to: the page's own when it is a public https origin, else the site's (a local,
 *  snapshot or prerender run never publishes a link to itself). */
export function badgeOrigin(origin: string | undefined): string {
  try {
    const u = new URL(origin ?? "")
    const local = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])$/.test(u.hostname) || u.hostname.endsWith(".localhost")
    return u.protocol === "https:" && !local ? u.origin : SITE_ORIGIN
  } catch {
    return SITE_ORIGIN
  }
}

/** The HTML another site pastes: the badge, linking to this agreement's public recording. */
export function badgeSnippet(origin: string, agreement: string): string {
  return `<a href="${origin}/blackbox/${agreement}" title="Replay and check this agent's recording"><img src="${origin}${BADGE_PATH}" alt="${BADGE_ALT}" width="214" height="28"></a>`
}

/** The same in Markdown, for a README. */
export function badgeMarkdown(origin: string, agreement: string): string {
  return `[![${BADGE_ALT}](${origin}${BADGE_PATH})](${origin}/blackbox/${agreement})`
}

/* The /blackbox landing page, in plain words for a reader who is not a developer. Each line says no more than the
   technical lists above (HOLDS, PROVES, DOES_NOT), which stay on the page under "Technical details". */
export const LANDING = {
  title: "Know what your AI agent actually did.",
  lead: "Black Box is a flight recorder for AI agents. It replays every step your agent took in an Accord deal, in order, and checks each step in your browser against public records on the NEAR blockchain. If a step was edited or reordered, it shows up red.",
  problem: "You let an AI agent negotiate or pay for you. Afterwards, how do you know what it did, and that nobody changed the story?",
} as const

export const STEPS = [
  { title: "Pick a deal", text: "Open the app and paste a deal's id, or pick a recent one. No account, no wallet, nothing to install." },
  { title: "Watch the replay", text: "Every step appears in the order it happened: the deal opened, the terms agreed, each payment, any payment the contract refused, the agent's key switched off." },
  { title: "See the verdict", text: "Each step gets a color, and you can open it to see why.", legend: true },
] as const

export const LEGEND = [
  { status: "pass", word: "checked", text: "It matches the public record it names." },
  { status: "fail", word: "failed", text: "It does not match, for example it was edited or reordered." },
  { status: "not checked", word: "couldn't check", text: "It could not be checked here yet. The step says why." },
] as const

export const AUDIENCE = [
  { who: "People who use AI agents", text: "See what your agent did for you, step by step, and check it yourself in your browser instead of taking its word for it." },
  { who: "Businesses that hire agents", text: "Send a client or partner one file. They can check it on their own computer, even offline, with no account." },
  { who: "Auditors and disputes", text: "When a payment is questioned, replay the deal: which payments went out, which were refused and why, in the order it happened." },
] as const

/** What a green check means, in plain words: PROVES, said simply */
export const PLAIN_PROVES = [
  "The step really happened on NEAR, in the block it names, and says exactly what the blockchain says.",
  "The agent's notes (what it meant to do, what came back) are the ones sealed at the time, once a public checkpoint on NEAR covers them. Change or reorder one and it fails.",
  "The check ran on your own device: no account, no key, nothing uploaded.",
] as const

/** What it cannot tell you, in plain words: DOES_NOT, said simply */
export const PLAIN_LIMITS = [
  "Whether the file holds every step. A missing on-chain step is named when the blockchain can be read; a missing agent note is not caught.",
  "Whether a service recorded everything it did. Only that what it recorded has not changed since.",
  "Anything private. The deal's limits, instructions and negotiation stay out of the recording, which holds only fingerprints (hashes) of them.",
  "That the check starts from NEAR's own block. Compare that block's hash with any NEAR explorer to be sure.",
] as const
