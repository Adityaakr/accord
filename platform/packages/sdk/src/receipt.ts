// `accord.receipt.v1` (INTERFACES.md section 16; docs/receipts.md): one Accord event as a portable file anyone can check
// offline. The record is built from what the chain already holds: the NEP-297 event the agreement emitted, the
// transaction that caused it, the signed enclave job output where there is one, the release that names the job keys,
// and NEAR light-client proofs that put the event's outcome under a final block approved by NEAR's block producers.
//
// The seven checks are named after CooL's verify domains (northwindcipher.com/docs/verifier-reference), each answered
// with NEAR's own mechanism: binding (sha256 over JCS), signature (the enclave key's ed25519 and the model's EIP-191
// signatures), inclusion (light-client Merkle paths), witnesses (block producers' approvals of the head), attestation
// (the run's attestation as the enclave verified and signed it), enclave (the job key is the release's) and anchor (the
// NEAR block). `verifyReceipt` is pure: no network, no clock. Browser-safe.

import { ed25519 } from "@noble/curves/ed25519";
import { base58Decode as baseDecode } from "./base58.js";
import { checkResponses, recoverEip191, responseText, type ResponseRecord } from "./eip191.js";
import { jcs, jcsSha256, sha256Hex, signedBytes } from "./hash.js";
import { fromBase64 } from "./bytes.js";
import {
  checkApprovals, checkOutcomeProof, producersHash, b58, blockHash, type BlockProducer, type LightClientBlock, type LightClientProof,
} from "./nearproof.js";
import type { Network, Release } from "./types.js";

export const RECEIPT_SCHEMA = "accord.receipt.v1";
export type RecordSchema = "accord.change.v1" | "accord.action.v1" | "accord.inference.v1";
export type JobName = "sealed_table" | "payee" | "observer";

/** What the record says happened: every field is bound by `binding_hash`. */
export interface ReceiptRecord {
  schema: RecordSchema;
  /** CooL-style kind: `agent-permission`, `policy`, `prompt`, `negotiation`, `payee-proof`, `observation`, `payment`, ... */
  kind: string;
  /** The Accord event name as emitted (`agent_key_revoked`). */
  event: string;
  /** What the record is about, inside its agreement: `a13.accord-v2.testnet#agent-key`. */
  ref: string;
  network: Network;
  /** The account whose receipt emitted the event: the agreement. */
  agreement: string;
  /** The event's data exactly as logged. */
  data: Record<string, unknown>;
  /** For a change: the state before and after, public values or salted hashes, never a mandate's plaintext. */
  change: { before: unknown; after: unknown } | null;
  /** The account that signed the transaction (the delegate's sender for a relayed call), and its key as the RPC reports it. */
  actor: { account: string; public_key: string | null; relayed_by: string | null };
  /** What triggered an automatic change, such as the refusal behind a key revoked by the refusal limit. */
  cause: Record<string, unknown> | null;
  chain: {
    tx_hash: string;
    receipt_id: string;
    log_index: number;
    /** The block whose header commits the event's outcome (the block after the one that executed it). */
    block_hash: string;
    block_height: number;
    timestamp_ns: string;
  };
  release: { factory: string; version: number } | null;
  /** The signed enclave job output attached as evidence, by its sha256. */
  job: { name: JobName; output_sha256: string } | null;
}

/** A transaction as the RPC's `tx` view reports it. */
export interface TxView {
  hash: string;
  signer_id: string;
  public_key: string;
  nonce: number | string;
  receiver_id: string;
  actions: unknown[];
  signature: string;
  priority_fee?: number;
}

export interface AccordReceipt {
  schema: typeof RECEIPT_SCHEMA;
  record: ReceiptRecord;
  /** `sha256:<hex>` of JCS(record). */
  binding_hash: string;
  evidence: {
    /** The EVENT_JSON line exactly as logged. */
    log: string;
    transaction: TxView;
    /** The signed job output text (JSON with `sig`), when the event carries an enclave result. */
    job_output: string | null;
    /** The release record the agreement runs, read from its factory's state when the receipt was built. */
    release: (Release & { factory: string }) | null;
  };
  inclusion: {
    /** The head every proof leads to: a final block's light header and the approvals of the block two after it. */
    head: LightClientBlock;
    /** Light-client proofs from the transaction's outcome to the event's receipt outcome, each a child of the one before. */
    path: LightClientProof[];
  };
  witnesses: { epoch_id: string; producers: BlockProducer[] };
  /** The run's model attestation, for a negotiation: the report's sha256 the enclave signed, and the raw report if kept. */
  attestation: { model: string; nonce: string; report_sha256: string; report: string | null } | null;
  built: { at: string; by: string; rpc: string[] };
}

