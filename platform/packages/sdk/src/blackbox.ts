// Black Box (`accord.blackbox.v1`, INTERFACES.md section 16a): everything Accord recorded about one agreement, in
// order, as one file anyone can check offline. A flight recorder for the agents that worked in it, made only of
// Accord's own sealed records:
//
//   - `receipts`: the agreement's on-chain events, each an `accord.receipt.v1` (receipt.ts): the event, the transaction
//     behind it and NEAR light-client proofs to a head approved by the block producers the receipt names.
//   - `log`: the off-chain records about it from the receipt log (receiptlog.ts): what the demo agent meant to do and
//     what came back, its decision for each inbox message, and the configuration Accord's services ran under, as a
//     slice of the hash chain from the first record included to the first notary checkpoint after the last one (or
//     the log's head), with the notary checkpoints the recorder read.
//
// Every entry is checked with the existing verifiers (`verifyReceipt`; the log's binding, signature and chain rules)
// and reads `pass`, `fail` or `not checked`. A check that could not run is `not checked` with its reason, never a pass:
// a receipt's `absent` domain and the log's anchor without a notary read both read `not checked`. The checkpoints a
// file carries are the recorder's copy, never the notary's word: `anchor` compares the walk only with checkpoints the
// verifier read itself, on chain, from a notary pair (contract, checkpointing account) the verifier pins: `NOTARIES`
// or one it adds (`readNotaryFor`, `BlackboxOptions.notary`). Nothing the file names is trusted: a slice naming no
// pair, or one the verifier does not pin, reads `not checked`, never `pass` and never `fail`. A signature passes
// only from a key
// the verifier pins (`trustedKeys`, else `LOG_SIGNERS`), never from the key the entry names. `recorded_at` and `gaps`
// are the recorder's own notes and no check covers them; the report says so.
//
// Pure and browser-safe (no near-api-js, no Node built-ins): the website's /blackbox page and /verify run this file.

import { RECEIPT_SCHEMA, verifyReceipt, type AccordReceipt, type ReceiptStatus, type ReceiptVerdict, type VerifyReceiptOptions } from "./receipt.js";
import {
  LOG_GENESIS, bindingHash, entryHash, verifySignature, type LogCheckpoint, type LogEntry, type ReceiptSignature,
} from "./receiptlog.js";
import { jcsSha256 } from "./hash.js";
import type { Network } from "./types.js";

export const BLACKBOX_SCHEMA = "accord.blackbox.v1";
/** Most on-chain receipts one recording carries (as `accord.receipts.v1`). */
export const MAX_BLACKBOX_RECEIPTS = 1000;
/** Most log links one recording carries: the chain from its first log record to the head. */
export const MAX_BLACKBOX_LINKS = 200_000;
/** Most full log entries one recording carries. */
export const MAX_BLACKBOX_LOG_ENTRIES = 5000;

/** What one log entry's hash chains: its binding hash and its signature's hash. */
export interface LogLink { binding_hash: string; sig_hash: string | null }

/**
 * A slice of a receipt log: the links from `from` to the head (the last link), the entry hash before `from` (`prev`),
 * the full entries this recording is about (each inside the slice), and the checkpoints the notary held when it was
 * recorded. Walking the links from `prev` reproduces every entry hash up to the head.
 */
export interface LogSegment {
  log: string;
  from: number;
  prev: string;
  links: LogLink[];
  entries: LogEntry[];
  /** Every other entry of the slice in full (other agreements' records, configuration no longer in force), so a
   *  checker sees that none of them is about the agreement: with them every link has its record and a log record
   *  about the agreement left out of the slice is caught (`log.complete`). Absent: the slice carries only links for
   *  them and log completeness is `not checked`. */
  rest?: LogEntry[];
  checkpoints: LogCheckpoint[];
  /** The notary contract and the account that checkpoints this log, as the app names them. A verifier reads
   *  `checkpoints` on chain only when it pins this pair itself; otherwise the anchor is not checked. */
  notary?: { contract: string; account: string };
}

/** The notary each network's hosted log is checkpointed on (contracts/notary; the keeper's account checkpoints it). */
export const NOTARIES: Partial<Record<Network, { contract: string; account: string }>> = {
  testnet: { contract: "notary.accord-v2.testnet", account: "accord-keeper.testnet" },
};

export interface NotaryPair { contract: string; account: string }

const isHosted = (n: NotaryPair, network: Network) => NOTARIES[network]?.contract === n.contract && NOTARIES[network]?.account === n.account;

/** Where to read a slice's checkpoints: the pair it names, only when the verifier pins it (`NOTARIES[network]` or
 *  `pinned`); otherwise the reason its anchor cannot be checked. */
export function notaryFor(seg: Pick<LogSegment, "notary">, network: Network, pinned: readonly NotaryPair[] = []): NotaryPair | { unread: string } {
  const n: unknown = seg?.notary;
  if (!isObj(n) || typeof n.contract !== "string" || !n.contract || typeof n.account !== "string" || !n.account) {
    return { unread: `this log is not the one ${NOTARIES[network]?.contract ?? "a known notary"} checkpoints: the slice names no notary` };
  }
  const pair = { contract: n.contract, account: n.account };
  if (isHosted(pair, network) || pinned.some((p) => p.contract === pair.contract && p.account === pair.account)) return pair;
  return { unread: `checkpointed by ${pair.account} on ${pair.contract}, not a pinned Accord notary` };
}

