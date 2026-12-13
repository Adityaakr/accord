// The receipt log (INTERFACES.md section 15a): records of the changes and calls that happen off chain (a service's
// configuration, an LLM call, an agent's decision, an org role change), sealed where they happen into an
// append-only, hash-chained log whose head is checkpointed on NEAR. The chain is what makes an edit, a deletion or a
// reordering visible; the on-chain checkpoint is what makes a rewrite of the whole log visible, because a rewritten
// log no longer reaches the head the chain recorded at that sequence number.
//
// Pure: no network, no storage. `@accord/store` keeps the entries (Postgres, or the JSON file) and the services seal
// into it; the verifier here runs offline over an exported log or one receipt.

import { ed25519 } from "@noble/curves/ed25519";
import { bytesToHex, randomBytes, utf8ToBytes } from "@noble/hashes/utils";
import { KeyPair, baseDecode, type KeyPairString } from "near-api-js";
import { fromBase64, toBase64 } from "./bytes.js";
import { jcsSha256 } from "./hash.js";

/** The `prev` of the first entry of every log. */
export const LOG_GENESIS = "0".repeat(64);
/** The log the hosted app and Accord's own services seal into. */
export const OPS_LOG = "accord-ops";
/**
 * A record's `schema`: a change to configuration or authority, one model call, or one step an agent took. The same
 * three names `accord.receipt.v1` uses for on-chain events; these are their off-chain records.
 */