// ---------------------------------------------------------------------------------------------------------------
// Classification: which record each event makes.

interface Spec { schema: RecordSchema; kind: string; ref: (d: Record<string, unknown>) => string; job?: JobName }

const v = (x: unknown) => (typeof x === "number" || typeof x === "string" ? String(x) : "?");
const change = (kind: string, ref: (d: Record<string, unknown>) => string): Spec => ({ schema: "accord.change.v1", kind, ref });
const action = (kind: string, ref: (d: Record<string, unknown>) => string): Spec => ({ schema: "accord.action.v1", kind, ref });
const inference = (kind: string, ref: (d: Record<string, unknown>) => string, job?: JobName): Spec => ({ schema: "accord.inference.v1", kind, ref, job });

export const RECEIPT_EVENTS: Record<string, Spec> = {
  agreement_created: change("policy", () => "params"),
  mandate_committed: change("prompt", (d) => `mandate/${v(d.role)}`),
  terms_approved: change("policy", () => "terms"),
  executing: change("policy", () => "terms"),
  cancelled: change("policy", () => "state"),
  agent_key_installed: change("agent-permission", () => "agent-key"),
  agent_key_revoked: change("agent-permission", () => "agent-key"),
  recipient_proposed: change("agent-permission", (d) => `recipient/v${v(d.version)}`),
  recipient_approved: change("agent-permission", (d) => `recipient/v${v(d.version)}`),
  recipient_accepted: change("agent-permission", (d) => `recipient/v${v(d.version)}`),
  recipient_active: change("agent-permission", (d) => `recipient/v${v(d.version)}`),
  recipient_change_cancelled: change("agent-permission", (d) => `recipient/v${v(d.version)}`),
  exception_requested: change("policy", (d) => `exception/${v(d.id)}`),
  exception_approved: change("policy", (d) => `exception/${v(d.id)}`),
  exception_rejected: change("policy", (d) => `exception/${v(d.id)}`),
  mutual_close_requested: change("policy", () => "close"),
  closing_cleared: change("policy", () => "close"),
  negotiation_requested: action("negotiation", () => "negotiation"),
  terms_proposed: inference("negotiation", () => "negotiation", "sealed_table"),
  no_deal: inference("negotiation", () => "negotiation", "sealed_table"),
  negotiation_failed: inference("negotiation", () => "negotiation"),
  recipient_proven: inference("payee-proof", (d) => `recipient/v${v(d.version)}`, "payee"),
  recipient_proof_failed: inference("payee-proof", (d) => `recipient/v${v(d.version)}`),
  observation_recorded: inference("observation", (d) => `period/${v(d.period)}/slot/${v(d.slot)}`, "observer"),
  observation_conflict: inference("observation", (d) => `period/${v(d.period)}/slot/${v(d.slot)}`),
  act_refused: action("refusal", (d) => `refusal/${v(d.seq)}`),
  payment_sent: action("payment", (d) => `payment/${v(d.payment_id)}`),
  payment_settled: action("payment", (d) => `payment/${v(d.payment_id)}`),
  payment_failed: action("payment", (d) => `payment/${v(d.payment_id)}`),
  duplicate_payment: action("payment", (d) => `item/${v(d.item)}`),
  lock_resolved: action("payment", (d) => `payment/${v(d.payment_id)}`),
  delivery_submitted: action("delivery", (d) => `item/${v(d.item)}`),
  delivery_accepted: action("delivery", (d) => `item/${v(d.item)}`),
  delivery_disputed: action("delivery", (d) => `item/${v(d.item)}`),
  item_reserved: action("funds", (d) => `item/${v(d.item)}`),
  item_unfunded: action("funds", (d) => `item/${v(d.item)}`),
  funded: action("funds", () => "escrow"),
  settled: action("funds", () => "escrow"),
  refund_failed: action("funds", () => "escrow"),
  near_withdrawn: action("funds", () => "near"),
  period_closed: action("period", (d) => `period/${v(d.period)}`),
  period_resolved: action("period", (d) => `period/${v(d.period)}`),
};