/** Reads the checkpoints of the slice's log from its pinned notary pair, now, with `read` (a view call to NEAR). */
export async function readNotaryFor(
  seg: Pick<LogSegment, "notary" | "log">, network: Network, read: (contract: string, account: string, log: string) => Promise<LogCheckpoint[]>,
  pinned: readonly NotaryPair[] = [],
): Promise<{ notary: NotaryPair & { checkpoints: LogCheckpoint[] } } | { unread: string }> {
  const n = notaryFor(seg, network, pinned);
  if ("unread" in n) return n;
  try {
    return { notary: { ...n, checkpoints: await read(n.contract, n.account, seg.log) } };
  } catch (e) {
    return { unread: `${n.contract} could not be read from NEAR ${network} (${(e as Error).message})` };
  }
}

/** A verifier-side pin, `<contract>:<account>` (the CLI's `--trust-notary`). */
export function parseNotaryPair(s: string): NotaryPair {
  const [contract, account, ...rest] = s.split(":");
  if (!contract || !account || rest.length) throw new Error(`--trust-notary takes <contract>:<account>, not ${s}`);
  return { contract, account };
}

/** The keys the hosted services sign receipt-log entries with. None yet: the hosted services set no
 *  `ACCORD_RECEIPT_KEY` (docs/receipt-log.md), so their entries are unsigned and a signed entry needs `trustedKeys`. */
export const LOG_SIGNERS: Partial<Record<Network, readonly string[]>> = { testnet: [] };

export interface BlackboxOptions extends VerifyReceiptOptions {
  /** The checkpoints the verifier read from the notary contract on chain itself. Without them `anchor` is `not
   *  checked`: the checkpoints inside a file are never taken. */
  notary?: NotaryPair & { checkpoints: readonly LogCheckpoint[] };
  /** Why there is no `notary` read: the log's anchor says so. */
  unread?: string;
  /** Keys a log entry's signature must come from; absent: `LOG_SIGNERS` for the recording's network. */
  trustedKeys?: readonly string[];
  /** Every Accord event the agreement emitted, as the verifier read them from the chain (transaction and event name).
   *  Without them `completeness` is `not checked`: a receipt left out of the file is then not caught. */
  events?: readonly ChainEvent[];
  /** Why there is no `events` read: `completeness` says so. */
  eventsUnread?: string;
}

/** An on-chain Accord event: its transaction, its name and, when known, where it was logged (`<receipt id>:<log index>`). */
export interface ChainEvent { tx: string; event: string; emitted?: string }
export interface Completeness { status: BlackboxStatus; detail: string; missing: ChainEvent[] }

/** The most transactions the app's activity route lists for an agreement: a list this long may be cut short. */
export const ACTIVITY_TX_LIMIT = 200;

/** The agreement's events from the app's `GET /api/agreements/<agreement>/activity` answer, or why they cannot be
 *  taken as the agreement's whole history. */
export function activityEvents(status: number, body: unknown): { events: ChainEvent[] } | { eventsUnread: string } {
  const b = (isObj(body) ? body : {}) as { entries?: unknown; complete?: unknown; capped?: unknown; error?: unknown };
  if (status !== 200) return { eventsUnread: `the app answered ${status || "nothing"}${typeof b.error === "string" && b.error ? `: ${b.error}` : ""}` };
  if (!Array.isArray(b.entries)) return { eventsUnread: "the app did not list the agreement's events" };
  if (b.complete !== true) return { eventsUnread: "the app could not read every transaction of the agreement" };
  const list = b.entries as { tx?: unknown; event?: unknown; key?: unknown }[];
  if (!list.every((e) => isObj(e) && typeof e.tx === "string" && typeof e.event === "string")) return { eventsUnread: "the app's event list does not name each event's transaction and event" };
  const txs = new Set(list.map((e) => e.tx as string)).size;
  if (b.capped === true) return { eventsUnread: `the app lists at most ${ACTIVITY_TX_LIMIT} transactions and reached that limit for this agreement, so the list may be cut short` };
  if (b.capped !== false) return { eventsUnread: `the app does not say whether its listing reached the ${ACTIVITY_TX_LIMIT}-transaction limit` };
  if (txs >= ACTIVITY_TX_LIMIT) return { eventsUnread: `the app lists at most ${ACTIVITY_TX_LIMIT} transactions and this agreement has ${txs}, so the list may be cut short` };
  return {
    events: list.map((e) => {
      const tx = e.tx as string;
      const at = typeof e.key === "string" && e.key.startsWith(`${tx}:`) ? e.key.slice(tx.length + 1) : "";
      return at ? { tx, event: e.event as string, emitted: at } : { tx, event: e.event as string };
    }),
  };
}