export const RECORD_SCHEMAS = ["accord.change.v1", "accord.inference.v1", "accord.action.v1"] as const;
export type LogRecordSchema = (typeof RECORD_SCHEMAS)[number];
/** What changed, in CooL's vocabulary so an exporter can map it one to one. */
export const CHANGE_KINDS = ["prompt", "model", "params", "policy", "dataset", "agent-permission", "tool"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** Who sealed the record: the service that saw the change happen, and the account or key it acted for. */
export interface Actor {
  service: string;
  account?: string;
  public_key?: string;
}

/** A configuration or authority change: the hash before and after, and the value itself when it is public. */
export interface ChangeRecord {
  schema: "accord.change.v1";
  kind: ChangeKind;
  /** What changed, e.g. `service:agent#config` or `org:<id>#member:<account>`. */
  ref: string;
  before_hash: string | null;
  after_hash: string;
  /** The new value, when it may be read by anyone holding the log; absent for private material. */
  after?: unknown;
  /** Set when `after_hash` is salted (private material): `sha256(JCS({salt, value}))`. The salt is never logged. */
  salted?: true;
  actor: Actor;
  at: string;
}

/** One model call: which model, which prompt template, the exact request and response bytes (hashed), and the
 *  provider's own signature over them when the provider signs (NEAR AI's `/v1/signature/{chat_id}`). */
export interface InferenceRecord {
  schema: "accord.inference.v1";
  ref: string;
  provider: string;
  model: string;
  /** sha256 of the system prompt template text, so a prompt edit shows as a new hash. */
  prompt_hash: string;
  request_hash: string;
  response_hash: string;
  provider_signature: { text: string; signature: string; signing_address: string; signing_algo: string } | null;
  actor: Actor;
  at: string;
}

/** One step an agent or service took: what it read, what it meant to do, and what came back. */
export interface ActionRecord {
  schema: "accord.action.v1";
  /** e.g. `agent.intent`, `agent.outcome`, `inbox.decision`, `org.audit`. */
  kind: string;
  ref: string;
  data: unknown;
  /** The record this one follows from (an outcome names its intent's binding hash). */
  cause?: string;
  actor: Actor;
  at: string;
}

export type LogRecord = ChangeRecord | InferenceRecord | ActionRecord;

export interface ReceiptSignature {
  alg: "ed25519";
  public_key: string;
  /** base64 ed25519 over the UTF-8 of `accord-receipt:v1:<binding_hash>`. */
  value: string;
}

/** A record sealed: its binding hash and, when the sealer holds a key, a signature over it. */
export interface SealedRecord {
  record: LogRecord;
  binding_hash: string;
  sig: ReceiptSignature | null;
}

/** One entry of a log: a sealed record at a position, chained to the entry before it. */
export interface LogEntry extends SealedRecord {
  log: string;
  seq: number;
  prev: string;
  entry_hash: string;
}

/** A head the chain recorded: the entry hash at `seq` (an on-chain checkpoint, or one a verifier pins). */
export interface LogCheckpoint {
  log: string;
  seq: number;
  head: string;
  /** Where it was recorded: the notary contract and transaction, when on chain. */
  contract?: string;
  tx?: string;
  block?: number;
}

/** `sha256:<hex>` of JCS(record): the same binding as `accord.receipt.v1` (INTERFACES.md section 16). */
export const bindingHash = (record: LogRecord): string => `sha256:${jcsSha256(record)}`;
export const signatureMessage = (binding: string): string => `accord-receipt:v1:${binding}`;
const sigHash = (sig: ReceiptSignature | null): string | null => (sig ? jcsSha256(sig) : null);

/** The hash that chains entry `seq` to entry `seq - 1`; it covers the signature, so stripping one breaks the chain. */
export function entryHash(e: { log: string; seq: number; prev: string; binding_hash: string; sig: ReceiptSignature | null }): string {
  return jcsSha256({ log: e.log, seq: e.seq, prev: e.prev, binding_hash: e.binding_hash, sig_hash: sigHash(e.sig) });
}

/** Commits to a value: plain `sha256(JCS(value))` when it is public, salted when it is private. */
export function commitValue(value: unknown, salt?: string): string {
  return salt === undefined ? jcsSha256(value) : jcsSha256({ salt, value });
}
export const newSalt = (): string => bytesToHex(randomBytes(32));

/** A sealer's key, in NEAR's `ed25519:<base58>` form (the same form every Accord key in `.env` takes). */
export interface ReceiptKey {
  publicKey: string;
  sign(message: Uint8Array): Uint8Array;
}

export function receiptKey(secret: string): ReceiptKey {
  const kp = KeyPair.fromString(secret.trim() as KeyPairString);
  if (!kp.getPublicKey().toString().startsWith("ed25519:")) throw new Error("a receipt key is an ed25519 key");
  return { publicKey: kp.getPublicKey().toString(), sign: (m) => kp.sign(m).signature };
}

export function sealRecord(record: LogRecord, key?: ReceiptKey | null): SealedRecord {
  if (!RECORD_SCHEMAS.includes(record.schema)) throw new Error(`unknown record schema ${String(record.schema)}`);
  const binding_hash = bindingHash(record);
  const sig = key
    ? { alg: "ed25519" as const, public_key: key.publicKey, value: toBase64(key.sign(utf8ToBytes(signatureMessage(binding_hash)))) }
    : null;
  return { record, binding_hash, sig };
}

/** The next entry after `head` (null: the log is empty). */
export function chainEntry(log: string, head: Pick<LogEntry, "seq" | "entry_hash"> | null, sealed: SealedRecord): LogEntry {
  const seq = head ? head.seq + 1 : 0;
  const prev = head ? head.entry_hash : LOG_GENESIS;
  const e = { log, seq, prev, ...sealed };
  return { ...e, entry_hash: entryHash(e) };
}

export function verifySignature(binding: string, sig: ReceiptSignature): boolean {
  try {
    if (sig.alg !== "ed25519" || !sig.public_key.startsWith("ed25519:")) return false;
    return ed25519.verify(fromBase64(sig.value), utf8ToBytes(signatureMessage(binding)), baseDecode(sig.public_key.slice(8)));
  } catch {
    return false;
  }
}

/** CooL's verdict words: pass, fail, absent (nothing to check), pending (not yet anchored). */
export type DomainStatus = "pass" | "fail" | "absent" | "pending";

export interface ChainProblem { seq: number; domain: "binding" | "signature" | "chain" | "anchor"; detail: string }

export interface ChainReport {
  ok: boolean;
  log: string;
  entries: number;
  head: string | null;
  domains: { binding: DomainStatus; signature: DomainStatus; chain: DomainStatus; anchor: DomainStatus };
  /** The checkpoints the log reaches, and the newest one. */
  anchored: { seq: number; head: string; tx?: string } | null;
  problems: ChainProblem[];
}

export interface VerifyChainOptions {
  /** Heads recorded elsewhere (on chain); each must be reached by the log. */
  checkpoints?: readonly LogCheckpoint[];
  /** Keys a signature must come from; empty or absent: any valid signature passes. */
  trustedKeys?: readonly string[];
  /** Fail when an entry has no signature (by default an unsigned entry reads `absent`, not `fail`). */
  requireSignatures?: boolean;
}

/**
 * Checks a whole log, offline: every record hashes to its binding hash (binding), every signature verifies and comes
 * from a trusted key (signature), every entry chains to the one before it from genesis without a gap (chain), and the
 * log reaches every checkpoint at its sequence number (anchor). One edited, removed, inserted or reordered entry
 * fails `chain`; a log rewritten from the start fails `anchor` at the first checkpoint it no longer reaches.
 */
export function verifyChain(entries: readonly LogEntry[], o: VerifyChainOptions = {}): ChainReport {
  const problems: ChainProblem[] = [];
  const log = entries[0]?.log ?? o.checkpoints?.[0]?.log ?? "";
  let signed = 0;
  const trusted = new Set(o.trustedKeys ?? []);
  entries.forEach((e, i) => {
    if (e.log !== log) problems.push({ seq: e.seq, domain: "chain", detail: `entry belongs to log ${e.log}, not ${log}` });
    if (e.seq !== i) problems.push({ seq: e.seq, domain: "chain", detail: `sequence ${e.seq} at position ${i}: an entry is missing or out of order` });
    const prev = i === 0 ? LOG_GENESIS : entries[i - 1]!.entry_hash;
    if (e.prev !== prev) problems.push({ seq: e.seq, domain: "chain", detail: "prev is not the entry hash before it" });
    if (bindingHash(e.record) !== e.binding_hash) problems.push({ seq: e.seq, domain: "binding", detail: "the record does not hash to its binding hash: it was edited" });
    if (entryHash(e) !== e.entry_hash) problems.push({ seq: e.seq, domain: "chain", detail: "the entry hash does not cover this entry" });
    if (e.sig) {
      signed++;
      if (!verifySignature(e.binding_hash, e.sig)) problems.push({ seq: e.seq, domain: "signature", detail: "the signature does not verify" });
      else if (trusted.size && !trusted.has(e.sig.public_key)) problems.push({ seq: e.seq, domain: "signature", detail: `signed by ${e.sig.public_key}, not a trusted key` });
    } else if (o.requireSignatures) {
      problems.push({ seq: e.seq, domain: "signature", detail: "unsigned" });
    }
  });
  let anchored: ChainReport["anchored"] = null;
  const cps = [...(o.checkpoints ?? [])].sort((a, b) => a.seq - b.seq);
  for (const c of cps) {
    if (c.log !== log) {
      problems.push({ seq: c.seq, domain: "anchor", detail: `checkpoint is for log ${c.log}` });
      continue;
    }
    const e = entries[c.seq];
    if (!e) problems.push({ seq: c.seq, domain: "anchor", detail: `the log ends at ${entries.length - 1}, below the checkpoint at ${c.seq}: entries were removed` });
    else if (e.entry_hash !== c.head) problems.push({ seq: c.seq, domain: "anchor", detail: "the log does not reach the checkpointed head here: it was rewritten" });
    else anchored = { seq: c.seq, head: c.head, ...(c.tx ? { tx: c.tx } : {}) };
  }
  const has = (d: ChainProblem["domain"]) => problems.some((p) => p.domain === d);
  const domains: ChainReport["domains"] = {
    binding: entries.length === 0 ? "absent" : has("binding") ? "fail" : "pass",
    signature: has("signature") ? "fail" : signed === 0 ? "absent" : "pass",
    chain: entries.length === 0 ? "absent" : has("chain") ? "fail" : "pass",
    // entries after the newest checkpoint are not anchored yet: pending, as CooL's anchor reads before it is mined
    anchor: has("anchor") ? "fail" : !anchored ? (entries.length ? "pending" : "absent") : anchored.seq < entries.length - 1 ? "pending" : "pass",
  };
  return {
    ok: domains.binding !== "fail" && domains.signature !== "fail" && domains.chain !== "fail" && domains.anchor !== "fail",
    log, entries: entries.length, head: entries.at(-1)?.entry_hash ?? null, domains, anchored, problems,
  };
}

/**
 * One record taken out of the log with what proves it was there: the entries after it up to a head, as the two
 * hashes each one chains (its binding hash and its signature's hash), so anyone can walk from the record to that head.
 */
export interface LogReceipt {
  schema: "accord.receipt-log.v1";
  entry: LogEntry;
  /** Entries seq+1 .. head.seq, each reduced to what its entry hash covers. */
  path: { binding_hash: string; sig_hash: string | null }[];
  head: LogCheckpoint;
}

export function logReceipt(entries: readonly LogEntry[], seq: number, head?: LogCheckpoint): LogReceipt {
  const entry = entries[seq];
  if (!entry || entry.seq !== seq) throw new Error(`no entry ${seq}`);
  const to = head ?? { log: entry.log, seq: entries.length - 1, head: entries.at(-1)!.entry_hash };
  if (to.seq < seq || to.seq >= entries.length) throw new Error(`head ${to.seq} does not follow entry ${seq}`);
  return {
    schema: "accord.receipt-log.v1",
    entry,
    path: entries.slice(seq + 1, to.seq + 1).map((e) => ({ binding_hash: e.binding_hash, sig_hash: sigHash(e.sig) })),
    head: to,
  };
}

export interface LogReceiptReport {
  ok: boolean;
  domains: { binding: DomainStatus; signature: DomainStatus; inclusion: DomainStatus; anchor: DomainStatus };
  detail: string[];
}

/**
 * Checks one receipt offline: its record hashes to its binding hash, its signature verifies, and walking the path
 * from its entry reaches the head. `anchor` passes when that head is one a caller read from the notary contract (or
 * pins); without one it reads `pending`.
 */
export function verifyLogReceipt(r: LogReceipt, o: { checkpoint?: LogCheckpoint; trustedKeys?: readonly string[] } = {}): LogReceiptReport {
  const detail: string[] = [];
  const e = r.entry;
  const binding: DomainStatus = bindingHash(e.record) === e.binding_hash ? "pass" : "fail";
  if (binding === "fail") detail.push("binding: the record does not hash to its binding hash");
  let signature: DomainStatus = "absent";
  if (e.sig) {
    signature = verifySignature(e.binding_hash, e.sig) ? "pass" : "fail";
    if (signature === "pass" && o.trustedKeys?.length && !o.trustedKeys.includes(e.sig.public_key)) signature = "fail";
    if (signature === "fail") detail.push("signature: does not verify or is not from a trusted key");
  }
  let inclusion: DomainStatus = "fail";
  if (entryHash(e) === e.entry_hash && r.head.log === e.log && r.head.seq === e.seq + r.path.length) {
    let h = e.entry_hash;
    r.path.forEach((p, i) => {
      h = jcsSha256({ log: e.log, seq: e.seq + 1 + i, prev: h, binding_hash: p.binding_hash, sig_hash: p.sig_hash });
    });
    inclusion = h === r.head.head ? "pass" : "fail";
  }
  if (inclusion === "fail") detail.push("inclusion: the path from this entry does not reach the head");
  let anchor: DomainStatus = "pending";
  if (o.checkpoint) {
    anchor = o.checkpoint.log === r.head.log && o.checkpoint.seq === r.head.seq && o.checkpoint.head === r.head.head ? "pass" : "fail";
    if (anchor === "fail") detail.push(`anchor: the checkpoint on record is ${o.checkpoint.seq}:${o.checkpoint.head.slice(0, 12)}…, not this head`);
  }
  return { ok: binding === "pass" && signature !== "fail" && inclusion === "pass" && anchor !== "fail", domains: { binding, signature, inclusion, anchor }, detail };
}

/**
 * A configuration change record when `config` differs from the last one sealed for `ref`, else null: a service
 * seals at boot and on change, and a restart with the same configuration adds nothing.
 */
export function configChange(
  ref: string, kind: ChangeKind, config: unknown, previous: Pick<ChangeRecord, "after_hash"> | null, actor: Actor, at = new Date().toISOString(),
): ChangeRecord | null {
  const after_hash = commitValue(config);
  if (previous?.after_hash === after_hash) return null;
  return { schema: "accord.change.v1", kind, ref, before_hash: previous?.after_hash ?? null, after_hash, after: config, actor, at };
}