/** The delegate action a relayed transaction carries (its sender is the actor), or undefined. */
export function delegateOf(actions: unknown[]): { sender_id?: string; public_key?: string } | undefined {
  return actions.map((a) => (a as { Delegate?: { delegate_action?: { sender_id?: string; public_key?: string } } } | null)?.Delegate?.delegate_action).find(Boolean);
}

/** A key revoked by the refusal limit or a canary: the refusal logged before it in the same outcome. */
export function causeFor(event: string, d: Record<string, unknown>, logsBefore: string[]): Record<string, unknown> | null {
  if (event !== "agent_key_revoked" || d.reason === "buyer" || d.reason === "replaced") return null;
  const refusal = logsBefore.map(parseAccordLog).reverse().find((x) => x?.event === "act_refused");
  return refusal ? { event: "act_refused", seq: refusal.data.seq, code: refusal.data.code, reason: d.reason } : null;
}

/** The network an agreement's account belongs to, as far as its name says: `.testnet` accounts are testnet's. */
const namesTestnet = (account: string) => account.endsWith(".testnet");

export function specFor(event: string): Spec {
  return RECEIPT_EVENTS[event] ?? action("event", () => event);
}

/** The NEP-297 Accord event in one log line, or null. */
export function parseAccordLog(line: string): { event: string; data: Record<string, unknown> } | null {
  if (!line.startsWith("EVENT_JSON:")) return null;
  try {
    const e = JSON.parse(line.slice("EVENT_JSON:".length)) as { standard?: string; event?: unknown; data?: unknown[] };
    if (e.standard !== "accord" || typeof e.event !== "string") return null;
    const d = Array.isArray(e.data) ? e.data[0] : null;
    return { event: e.event, data: d && typeof d === "object" ? (d as Record<string, unknown>) : {} };
  } catch {
    return null;
  }
}