const eventKey = (tx: string | null, event: string, emitted?: string) => `${tx} ${event}${emitted ? ` ${emitted}` : ""}`;
function emittedOf(e: BlackboxEntry): string | undefined {
  const c = isObj(e.record) && isObj(e.record.chain) ? e.record.chain : null;
  return c && typeof c.receipt_id === "string" && typeof c.log_index === "number" ? `${c.receipt_id}:${c.log_index}` : undefined;
}

/** Whether the file holds a receipt for every event the agreement emitted on chain (by transaction, event and, when
 *  the event list carries it, the receipt and log line that emitted it). */
export function completeness(entries: readonly BlackboxEntry[], events?: readonly ChainEvent[] | null, unread?: string): Completeness {
  if (!events) return { status: "not checked", detail: `needs a chain read: ${unread ?? "the agreement's events were not read"}, so a receipt left out of the file is not caught`, missing: [] };
  const held = new Set<string>();
  for (const e of entries) {
    if (e.source !== "chain") continue;
    held.add(eventKey(e.tx, e.what));
    const at = emittedOf(e);
    if (at) held.add(eventKey(e.tx, e.what, at));
  }
  const seen = new Set<string>();
  const missing = events.filter((e) => {
    const k = eventKey(e.tx, e.event, e.emitted);
    if (held.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const total = new Set(events.map((e) => eventKey(e.tx, e.event, e.emitted))).size;
  return missing.length
    ? { status: "fail", detail: `${missing.length} of the agreement's on-chain events ${missing.length === 1 ? "has" : "have"} no receipt in the file: ${missing.slice(0, 5).map((m) => `${m.event} (tx ${short(m.tx)})`).join(", ")}${missing.length > 5 ? ", …" : ""}`, missing }
    : { status: "pass", detail: `every one of the agreement's ${total} on-chain events has its receipt in the file`, missing };
}

/** A report's status and `ok` with completeness folded in: a left-out event fails the recording, and an unchecked
 *  completeness keeps it from reading `pass`. */
export function withCompleteness<T extends Pick<BlackboxReport, "ok" | "status">>(r: T, c: Completeness): T & { completeness: Completeness } {
  const status: BlackboxStatus = c.status === "fail" ? "fail" : r.status === "pass" && c.status !== "pass" ? "not checked" : r.status;
  return { ...r, ok: r.ok && c.status !== "fail", status, completeness: c };
}

/** Whether the file carries every record of its log slice: `pass` when each link from `from` to the head has its
 *  record in the file (in `entries` or `rest`), so none about the agreement was left out between them. */
export interface LogCompleteness { status: BlackboxStatus; detail: string }

/** What no check covers about a slice's completeness, said whenever a recording holds one: the records outside its
 *  range, and, when the slice carries only links for some entries, the records among them. */
export function logCompletenessNote(log: Pick<NonNullable<BlackboxReport["log"]>, "from" | "head_seq" | "complete">): string {
  return log.complete.status === "pass"
    ? `log completeness covers entries ${log.from}..${log.head_seq} only: a log record about the agreement sealed before entry ${log.from} or after ${log.head_seq} is outside the slice and is not caught`
    : `log completeness: ${log.complete.status}: ${log.complete.detail}`;
}

/** The slice with its checkpoints replaced by those read from the notary on chain (for its own log only). */
export const withCheckpoints = (seg: LogSegment, notary: { contract: string; account: string }, onChain: readonly LogCheckpoint[]): LogSegment =>
  ({ ...seg, notary, checkpoints: onChain.filter((c) => c.log === seg.log).map((c) => ({ ...c, contract: c.contract ?? notary.contract })) });

export interface Recording {
  schema: typeof BLACKBOX_SCHEMA;
  subject: { agreement: string; network: Network };
  /** When the recorder assembled the file (its own clock; not checked). */
  recorded_at: string;
  receipts: AccordReceipt[];
  log: LogSegment | null;
  /** What the recorder knew of and could not include, in its own words (not checked). */
  gaps: { what: string; reason: string }[];
}

export type BlackboxStatus = "pass" | "fail" | "not checked";
export interface BlackboxCheck { name: string; status: BlackboxStatus; detail: string }

export interface BlackboxEntry {
  source: "chain" | "log";
  /** The record's schema: `accord.change.v1`, `accord.action.v1` or `accord.inference.v1`. */
  schema: string;
  /** The on-chain event (`payment_refused`), or the log record's kind (`agent.intent`, `params`, `inference`). */
  what: string;
  ref: string;
  /** When it happened: the block's time for an event, the sealer's time for a log record. */
  at: string | null;
  /** The block height (chain) or the sequence number in the log (log). */
  position: number | null;
  tx: string | null;
  binding_hash: string;
  /** `agreement`: a record of this agreement; `context`: a service's configuration while it ran. */
  about: "agreement" | "context";
  status: BlackboxStatus;
  /** Why the entry is not a pass, in one line; empty on a pass. */
  reason: string;
  checks: BlackboxCheck[];
  /** The head a chain receipt's proofs lead to: compare its hash with any NEAR node to trust the receipt. */
  head: { height: number; hash: string; producers_hash: string } | null;
  /** A negotiation's model attestation: the model, and whether the raw report is carried (and checked against the
   *  sha256 the enclave signed) or only its sha256 is. Null where no model ran. */
  attestation: { model: string; report: "carried" | "sha256 only"; evidence_sha256?: string } | null;
  /** The record itself, for the page to show what it says. */
  record: unknown;
}

export interface BlackboxReport {
  /** No entry fails and the file is a well-formed recording. */
  ok: boolean;
  /** `fail` if any entry fails, `pass` if every entry passes, else `not checked`. */
  status: BlackboxStatus;
  agreement: string;
  network: Network | null;
  entries: BlackboxEntry[];
  counts: { pass: number; fail: number; not_checked: number };
  /** Log records with no signature: each may pass, but the recording is then only partly checked. */
  unsigned: number;
  /** Whether every on-chain event of the agreement has its receipt in the file. */
  completeness: Completeness;
  log: {
    name: string; from: number; head_seq: number; head: string; entries: number;
    /** Whether every entry of the slice has its record in the file (`logCompletenessNote` says what it leaves out). */
    complete: LogCompleteness;
    /** The newest notary checkpoint the slice reaches, if any. */
    anchored: { seq: number; head: string; tx?: string; contract?: string; account?: string; block?: number } | null;
    checkpoints: number;
  } | null;
  /** Problems with the file itself (not with one entry). */
  problems: string[];
  /** What no check covers, said plainly. */
  unchecked: string[];
  gaps: Recording["gaps"];
}

const STATUS: Record<ReceiptStatus, BlackboxStatus> = { pass: "pass", fail: "fail", absent: "not checked" };
const sigHash = (sig: ReceiptSignature | null): string | null => (sig ? jcsSha256(sig) : null);
const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** A file holds a recording when its schema says so. */
export const isRecording = (file: unknown): file is Recording => isObj(file) && file.schema === BLACKBOX_SCHEMA;

/** The time a receipt's event was committed, from its block (nanoseconds since the epoch). */
function receiptTime(r: AccordReceipt): string | null {
  try {
    const ns = BigInt(String(r.record?.chain?.timestamp_ns ?? ""));
    return ns > 0n ? new Date(Number(ns / 1_000_000n)).toISOString() : null;
  } catch {
    return null;
  }
}

/** One on-chain receipt as a Black Box entry: the seven domains, with `absent` read as `not checked`. */
/** Release 8 and later: the sha256 of the run's evidence file (accord.evidence.v1) as the signed output binds it. */
function evidenceOf(r: AccordReceipt): { evidence_sha256?: string } {
  try {
    const out: unknown = typeof r.evidence?.job_output === "string" ? JSON.parse(r.evidence.job_output) : null;
    const sha = isObj(out) && isObj(out.model) ? out.model.evidence_sha256 : undefined;
    return typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha) ? { evidence_sha256: sha } : {};
  } catch {
    return {};
  }
}

export function checkChainReceipt(r: AccordReceipt, subject: Recording["subject"], opts: VerifyReceiptOptions = {}): BlackboxEntry {
  const v: ReceiptVerdict = verifyReceipt(r, opts);
  const checks: BlackboxCheck[] = v.domains.map((d) => ({ name: d.name, status: STATUS[d.status], detail: d.detail }));
  const rec = (isObj(r) && isObj(r.record) ? r.record : {}) as Partial<AccordReceipt["record"]>;
  if (rec.agreement !== subject.agreement) {
    checks.unshift({ name: "subject", status: "fail", detail: `the receipt is about ${String(rec.agreement ?? "nothing")}, not ${subject.agreement}` });
  } else if (rec.network !== subject.network) {
    checks.unshift({ name: "subject", status: "fail", detail: `the receipt is a ${String(rec.network)} record; the recording is ${subject.network}` });
  }
  const failed = checks.find((c) => c.status === "fail");
  // verdict.ok needs binding, inclusion and witnesses to pass: when it is not ok and nothing failed, one of them could
  // not run (a head with no producers, say), so the entry is not checked rather than a pass
  const required = checks.find((c) => ["binding", "inclusion", "witnesses"].includes(c.name) && c.status !== "pass");
  const status: BlackboxStatus = failed ? "fail" : v.ok ? "pass" : "not checked";
  return {
    source: "chain",
    schema: String(rec.schema ?? RECEIPT_SCHEMA),
    what: v.record.event || "not a receipt",
    ref: v.record.ref,
    at: receiptTime(r),
    position: v.record.block_height,
    tx: v.record.tx_hash || null,
    binding_hash: String(r?.binding_hash ?? ""),
    about: "agreement",
    status,
    reason: failed ? `${failed.name}: ${failed.detail}` : status === "pass" ? "" : required ? `${required.name}: ${required.detail}` : "",
    checks,
    head: v.head,
    attestation: isObj(r?.attestation) ? { model: String(r.attestation.model ?? ""), report: typeof r.attestation.report === "string" && r.attestation.report ? "carried" : "sha256 only", ...evidenceOf(r) } : null,
    record: rec,
  };
}

/** What a log record is about: this agreement, a service's configuration (context), or neither. */
function aboutOf(record: Record<string, unknown>, agreement: string): BlackboxEntry["about"] | null {
  const data = isObj(record.data) ? record.data : null;
  const actor = isObj(record.actor) ? record.actor : null;
  if (data?.agreement === agreement || actor?.account === agreement) return "agreement";
  if (record.schema === "accord.change.v1" && typeof record.ref === "string" && record.ref.startsWith("service:")) return "context";
  return null;
}

function logWhat(record: Record<string, unknown>): string {
  if (record.schema === "accord.inference.v1") return "inference";
  return String(record.kind ?? "record");
}

interface SegmentCheck {
  entries: BlackboxEntry[];
  problems: string[];
  summary: NonNullable<BlackboxReport["log"]>;
}

/**
 * The log slice checked: each entry's record hashes to its binding hash and to its link (binding), its signature
 * verifies and comes from a pinned key (signature), walking the links from `prev` reproduces its entry hash and its
 * `prev` (chain), and a checkpoint read from the notary at or after it is reached by the walk (anchor). Without a
 * notary read, or before a checkpoint covers it, anchor reads `not checked`: until then whoever keeps the log could
 * rewrite it.
 */
export function checkLogSegment(seg: LogSegment, subject: Recording["subject"], o: Pick<BlackboxOptions, "notary" | "unread" | "trustedKeys"> = {}): SegmentCheck {
  const problems: string[] = [];
  const empty = (why: string): SegmentCheck => ({ entries: [], problems: [why], summary: { name: String(seg?.log ?? ""), from: 0, head_seq: -1, head: "", entries: 0, complete: { status: "not checked", detail: why }, anchored: null, checkpoints: 0 } });
  if (!isObj(seg) || typeof seg.log !== "string" || !Number.isInteger(seg.from) || seg.from < 0 || typeof seg.prev !== "string" || !Array.isArray(seg.links) || !Array.isArray(seg.entries)) {
    return empty("the log slice is malformed");
  }
  if (seg.links.length === 0) return empty("the log slice has no links");
  if (seg.links.length > MAX_BLACKBOX_LINKS) return empty(`the log slice has ${seg.links.length} links, more than ${MAX_BLACKBOX_LINKS}`);
  if (seg.rest !== undefined && !Array.isArray(seg.rest)) return empty("the log slice's rest is not a list");
  const rest = seg.rest ?? [];
  if (seg.entries.length + rest.length > MAX_BLACKBOX_LOG_ENTRIES) return empty(`the log slice has ${seg.entries.length + rest.length} entries, more than ${MAX_BLACKBOX_LOG_ENTRIES}`);
  if (seg.from === 0 && seg.prev !== LOG_GENESIS) problems.push("the slice starts the log but its prev is not the genesis hash");

  // walk the links: hashes[i] is the entry hash at seq from + i
  const hashes: string[] = [];
  let h = seg.prev;
  for (let i = 0; i < seg.links.length; i++) {
    const l = seg.links[i]!;
    h = jcsSha256({ log: seg.log, seq: seg.from + i, prev: h, binding_hash: String(l?.binding_hash ?? ""), sig_hash: l?.sig_hash ?? null });
    hashes.push(h);
  }
  const headSeq = seg.from + seg.links.length - 1;
  const hashAt = (seq: number) => (seq === seg.from - 1 ? seg.prev : hashes[seq - seg.from]);

  // checkpoints: each one inside the slice must be reached; the newest reached one anchors every entry at or below it
  let anchored: SegmentCheck["summary"]["anchored"] = null;
  const broken: number[] = [];
  const notary = o.notary;
  const cps = [...(notary?.checkpoints ?? [])].filter((c) => isObj(c) && c.log === seg.log && Number.isInteger(c.seq)).sort((a, b) => a.seq - b.seq);
  for (const c of cps) {
    if (c.seq < seg.from || c.seq > headSeq) continue; // outside the slice: nothing here to compare it with
    if (hashAt(c.seq) === c.head) anchored = { seq: c.seq, head: c.head, ...(c.tx ? { tx: c.tx } : {}), contract: notary!.contract, account: notary!.account, ...(typeof c.block === "number" ? { block: c.block } : {}) };
    else broken.push(c.seq);
  }
  const beyond = cps.find((c) => c.seq > headSeq);
  const trusted = new Set(o.trustedKeys ?? LOG_SIGNERS[subject.network] ?? []);

  const seen = new Set<number>();
  const entries = seg.entries.map((e): BlackboxEntry => {
    if (!isObj(e)) throw new Error("a log entry is not an object");
    const record = (isObj(e) && isObj(e.record) ? e.record : {}) as Record<string, unknown>;
    const checks: BlackboxCheck[] = [];
    const seq = isObj(e) && Number.isInteger(e.seq) ? (e.seq as number) : -1;
    const inSlice = seq >= seg.from && seq <= headSeq;
    const link = inSlice ? seg.links[seq - seg.from] : undefined;
    if (seen.has(seq)) problems.push(`entry ${seq} appears twice`);
    seen.add(seq);

    let binding: BlackboxStatus = "pass";
    let bindingDetail = `${short(String(e?.binding_hash))} = sha256(JCS(record))`;
    try {
      if (bindingHash(record as never) !== e.binding_hash) { binding = "fail"; bindingDetail = "the record does not hash to its binding hash: it was edited"; }
      else if (!link || link.binding_hash !== e.binding_hash) { binding = "fail"; bindingDetail = "the record's binding hash is not the one the chain holds at its position"; }
    } catch {
      binding = "fail";
      bindingDetail = "the record has no JSON form";
    }
    checks.push({ name: "binding", status: binding, detail: bindingDetail });

    if (e.sig) {
      const good = verifySignature(String(e.binding_hash), e.sig) && (!link || link.sig_hash === sigHash(e.sig));
      const known = isObj(e.sig) && trusted.has(String(e.sig.public_key));
      checks.push({
        name: "signature",
        status: good && known ? "pass" : "fail",
        detail: !good ? "the signature does not verify, or is not the one the chain holds" : known ? `ed25519 by ${short(e.sig.public_key, 16)} over its binding hash` : `signed by ${short(String(e.sig.public_key), 16)}, not a key this check trusts`,
      });
    } else {
      checks.push({ name: "signature", status: "not checked", detail: "unsigned: the service that sealed it held no receipt key" });
    }

    let chain: BlackboxStatus = "pass";
    let chainDetail = `entry ${seq} chains to the head at ${headSeq} (${short(hashes.at(-1)!, 12)})`;
    if (!inSlice) { chain = "fail"; chainDetail = `entry ${seq} is outside the slice ${seg.from}..${headSeq}`; }
    else if (e.log !== seg.log) { chain = "fail"; chainDetail = `the entry belongs to log ${String(e.log)}, not ${seg.log}`; }
    else {
      let own = "";
      try { own = entryHash(e); } catch { own = ""; }
      if (own !== e.entry_hash) { chain = "fail"; chainDetail = "the entry hash does not cover this entry"; }
      else if (e.prev !== hashAt(seq - 1)) { chain = "fail"; chainDetail = "its prev is not the entry hash before it in the chain"; }
      else if (hashAt(seq) !== e.entry_hash) { chain = "fail"; chainDetail = "walking the chain does not reach this entry's hash"; }
    }
    checks.push({ name: "chain", status: chain, detail: chainDetail });

    const cut = broken.find((b) => b >= seq);
    if (cut !== undefined) checks.push({ name: "anchor", status: "fail", detail: `the chain does not reach the notary's checkpoint at ${cut}: the log was rewritten` });
    else if (anchored && anchored.seq >= seq) checks.push({ name: "anchor", status: "pass", detail: `reaches the notary checkpoint at ${anchored.seq}${anchored.tx ? ` (tx ${short(anchored.tx)})` : ""}${anchored.contract ? ` on ${anchored.contract} by ${anchored.account}${isHosted({ contract: anchored.contract, account: anchored.account ?? "" }, subject.network) ? "" : " (a notary this check was told to trust, not Accord's hosted one)"}` : ""}${anchored.block !== undefined ? ` in block ${anchored.block}` : ""}` });
    else if (notary && beyond) checks.push({ name: "anchor", status: "not checked", detail: `the slice ends at ${headSeq}, before the notary's checkpoint at ${beyond.seq}: the file does not carry the links to it` });
    else checks.push({ name: "anchor", status: "not checked", detail: !notary ? `needs a notary read: ${o.unread ?? "the checkpoints a file carries are not the notary's word"}` : cps.length ? `no checkpoint on ${notary.contract} at or after entry ${seq} yet: until one is written, whoever keeps the log could rewrite it` : `no checkpoint of ${seg.log} on ${notary.contract}: until one is written, whoever keeps the log could rewrite it` });

    const about = aboutOf(record, subject.agreement);
    if (!about) checks.unshift({ name: "subject", status: "fail", detail: `the record is about neither ${subject.agreement} nor a service's configuration` });

    const failed = checks.find((c) => c.status === "fail");
    const pending = checks.find((c) => c.status === "not checked" && c.name !== "signature");
    const status: BlackboxStatus = failed ? "fail" : pending ? "not checked" : "pass";
    return {
      source: "log",
      schema: String(record.schema ?? ""),
      what: logWhat(record),
      ref: String(record.ref ?? ""),
      at: typeof record.at === "string" ? record.at : null,
      position: seq,
      tx: isObj(record.data) && typeof record.data.tx_hash === "string" ? record.data.tx_hash : null,
      binding_hash: String(e?.binding_hash ?? ""),
      about: about ?? "agreement",
      status,
      reason: failed ? `${failed.name}: ${failed.detail}` : pending ? `${pending.name}: ${pending.detail}` : "",
      checks,
      head: null,
      attestation: null,
      record,
    };
  });

  // completeness: every link from `from` to the head has its record in the file. A `rest` record must be the one the
  // chain holds at its position and about neither this agreement (that one belongs in `entries`) nor nothing checkable
  const covered = new Set<number>();
  entries.forEach((e) => { if (e.position !== null && e.checks.some((c) => c.name === "binding" && c.status === "pass")) covered.add(e.position); });
  let others = 0;
  for (const r of rest) {
    const seq = isObj(r) && Number.isInteger(r.seq) ? (r.seq as number) : -1;
    const record = isObj(r) && isObj(r.record) ? r.record : null;
    const link = seq >= seg.from && seq <= headSeq ? seg.links[seq - seg.from] : undefined;
    if (seen.has(seq)) { problems.push(`entry ${seq} appears twice`); continue; }
    seen.add(seq);
    let bound = false;
    try { bound = !!record && !!link && bindingHash(record as never) === r.binding_hash && link.binding_hash === r.binding_hash; } catch { bound = false; }
    if (!bound) { problems.push(`entry ${seq} of the slice's rest is not the record the chain holds at its position`); continue; }
    if (aboutOf(record!, subject.agreement) === "agreement") { problems.push(`entry ${seq} is about ${subject.agreement} but the file carries it apart from the recording's entries`); continue; }
    covered.add(seq);
    others++;
  }
  const total = seg.links.length;
  const linksOnly = total - [...covered].filter((s) => s >= seg.from && s <= headSeq).length;
  const mine = entries.filter((e) => e.about === "agreement").length;
  const complete: LogCompleteness = linksOnly === 0
    ? { status: "pass", detail: `every entry ${seg.from}..${headSeq} of ${seg.log} has its record in the file: ${mine} about the agreement, ${entries.length - mine} configuration, ${others} about neither` }
    : { status: "not checked", detail: `${linksOnly} of the slice's ${total} entries (${seg.from}..${headSeq}) are carried as links only, so a record about the agreement among them would not be caught` };

  return {
    entries,
    problems,
    summary: { name: seg.log, from: seg.from, head_seq: headSeq, head: hashes.at(-1)!, entries: seg.entries.length, complete, anchored, checkpoints: cps.length },
  };
}

const short = (s: string, n = 8) => (s.length > n + 2 ? `${s.slice(0, n)}…` : s);

/** Entries in time order: by time where both have one, chain events before log records at the same moment. */
function byTime(a: BlackboxEntry, b: BlackboxEntry): number {
  if (a.at && b.at && a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.source !== b.source) return a.source === "chain" ? -1 : 1;
  return (a.position ?? 0) - (b.position ?? 0);
}

/** Rolls entries up into the report's counts and status. An unsigned log record passes as an entry, but the
 *  recording is then only partly checked: its status is never `pass`. */
export function summarise(entries: BlackboxEntry[]): Pick<BlackboxReport, "counts" | "status" | "unsigned"> {
  const counts = { pass: 0, fail: 0, not_checked: 0 };
  let unsigned = 0;
  for (const e of entries) {
    if (e.status === "pass") counts.pass++;
    else if (e.status === "fail") counts.fail++;
    else counts.not_checked++;
    if (e.source === "log" && e.checks.some((c) => c.name === "signature" && c.status === "not checked")) unsigned++;
  }
  const status: BlackboxStatus = counts.fail ? "fail" : entries.length && counts.pass === entries.length && !unsigned ? "pass" : "not checked";
  return { counts, status, unsigned };
}

/**
 * Checks a whole recording with no network of its own: the log's anchor is checked only against `opts.notary`, the
 * checkpoints the caller read from the notary contract. Never throws: a file that is not a recording is a report with
 * a problem and no entries.
 */
export function verifyRecording(file: unknown, opts: BlackboxOptions = {}): BlackboxReport {
  const unchecked = ["recorded_at and gaps are the recorder's own notes: no check covers them"];
  const bad = (why: string): BlackboxReport => ({
    ok: false, status: "fail", agreement: "", network: null, entries: [], counts: { pass: 0, fail: 0, not_checked: 0 }, unsigned: 0,
    completeness: completeness([], null, "the file is not a recording"),
    log: null, problems: [why], unchecked, gaps: [],
  });
  if (!isRecording(file)) return bad(`not a recording: the schema is not ${BLACKBOX_SCHEMA}`);
  const f = file as Recording;
  if (!isObj(f.subject) || typeof f.subject.agreement !== "string" || (f.subject.network !== "testnet" && f.subject.network !== "mainnet" && f.subject.network !== "sandbox")) {
    return bad("the recording names no agreement and network");
  }
  if (!Array.isArray(f.receipts)) return bad("the recording's receipts are not a list");
  if (f.receipts.length > MAX_BLACKBOX_RECEIPTS) return bad(`${f.receipts.length} receipts in one recording, more than ${MAX_BLACKBOX_RECEIPTS}`);
  try {
    return checkRecording(f, opts, unchecked);
  } catch (e) {
    return bad(`the recording is malformed: ${(e as Error).message}`);
  }
}

function checkRecording(f: Recording, opts: BlackboxOptions, unchecked: string[]): BlackboxReport {
  const problems: string[] = [];
  const entries = f.receipts.map((r) => checkChainReceipt(r, f.subject, opts));
  const dup = new Set<string>();
  for (const e of entries) {
    if (dup.has(e.binding_hash)) problems.push(`the receipt ${short(e.binding_hash, 16)} appears twice`);
    dup.add(e.binding_hash);
  }
  let log: BlackboxReport["log"] = null;
  if (f.log !== null && f.log !== undefined) {
    const s = checkLogSegment(f.log, f.subject, opts);
    entries.push(...s.entries);
    problems.push(...s.problems);
    log = s.summary;
  }
  entries.sort(byTime);
  const { counts, status, unsigned } = summarise(entries);
  const gaps = Array.isArray(f.gaps) ? f.gaps.filter(isObj).map((g) => ({ what: String(g.what ?? ""), reason: String(g.reason ?? "") })) : [];
  const fileStatus: BlackboxStatus = problems.length ? "fail" : status;
  if (log) unchecked.push(logCompletenessNote(log));
  return withCompleteness({
    ok: problems.length === 0 && counts.fail === 0 && entries.length > 0,
    status: entries.length ? fileStatus : problems.length ? "fail" : "not checked",
    agreement: f.subject.agreement, network: f.subject.network, entries, counts, unsigned, log, problems, unchecked, gaps,
  }, completeness(entries, opts.events, opts.eventsUnread));
}

/** The CLI's last line: `blackbox: ok · 12 entries · 8 pass · 0 fail · 4 not checked` (and `· 2 unsigned`, partly checked). */
export function recordingSummary(r: BlackboxReport): string {
  return `blackbox: ${r.ok ? "ok" : "not ok"} · ${r.entries.length} entries · ${r.counts.pass} pass · ${r.counts.fail} fail · ${r.counts.not_checked} not checked${r.unsigned ? ` · ${r.unsigned} unsigned (partly checked)` : ""}${r.completeness.missing.length ? ` · ${r.completeness.missing.length} missing` : ""}`;
}

/** One line per entry and one per check that is not a pass, the way the CLI prints a recording. */
export function formatRecording(r: BlackboxReport): string[] {
  const out = [`blackbox  ${r.agreement || "?"} · ${r.network ?? "?"} · ${r.entries.length} entries`];
  r.entries.forEach((e, i) => {
    const where = e.source === "chain" ? `block ${e.position ?? "?"}` : `log ${e.position ?? "?"}`;
    out.push(`  ${String(i + 1).padStart(3, "0")} ${e.status.padEnd(12)}${e.source.padEnd(6)}${e.what} · ${e.ref} · ${where}${e.tx ? ` · tx ${e.tx}` : ""}`);
    // a passing entry prints nothing more; any other prints every check that did not pass
    if (e.status !== "pass") for (const c of e.checks) if (c.status !== "pass") out.push(`        ${c.name.padEnd(12)}${c.status.padEnd(12)}${c.detail}`);
  });
  if (r.log) {
    out.push(`  log       ${r.log.name} · entries ${r.log.from}..${r.log.head_seq} · head ${r.log.head.slice(0, 16)}… · ${r.log.anchored ? `anchored at ${r.log.anchored.seq}` : "no notary checkpoint reached"}`);
    out.push(`  log-complete ${r.log.complete.status} · ${r.log.complete.detail}`);
  }
  out.push(`  complete  ${r.completeness.status} · ${r.completeness.detail}`);
  for (const g of r.gaps) out.push(`  gap       ${g.what}: ${g.reason}`);
  for (const p of r.problems) out.push(`  problem   ${p}`);
  for (const u of r.unchecked) out.push(`  note      ${u}`);
  out.push(recordingSummary(r));
  return out;
}

/**
 * Builds a log slice for a recording from the entries of one log, contiguous from `entries[0]` to the head: the
 * links of every entry, the full entries `pick` selects, and the checkpoints. `prev` is the entry hash before
 * `entries[0]` (the genesis hash when it is the first). With `rest`, every entry `pick` leaves out is carried in full
 * too (`LogSegment.rest`), so a checker can see none of them is about the agreement.
 */
export function logSegment(entries: readonly LogEntry[], pick: (e: LogEntry) => boolean, checkpoints: readonly LogCheckpoint[], prev?: string, o: { rest?: boolean } = {}): LogSegment | null {
  if (!entries.length) return null;
  const first = entries[0]!;
  entries.forEach((e, i) => {
    if (e.log !== first.log || e.seq !== first.seq + i) throw new Error(`entries are not contiguous at ${e.seq}`);
  });
  const p = prev ?? (first.seq === 0 ? LOG_GENESIS : first.prev);
  if (!HEX64.test(p)) throw new Error("prev is not an entry hash");
  return {
    log: first.log,
    from: first.seq,
    prev: p,
    links: entries.map((e) => ({ binding_hash: e.binding_hash, sig_hash: sigHash(e.sig) })),
    entries: entries.filter(pick),
    ...(o.rest ? { rest: entries.filter((e) => !pick(e)) } : {}),
    checkpoints: checkpoints.filter((c) => c.log === first.log),
  };
}

/** Whether a log entry belongs in an agreement's recording, and how. */
export const recordingRole = (e: Pick<LogEntry, "record">, agreement: string): BlackboxEntry["about"] | null =>
  aboutOf(e.record as unknown as Record<string, unknown>, agreement);