/** Before and after for a change, from the event and its agreement (public values only; a mandate is its commitment). */
export function changeFor(event: string, d: Record<string, unknown>, agreement: string): { before: unknown; after: unknown } | null {
  switch (event) {
    case "agent_key_installed": return { before: null, after: { public_key: d.public_key, allowance: d.allowance, receiver: agreement, method_names: ["act"] } };
    case "agent_key_revoked": return { before: { public_key: d.public_key }, after: d.reason === "replaced" ? "replaced by the next agent_key_installed" : null };
    case "mandate_committed": return { before: null, after: { role: d.role, commitment: d.commitment } };
    case "terms_approved": return { before: null, after: { approved_by: d.by, terms_hash: d.terms_hash } };
    case "executing": return { before: "Attested", after: { state: "Executing", terms_hash: d.terms_hash, executing_at: d.executing_at } };
    case "cancelled": return { before: null, after: { state: "Cancelled", by: d.by } };
    case "agreement_created": return { before: null, after: d };
    case "exception_requested": return { before: null, after: { item: d.item, amount: d.amount, waive_evidence: d.waive_evidence, status: "pending" } };
    case "exception_approved": return { before: "pending", after: { item: d.item, amount: d.amount, waive_evidence: d.waive_evidence, status: "approved" } };
    case "exception_rejected": return { before: "pending", after: { item: d.item, status: "rejected" } };
    default:
      if (event.startsWith("recipient_") || event === "mutual_close_requested" || event === "closing_cleared") return { before: null, after: { status: event, ...d } };
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Verification.

/**
 * `pass`, `fail`, or `absent` (nothing to check for this record). CooL also has `pending` (an anchor not yet in
 * Bitcoin); a NEAR block is final before the receipt is built, so v1 never needs it.
 */
export type ReceiptStatus = "pass" | "fail" | "absent";
export const RECEIPT_DOMAINS = ["binding", "signature", "inclusion", "witnesses", "attestation", "enclave", "anchor"] as const;
export type ReceiptDomain = (typeof RECEIPT_DOMAINS)[number];

export interface DomainResult { name: ReceiptDomain; status: ReceiptStatus; detail: string }

export interface ReceiptVerdict {
  /** binding, inclusion and witnesses pass, and signature, attestation and enclave do not fail; anchor does not gate it. */
  ok: boolean;
  binding_hash: string;
  record: { event: string; ref: string; agreement: string; tx_hash: string; block_height: number | null };
  head: { height: number; hash: string; producers_hash: string } | null;
  domains: DomainResult[];
}

export interface VerifyReceiptOptions {
  /** Block hashes you trust (from any NEAR node or explorer): a receipt whose head is one of them has trusted witnesses. */
  trustHeads?: string[];
  /** Producer-set hashes you trust (`producers_hash` as printed); a head approved by one of these sets is trusted. */
  trustProducers?: string[];
}

/** Most outcomes from a transaction to its event that a receipt may carry (the builder follows at most `64` receipts). */
export const MAX_RECEIPT_PATH = 65;
/** Most receipts checked from one file. */
export const MAX_RECEIPTS_PER_FILE = 1000;

const JOB_NAMES: Record<JobName, string> = { sealed_table: "Sealed Table", payee: "Payee", observer: "observer" };
const short = (s: string, n = 8) => (s.length > n + 2 ? `${s.slice(0, n)}…` : s);

function verifyEd25519Text(output: Record<string, unknown>, publicKey: string): boolean {
  const sig = output.sig;
  if (typeof sig !== "string") return false;
  try {
    return ed25519.verify(fromBase64(sig), signedBytes(output), baseDecode(publicKey.replace(/^ed25519:/, "")));
  } catch {
    return false;
  }
}

const isOk = (x: unknown) => x === "ok" || x === true;

/** The model keys the enclave verified for the run: every instance reporting the key passed TDX and GPU, and the gateway passed TDX. */
function verifiedModelKeys(model: Record<string, unknown>): { keys: string[]; why?: string } {
  const gateway = model.gateway as Record<string, unknown> | undefined;
  const candidates = (model.candidates as Record<string, unknown>[] | undefined) ?? [];
  if (!gateway || !isOk(gateway.tdx)) return { keys: [], why: "the gateway's TDX attestation is not marked verified" };
  const byKey = new Map<string, boolean>();
  for (const c of candidates) {
    const k = String(c.signing_address ?? "").toLowerCase();
    byKey.set(k, (byKey.get(k) ?? true) && isOk(c.tdx) && isOk(c.gpu));
  }
  return { keys: [...byKey].filter(([, good]) => good).map(([k]) => k) };
}

/** Checks one receipt with no network: every answer comes from the file and the options. */
/**
 * Checks a receipt in the seven domains with no network. Never throws: a file that is not a well-formed receipt is a
 * verdict whose `binding` fails.
 */
export function verifyReceipt(r: AccordReceipt, opts: VerifyReceiptOptions = {}): ReceiptVerdict {
  try {
    return checkReceipt(r, opts);
  } catch (e) {
    const domains = RECEIPT_DOMAINS.map((d): DomainResult => ({ name: d, status: d === "binding" ? "fail" : "absent", detail: d === "binding" ? `malformed receipt: ${(e as Error).message}` : "not checked: the receipt is malformed" }));
    return { ok: false, binding_hash: String((r as { binding_hash?: unknown } | null)?.binding_hash ?? ""), record: { event: "", ref: "", agreement: "", tx_hash: "", block_height: null }, head: null, domains };
  }
}

function checkReceipt(r: AccordReceipt, opts: VerifyReceiptOptions): ReceiptVerdict {
  const out: DomainResult[] = [];
  const add = (name: ReceiptDomain, status: ReceiptStatus, detail: string) => out.push({ name, status, detail });
  const rec = r?.record;
  if (!r || r.schema !== RECEIPT_SCHEMA || !rec || !r.evidence || !r.inclusion) {
    for (const d of RECEIPT_DOMAINS) add(d, d === "binding" ? "fail" : "absent", d === "binding" ? `not an ${RECEIPT_SCHEMA} receipt` : "not checked: the file is not a receipt");
    return { ok: false, binding_hash: String(r?.binding_hash ?? ""), record: { event: "", ref: "", agreement: "", tx_hash: "", block_height: null }, head: null, domains: out };
  }
  const path = r.inclusion.path ?? [];
  const last = path[path.length - 1]?.outcome_proof;
  const first = path[0]?.outcome_proof;
  let job: Record<string, unknown> | null = null;
  try { job = r.evidence.job_output ? (JSON.parse(r.evidence.job_output) as Record<string, unknown>) : null; } catch { job = null; }

  // binding: the hash over the record, and the record against the evidence it was built from.
  {
    const problems: string[] = [];
    const computed = `sha256:${jcsSha256(rec)}`;
    if (computed !== r.binding_hash) problems.push(`binding hash ${short(r.binding_hash, 15)} ≠ sha256(JCS(record)) ${short(computed, 15)}`);
    const parsed = parseAccordLog(r.evidence.log);
    if (!parsed) problems.push("the evidence log is not an Accord event");
    else {
      if (parsed.event !== rec.event) problems.push(`log event ${parsed.event} ≠ record ${rec.event}`);
      if (jcs(parsed.data) !== jcs(rec.data)) problems.push("log data differs from the record");
    }
    const spec = specFor(rec.event);
    if (spec.schema !== rec.schema || spec.kind !== rec.kind || `${rec.agreement}#${spec.ref(rec.data)}` !== rec.ref) problems.push("schema, kind or ref is not what the event makes");
    if (jcs(changeFor(rec.event, rec.data, rec.agreement)) !== jcs(rec.change)) problems.push("change is not what the event says");
    if (!last || !first) problems.push("no outcomes in the inclusion path");
    else {
      if (last.outcome.logs[rec.chain.log_index] !== r.evidence.log) problems.push(`the event's outcome does not log it at index ${rec.chain.log_index}`);
      if (last.id !== rec.chain.receipt_id) problems.push("the last outcome is not the record's receipt");
      if (last.outcome.executor_id !== rec.agreement) problems.push(`the event was emitted by ${last.outcome.executor_id}, not ${rec.agreement}`);
      if (first.id !== rec.chain.tx_hash || r.evidence.transaction.hash !== rec.chain.tx_hash) problems.push("the first outcome is not the record's transaction");
      if (first.outcome.executor_id !== r.evidence.transaction.signer_id) problems.push("the transaction's outcome was not executed by its signer");
      for (let i = 1; i < path.length; i++) {
        if (!path[i - 1]!.outcome_proof.outcome.receipt_ids.includes(path[i]!.outcome_proof.id)) problems.push(`outcome ${i + 1} is not a receipt of outcome ${i}`);
      }
      const hdr = path[path.length - 1]!.block_header_lite;
      if (jcs(causeFor(rec.event, rec.data, last.outcome.logs.slice(0, rec.chain.log_index))) !== jcs(rec.cause)) problems.push("cause is not what the outcome logged before the event");
      if (rec.chain.block_hash !== last.block_hash || rec.chain.block_height !== Number(hdr.inner_lite.height) || rec.chain.timestamp_ns !== String(hdr.inner_lite.timestamp_nanosec)) problems.push("the record's block is not the proof's");
    }
    const t = r.evidence.transaction;
    const sender = delegateOf(Array.isArray(t.actions) ? t.actions : [])?.sender_id;
    if (sender) {
      if (rec.actor.relayed_by !== t.signer_id || rec.actor.account !== sender || path[1]?.outcome_proof.outcome.executor_id !== sender) problems.push("the actor is not the delegate action's sender whose receipt the path proves");
    } else if (rec.actor.relayed_by !== null || rec.actor.account !== t.signer_id) problems.push("the actor is not the transaction's signer");
    if ((rec.network === "testnet") !== namesTestnet(rec.agreement)) problems.push(`${rec.agreement} is not a ${rec.network} account`);
    if (rec.job) {
      if (!r.evidence.job_output || sha256Hex(r.evidence.job_output) !== rec.job.output_sha256) problems.push("the job output is not the one the record names");
      if (spec.job !== rec.job.name) problems.push(`a ${rec.job.name} output does not belong to ${rec.event}`);
    } else if (r.evidence.job_output) problems.push("a job output is attached that the record does not name");
    const rel = r.evidence.release;
    if (jcs(rec.release) !== jcs(rel ? { factory: rel.factory, version: rel.version } : null)) problems.push("the attached release is not the record's");
    add("binding", problems.length ? "fail" : "pass", problems.length ? problems.join(" · ")
      : `${r.binding_hash.slice(0, 19)}… = sha256(JCS(record)) · ${rec.event} at log ${rec.chain.log_index} of receipt ${short(rec.chain.receipt_id)} · transaction ${short(rec.chain.tx_hash)} from ${t.signer_id}`);
  }

  // inclusion: each outcome's path to its block, each block's path to the head.
  const head = r.inclusion.head;
  let headHash = "";
  try { headHash = b58(blockHash(head)); } catch { headHash = ""; }
  const tooLong = path.length > MAX_RECEIPT_PATH;
  const proofs = tooLong ? [] : path.map((p) => checkOutcomeProof(p, head));
  const bad = proofs.findIndex((p) => !p.ok);
  const included = path.length > 0 && !tooLong && bad < 0 && !!headHash;
  if (path.length === 0) add("inclusion", "absent", "no light-client proofs in the receipt");
  else if (tooLong) add("inclusion", "fail", `${path.length} outcomes in the path, more than ${MAX_RECEIPT_PATH}`);
  else add("inclusion", included ? "pass" : "fail", included
    ? `${path.length} outcome${path.length === 1 ? "" : "s"} (transaction to event) proven under head ${short(headHash)} at height ${head.inner_lite.height}`
    : !headHash ? "the head's light header does not hash" : `outcome ${bad + 1}: ${(proofs[bad] as { why: string }).why}`);

  // witnesses: the head's approvals by the producers the receipt names, and whether you pinned the head or the set.
  const producers = r.witnesses?.producers ?? [];
  const pHash = producers.length ? producersHash(producers) : "";
  {
    const a = checkApprovals(head, producers);
    const pinnedHead = !!headHash && (opts.trustHeads ?? []).includes(headHash);
    const pinnedSet = !!pHash && (opts.trustProducers ?? []).includes(pHash);
    const pct = a.stakeTotal > 0n ? Number((a.stakeSigned * 1000n) / a.stakeTotal) / 10 : 0;
    const epochOk = r.witnesses?.epoch_id === head.inner_lite.epoch_id;
    if (!producers.length) add("witnesses", pinnedHead ? "pass" : "absent", pinnedHead ? `head ${short(headHash)} is one you trust` : "no block producers in the receipt");
    else if (!a.ok || !epochOk) add("witnesses", "fail", !epochOk ? "the producers are not named for the head's epoch" : `${a.why} (${a.signed} of ${a.producers} producers, ${pct}% of stake)`);
    else add("witnesses", "pass", `${a.signed} of ${a.producers} block producers (${pct}% of stake) approved head ${short(headHash)} · ${pinnedHead ? "a head you trust" : pinnedSet ? "a producer set you trust" : `producer set as the receipt names it (producers ${pHash.slice(0, 12)}…): compare head ${short(headHash)} at height ${head.inner_lite.height} with any NEAR node, or pin it`}`);
  }

  // signature, attestation and enclave: the signed job output, when the event carries one.
  const release = r.evidence.release;
  if (!rec.job || !job) {
    const what = specFor(rec.event).schema === "accord.inference.v1" && !rec.job ? "no signed job output for this event (the contract kept none)" : "no enclave output in this event";
    add("signature", "absent", `${what} · the transaction ${short(rec.chain.tx_hash)} was signed by ${rec.actor.account}${rec.actor.public_key ? ` with ${short(rec.actor.public_key, 16)}` : ""}; NEAR checked that signature before inclusion (the RPC's transaction view omits the block hash it covers, so it is not checked again here)`);
    add("attestation", "absent", "no model ran for this event");
    add("enclave", "absent", "no enclave job output in this event");
  } else {
    const key = release?.[rec.job.name]?.signing_pubkey;
    const sigOk = !!key && verifyEd25519Text(job, key);
    const sigProblems: string[] = [];
    if (!key) sigProblems.push("no release key to check the output against");
    else if (!sigOk) sigProblems.push(`the ${JOB_NAMES[rec.job.name]} output's signature does not verify with ${short(key, 16)}`);
    const model = job.model as Record<string, unknown> | undefined;
    const responses = (job.responses as ResponseRecord[] | undefined) ?? [];
    const modelId = typeof model?.id === "string" ? model.id : "";
    let recovered: (string | null)[] = [];
    if (rec.job.name === "sealed_table" && responses.length) {
      recovered = responses.map((x) => recoverEip191(responseText(modelId, x), x.signature));
      const wrong = recovered.findIndex((a, i) => a === null || a !== String(responses[i]!.signer).toLowerCase());
      if (wrong >= 0) sigProblems.push(`model response ${wrong + 1}'s signature ${recovered[wrong] ? `recovers to ${recovered[wrong]}` : "does not recover"}`);
    }
    if (rec.job.name === "sealed_table" && job.outcome === "terms" && jcsSha256(job.terms) !== job.terms_hash) sigProblems.push("terms_hash is not sha256(JCS(terms))");
    add("signature", sigProblems.length ? "fail" : "pass", sigProblems.length ? sigProblems.join(" · ")
      : `${JOB_NAMES[rec.job.name]} output signed by ${short(key!, 16)} (ed25519 over JCS)${responses.length ? ` · ${responses.length} model response${responses.length === 1 ? "" : "s"}, each EIP-191 signature recovered to its recorded signer` : ""}${job.outcome === "terms" ? " · terms_hash recomputed" : ""}`);

    // enclave: the key is the release's for that job, and the output is about this agreement and this event.
    const enc: string[] = [];
    if (!release) enc.push("no release record attached");
    else {
      if (!release[rec.job.name]?.pubkey_task_id && release[rec.job.name]?.pubkey_task_id !== 0) enc.push("the release names no pubkey run for the job");
      if (rec.job.name === "sealed_table" && job.release !== undefined && Number(job.release) !== release.version) enc.push(`the output is for release ${String(job.release)}, not ${release.version}`);
    }
    const about = job.agreement ?? (job.observation as Record<string, unknown> | undefined)?.agreement;
    if (rec.job.name !== "payee" && about !== rec.agreement) enc.push(`the output is about ${String(about)}, not ${rec.agreement}`);
    if (rec.event === "terms_proposed" && (job.terms_hash !== rec.data.terms_hash || job.transcript_hash !== rec.data.transcript_hash)) enc.push("the output's terms or transcript hash differs from the event's");
    if (rec.event === "no_deal" && (job.outcome !== "no_deal" || job.no_deal_reason !== rec.data.reason)) enc.push("the output is not this no-deal");
    if (rec.event === "recipient_proven" && (job.account !== rec.data.account || job.domain !== rec.data.domain)) enc.push("the proof is for another account or domain");
    if (rec.event === "observation_recorded" && (job.period !== rec.data.period || job.slot !== rec.data.slot)) enc.push("the observation is for another period or slot");
    const jr = release?.[rec.job.name];
    add("enclave", enc.length || !sigOk ? "fail" : "pass", enc.length ? enc.join(" · ") : !sigOk ? "the output is not signed by the release's job key"
      : `release ${release!.version} of ${release!.factory} names this ${JOB_NAMES[rec.job.name]} key, from pubkey run ${jr!.pubkey_task_id} of wasm ${short(jr!.wasm_hash, 8)} (the release record as read from the factory when the receipt was built; make verify checks that run with outlayer-verify)`);

    // attestation: for a negotiation, the run's model attestation the enclave verified and signed.
    if (rec.job.name !== "sealed_table" || !model) add("attestation", "absent", "no model ran for this event");
    else if ((model as { local?: unknown }).local) add("attestation", "absent", `no model ran: ${String((model as { local?: unknown }).local)} (local node)`);
    else {
      const vk = verifiedModelKeys(model);
      const att: string[] = [];
      if (vk.why) att.push(vk.why);
      const signers = responses.map((x) => String(x.signer).toLowerCase());
      const cr = checkResponses(modelId, responses, vk.keys);
      if (!cr.ok) att.push(cr.why ?? "responses do not check");
      if (!responses.length) att.push("no model responses recorded");
      const a = r.attestation;
      if (!a || a.report_sha256 !== model.report_sha256 || a.nonce !== model.nonce || a.model !== modelId) att.push("the attestation block is not the signed output's");
      let raw = `raw report not retained (sha256 ${String(model.report_sha256).slice(0, 12)}… signed in the output)`;
      if (a?.report) raw = sha256Hex(a.report) === model.report_sha256 ? "raw report attached and matches the signed sha256" : (att.push("the attached raw report does not match the signed sha256"), "");
      const gw = model.gateway as Record<string, unknown>;
      add("attestation", att.length || !sigOk ? "fail" : "pass", att.length ? att.join(" · ") : !sigOk ? "the attestation summary is not signed by the release's Sealed Table key"
        : `${modelId}: gateway ${short(String(gw.signing_address), 10)} TDX verified, ${((model.candidates as unknown[]) ?? []).length} model instance(s) TDX and GPU verified inside the enclave with nonce ${String(model.nonce).slice(0, 8)}… (summary signed by the enclave key) · every response signer (${[...new Set(signers)].map((s) => short(s, 10)).join(", ")}) is a verified model key · ${raw}`);
    }
  }

  // anchor: the NEAR block that commits the event, proven by inclusion.
  if (!included || !last) add("anchor", "absent", "no proven block (inclusion did not pass)");
  else {
    const p = proofs[proofs.length - 1] as { block: string; height: number; timestampNs: string };
    add("anchor", "pass", `NEAR ${rec.network} block ${p.height} (${short(p.block)}) at ${new Date(Number(BigInt(p.timestampNs) / 1_000_000n)).toISOString()} · final under head ${head.inner_lite.height}`);
  }

  const status = (n: ReceiptDomain) => out.find((d) => d.name === n)!.status;
  const ordered = RECEIPT_DOMAINS.map((n) => out.find((d) => d.name === n)!);
  return {
    ok: status("binding") === "pass" && status("inclusion") === "pass" && status("witnesses") === "pass" && status("signature") !== "fail" && status("attestation") !== "fail" && status("enclave") !== "fail",
    binding_hash: r.binding_hash,
    record: { event: rec.event, ref: rec.ref, agreement: rec.agreement, tx_hash: rec.chain?.tx_hash ?? "", block_height: rec.chain?.block_height ?? null },
    head: headHash ? { height: Number(head.inner_lite.height), hash: headHash, producers_hash: pHash } : null,
    domains: ordered,
  };
}

export const RECEIPTS_BUNDLE_SCHEMA = "accord.receipts.v1";
export interface ReceiptBundle { schema: typeof RECEIPTS_BUNDLE_SCHEMA; receipts: AccordReceipt[] }

/** One receipt stays a receipt; several become a bundle (one file to download or verify). */
export function receiptFile(receipts: AccordReceipt[]): AccordReceipt | ReceiptBundle {
  return receipts.length === 1 ? receipts[0]! : { schema: RECEIPTS_BUNDLE_SCHEMA, receipts };
}

/**
 * A file holds one receipt or a bundle (`accord.receipts.v1`, or a JSON array of receipts). A Black Box recording
 * (`accord.blackbox.v1`, blackbox.ts) holds its on-chain receipts the same way; its log entries are checked by
 * `verifyRecording`.
 */
export function receiptsIn(file: unknown): AccordReceipt[] {
  const f = file as { schema?: unknown; receipts?: unknown };
  const list = Array.isArray(file) ? (file as AccordReceipt[])
    : f && (f.schema === RECEIPTS_BUNDLE_SCHEMA || f.schema === "accord.blackbox.v1") && Array.isArray(f.receipts) ? (f.receipts as AccordReceipt[]) : [file as AccordReceipt];
  if (list.length > MAX_RECEIPTS_PER_FILE) throw new Error(`${list.length} receipts in one file, more than ${MAX_RECEIPTS_PER_FILE}`);
  return list;
}

/** One line per domain, the way the CLI prints a verdict. */
export function formatVerdict(v: ReceiptVerdict): string[] {
  return [
    `receipt   ${v.record.ref} · ${v.record.event} · tx ${v.record.tx_hash}`,
    ...v.domains.map((d) => `  ${d.name.padEnd(12)}${d.status.padEnd(8)}${d.detail}`),
    `receipt: ${v.ok ? "ok" : "not ok"} · ${v.domains.filter((d) => d.status === "pass").length} pass · ${v.domains.filter((d) => d.status === "fail").length} fail · ${v.domains.filter((d) => d.status === "absent").length} absent`,
  ];
}
