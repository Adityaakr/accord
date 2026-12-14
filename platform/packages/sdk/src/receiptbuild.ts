// Builds `accord.receipt.v1` files (receipt.ts) from public chain data: an archival RPC for the transaction, its
// light-client proofs, a final head and its block producers, and view calls for the job output and the release. No
// key and no contract change: it works for every agreement already on chain. Building needs the network; checking the
// result (`verifyReceipt`) does not. Browser-safe (fetch only).
//
// Speed: the public archival endpoint lets a keyless caller only about 30 requests before it refuses them for
// minutes (measured 14 Dec 2026), so it is asked last. A regular FastNEAR host allows about 50 at once and then about
// one a second. A transaction and its proofs are asked of the regular RPCs
// first, which keep about the last day and a half, and of the archive only when a regular node answers that it does
// not keep them. Each source has its own cap on requests in flight, and the proofs of one transaction are asked
// together under those caps. What the builder asks for, and so every receipt it builds, is unchanged.

import { isRpcBusy, rpcEndpoints, rpcRequest, RotatingRpcProvider, type RotatingRpcOptions } from "./chain.js";
import { NOT_KEPT, PacedRpc, type PacedRpcOptions } from "./pacedrpc.js";
import { jcsSha256, sha256Hex } from "./hash.js";
import { checkApprovals, b58, blockHash, type BlockProducer, type LightClientBlock, type LightClientProof, type OutcomeWithId } from "./nearproof.js";
import {
  MAX_RECEIPT_PATH, RECEIPT_SCHEMA, causeFor, changeFor, delegateOf, parseAccordLog, specFor, type AccordReceipt, type JobName, type ReceiptRecord, type TxView,
} from "./receipt.js";
import { utf8 } from "./bytes.js";
import type { Network, Release, StoredObservation, RecipientVersion } from "./types.js";

/**
 * Archival RPC per network, in failover order: transactions and light-client proofs older than about a day and a half
 * are only served there. FastNEAR's rate-limits keyless callers; near.org's archival host is deprecated and refuses
 * every request with `-429 THIS ENDPOINT IS DEPRECATED` (14 Dec 2026), and is kept last in case it answers again.
 */
export const ARCHIVAL_RPC: Record<string, string[]> = {
  testnet: ["https://archival-rpc.testnet.fastnear.com", "https://archival-rpc.testnet.near.org"],
  mainnet: ["https://archival-rpc.mainnet.fastnear.com", "https://archival-rpc.mainnet.near.org"],
};

/** FastNEAR's transactions API per network, to list an account's transactions (discovery only; nothing is trusted from it). */
export const TX_API: Record<string, string> = {
  testnet: "https://tx.test.fastnear.com",
  mainnet: "https://tx.main.fastnear.com",
};

/** One JSON-RPC call by method name. */
export type RpcCall = <T>(method: string, params: object) => Promise<T>;

/** A build's stop: `check` refuses a request once `fail` has recorded a failure of the same build. */
interface Gate {
  check(): void;
  fail(e: unknown): void;
}

/** Runs `task` unless the gate is shut, and shuts it on a failure `final` counts, before its slot is given up. */
async function gated<T>(gate: Gate | undefined, task: () => Promise<T>, final: (e: unknown) => boolean = () => true): Promise<T> {
  gate?.check();
  try {
    return await task();
  } catch (e) {
    if (final(e)) gate?.fail(e);
    throw e;
  }
}

/** Runs at most `max` tasks at once; the rest wait their turn in order. */
export class Limiter {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  constructor(readonly max: number) {
    if (!(max >= 1)) throw new Error("a limiter needs at least one slot");
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((go) => this.queue.push(go));
    else this.active++;
    try {
      return await task();
    } finally {
      // the slot passes straight to the next waiter, so `active` never drops below what is running
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  /** Tasks running now. */
  get running(): number {
    return this.active;
  }
}

/**
 * Whether a node's answer means it does not keep what was asked (a regular node past its history, or one without the
 * method), so the archive should be asked instead. A transaction that exists nowhere gets the same answer from the
 * archive, which is then the answer given.
 */
export function isNotKeptHere(e: unknown): boolean {
  if (isRpcBusy(e)) return true;
  const text = e instanceof Error ? `${e.name} ${e.constructor.name} ${e.message}` : String(e);
  return NOT_KEPT.test(text) || /method is not available|method not found/i.test(text);
}

export interface ReceiptBuilderOptions {
  network: Network;
  /** Archival RPC URLs for transactions and light-client proofs (default: the network's ARCHIVAL_RPC). */
  rpc?: string | string[];
  /** RPC URLs for the head, the producers and view calls (default: the network's public endpoints, then `rpc`). */
  readRpc?: string | string[];
  /** Answers every request instead (tests replay recorded answers). */
  call?: RpcCall;
  /**
   * Asked first for transactions and proofs; the archive (`rpc`, or `call`) only when this answers that it does not
   * keep them. Default: the regular RPCs of `readRpc` that are not also archival ones; with `call`, none.
   * `false` asks the archive only.
   */
  recent?: string | string[] | RpcCall | false;
  /** Requests in flight at once to the archive (default 2) and to the regular RPCs for transactions and proofs (default 6). */
  concurrency?: { archival?: number; recent?: number };
  /** Pacing of the archive and of the regular RPCs for transactions and proofs (pacedrpc.ts). */
  pacing?: { archival?: PacedRpcOptions; recent?: PacedRpcOptions };
  /** Retries of the RPCs for the head, the producers and view calls. */
  rpcOptions?: RotatingRpcOptions;
  /** ISO time to stamp in `built.at` (tests pass a fixed one). */
  now?: () => string;
}

interface RawTxStatus {
  transaction: TxView & { actions: unknown[] };
  transaction_outcome: OutcomeWithId;
  receipts_outcome: OutcomeWithId[];
}

/** Where one Accord event sits in its transaction. */
export interface EventRef { receiptId: string; logIndex: number; event: string }

const urlList = (u: string | string[] | undefined): string[] => (Array.isArray(u) ? u : u ? u.split(",") : []).map((x) => x.trim()).filter(Boolean);
const sameUrl = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** How long an agreement's factory and release, which never change, are kept between calls. */
const CONTEXT_TTL_MS = 30 * 60_000;
const CONTEXT_MAX = 500;

export class ReceiptBuilder {
  readonly network: Network;
  readonly urls: string[];
  /** The regular RPCs asked first for transactions and proofs (empty when only the archive is asked, or with `call`). */
  readonly recentUrls: string[];
  private readonly archive: <T>(method: string, params: object, o?: { deadlineMs?: number; gate?: Gate }) => Promise<T>;
  private readonly recent: (<T>(method: string, params: object, gate?: Gate) => Promise<T>) | null;
  private readonly read: RpcCall;
  private readonly now: () => string;
  private head?: Promise<{ head: LightClientBlock; hash: string; producers: BlockProducer[] }>;
  private headAt = 0;
  private readonly kept = new Map<string, { at: number; p: Promise<{ factory: string; release: Release | null }> }>();

  constructor(o: ReceiptBuilderOptions) {
    this.network = o.network;
    const urls = urlList(o.rpc);
    this.urls = urls.length ? urls : ARCHIVAL_RPC[o.network] ?? [];
    const archival = new Limiter(o.concurrency?.archival ?? 2);
    const regular = new Limiter(o.concurrency?.recent ?? 6);
    let recent: RpcCall | null = null;
    this.recentUrls = [];
    if (o.call) {
      const call = o.call;
      this.archive = <T>(method: string, params: object, p?: { gate?: Gate }) => archival.run(() => gated(p?.gate, () => call<T>(method, params)));
      this.read = o.call;
      if (typeof o.recent === "function") recent = o.recent;
    } else {
      if (!this.urls.length) throw new Error(`no archival RPC for ${o.network}: pass rpc`);
      // the public archival endpoint rate-limits: only what the regular RPCs do not keep reaches it, paced, and a
      // request waits up to half a minute for it (it refills in minutes)
      const archiveRpc = new PacedRpc(this.urls, { pauseMs: 3000, maxPauseMs: 15_000, deadlineMs: 30_000, ...o.pacing?.archival });
      const readUrls = rpcEndpoints(o.readRpc, o.network);
      const reader = new RotatingRpcProvider(readUrls.length ? [...readUrls, ...this.urls] : this.urls, { rounds: 3, wait: 1000, ...o.rpcOptions });
      this.archive = <T>(method: string, params: object, p?: { deadlineMs?: number; gate?: Gate }) => archival.run(() => gated(p?.gate, () => archiveRpc.call<T>(method, params, { deadlineMs: p?.deadlineMs })));
      this.read = <T>(method: string, params: object) => rpcRequest<T>(reader, method, params);
      if (typeof o.recent === "function") recent = o.recent;
      else if (o.recent !== false) {
        // a node that is also an archive here (a local sandbox) is asked once, as the archive
        this.recentUrls = (o.recent === undefined ? readUrls : urlList(o.recent)).filter((u) => !this.urls.some((a) => sameUrl(a, u)));
        if (this.recentUrls.length) {
          // a regular node that does not keep the transaction says so at once and the archive is asked; one that is
          // only busy is waited for, paced, for a few seconds first (a FastNEAR host lets a keyless caller about 50
          // requests at once, then about one a second: it refills in seconds, the archive in minutes)
          const recentRpc = new PacedRpc(this.recentUrls, { pauseMs: 1000, maxPauseMs: 4000, deadlineMs: 8000, waitForPausedAfterNotKept: true, ...o.pacing?.recent });
          recent = <T>(method: string, params: object) => recentRpc.call<T>(method, params);
        }
      }
    }
    if (recent) {
      const r = recent;
      this.recent = <T>(method: string, params: object, gate?: Gate) => regular.run(() => gated(gate, () => r<T>(method, params), (e) => !isNotKeptHere(e)));
    } else this.recent = null;
    this.now = o.now ?? (() => new Date().toISOString());
  }

  /**
   * A transaction or a proof: from a regular RPC when one keeps it, else from the archive. When the regular RPCs are
   * only busy, the archive is asked if it can answer now; a request never waits on the archive for what a regular
   * node keeps (it refills in minutes: better a quick 503 the caller retries than a queue behind it).
   */
  private async call<T>(method: string, params: object, gate?: Gate): Promise<T> {
    if (!this.recent) return this.archive<T>(method, params, { gate });
    try {
      return await this.recent<T>(method, params, gate);
    } catch (e) {
      if (!isNotKeptHere(e)) throw e;
      if (isRpcBusy(e)) return this.archive<T>(method, params, { deadlineMs: 0, gate });
      return this.archive<T>(method, params, { gate });
    }
  }

  private view<T>(account: string, method: string, args: object = {}): Promise<T> {
    return this.read<{ result: number[] }>("query", {
      request_type: "call_function", finality: "final", account_id: account, method_name: method,
      args_base64: btoa(JSON.stringify(args)),
    }).then((r) => JSON.parse(utf8(Uint8Array.from(r.result))) as T);
  }

  private headIsCached(): boolean {
    return !!this.head && Date.now() - this.headAt <= 300_000;
  }

  /**
   * A final head with approvals that verify against its epoch's producers. Kept for `5` minutes, so one builder can
   * serve a long-running caller; `forTransaction` proves under a fresh one when the kept head is not after the
   * transaction's blocks (proofs need the head to be later).
   */
  private finalHead() {
    if (this.head && !this.headIsCached()) this.head = undefined;
    this.headAt = this.head ? this.headAt : Date.now();
    this.head ??= (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        // ask from a block a little behind the final one: from the final block itself there may be nothing newer yet
        const final = await this.read<{ header: { height: number } }>("block", { finality: "final" });
        const behind = await this.read<{ header: { hash: string } }>("block", { block_id: final.header.height - 120 - attempt * 60 });
        const head = await this.read<LightClientBlock>("next_light_client_block", { last_block_hash: behind.header.hash });
        if (!head?.inner_lite) continue;
        const hash = b58(blockHash(head));
        const raw = await this.read<(BlockProducer & Record<string, unknown>)[]>("EXPERIMENTAL_validators_ordered", { block_id: hash });
        const producers = raw.map((p) => ({ account_id: p.account_id, public_key: p.public_key, stake: String(p.stake) }));
        // at an epoch boundary the approvals may be by the next epoch's producers: read a newer head instead
        if (checkApprovals(head, producers).ok) return { head, hash, producers };
      }
      throw new Error("no final head whose approvals verify against its producers");
    })();
    this.head.catch(() => { this.head = undefined; });
    return this.head;
  }

  /** The transaction with every receipt outcome; `sender` only routes the request (any account in the same shard). */
  txStatus(txHash: string, sender: string): Promise<RawTxStatus> {
    return this.call<RawTxStatus>("EXPERIMENTAL_tx_status", { tx_hash: txHash, sender_account_id: sender, wait_until: "NONE" });
  }

  /** Every Accord event `agreement` emitted in the transaction, in execution order. */
  static events(tx: RawTxStatus, agreement: string): EventRef[] {
    const out: EventRef[] = [];
    for (const o of tx.receipts_outcome) {
      if (o.outcome.executor_id !== agreement) continue;
      o.outcome.logs.forEach((line, i) => {
        const e = parseAccordLog(line);
        if (e) out.push({ receiptId: o.id, logIndex: i, event: e.event });
      });
    }
    return out;
  }

  /** Receipts for the Accord events of one transaction (all of them, or only `only`). */
  async forTransaction(agreement: string, txHash: string, o: { only?: { receiptId: string; logIndex: number }; sender?: string } = {}): Promise<AccordReceipt[]> {
    const tx = await this.txStatus(txHash, o.sender ?? agreement);
    const events = ReceiptBuilder.events(tx, agreement).filter((e) => !o.only || (e.receiptId === o.only.receiptId && e.logIndex === o.only.logIndex));
    if (!events.length) return [];
    const context = await this.context(agreement);
    const cached = this.headIsCached();
    try {
      return await this.proveEvents(tx, events, context);
    } catch (e) {
      // a kept head a proof refuses is replaced once; a busy RPC says nothing about the head, and reading a new one
      // would only spend more of a rate limit
      if (!cached || isRpcBusy(e)) throw e;
      this.head = undefined;
      return await this.proveEvents(tx, events, context);
    }
  }

  private async proveEvents(tx: RawTxStatus, events: EventRef[], context: Awaited<ReturnType<ReceiptBuilder["context"]>>): Promise<AccordReceipt[]> {
    const { head, hash, producers } = await this.finalHead();
    const proofs = new Map<string, Promise<LightClientProof>>();
    // once a proof of this build fails, a proof not yet sent is refused with that failure instead of being sent
    let failed: { e: unknown } | undefined;
    const gate: Gate = {
      check: () => {
        if (failed) throw failed.e;
      },
      fail: (e) => {
        failed ??= { e };
      },
    };
    const prove = (id: string, outcome: OutcomeWithId): Promise<LightClientProof> => {
      let p = proofs.get(id);
      if (!p) {
        p = id === tx.transaction.hash
          ? this.call<LightClientProof>("EXPERIMENTAL_light_client_proof", { type: "transaction", transaction_hash: id, sender_id: tx.transaction.signer_id, light_client_head: hash }, gate)
          : this.call<LightClientProof>("EXPERIMENTAL_light_client_proof", { type: "receipt", receipt_id: id, receiver_id: outcome.outcome.executor_id, light_client_head: hash }, gate);
        // a refusal is read where the proof is awaited; this keeps it from also being reported unhandled
        p.catch(() => undefined);
        proofs.set(id, p);
      }
      return p;
    };
    // every proof the events need, asked together (each source's limiter caps how many are in flight), then
    // assembled event by event in execution order
    const paths = events.map((e) => pathTo(tx, e.receiptId).map((oc) => prove(oc.id, oc)));
    const out: AccordReceipt[] = [];
    for (const [i, e] of events.entries()) out.push(await this.assemble(tx, e, await Promise.all(paths[i]!), head, producers, context));
    return out;
  }

  /**
   * Receipts for every Accord event of the agreement, oldest first: its transactions are listed by FastNEAR's
   * transactions API (discovery only; each receipt is then built from the RPC and proven), at most `limit` of them.
   */
  async forAgreement(agreement: string, o: { limit?: number; api?: string; fetch?: typeof fetch } = {}): Promise<AccordReceipt[]> {
    const txs = await listAccountTxs(agreement, { network: this.network, api: o.api, limit: o.limit, fetch: o.fetch });
    const out: AccordReceipt[] = [];
    for (const t of [...txs].reverse()) out.push(...(await this.forTransaction(agreement, t.hash)));
    return out;
  }

  /**
   * The agreement's factory and release, which never change for an agreement: read once and kept for a while, so a
   * recording of many transactions reads them once.
   */
  private release(agreement: string): Promise<{ factory: string; release: Release | null }> {
    const now = Date.now();
    const k = this.kept.get(agreement);
    if (k && now - k.at <= CONTEXT_TTL_MS) return k.p;
    const p = (async () => {
      const view = await this.view<{ factory: string; release: number }>(agreement, "get_agreement");
      return { factory: view.factory, release: await this.view<Release | null>(view.factory, "release", { version: view.release }) };
    })();
    this.kept.delete(agreement);
    this.kept.set(agreement, { at: now, p });
    while (this.kept.size > CONTEXT_MAX) this.kept.delete(this.kept.keys().next().value as string);
    p.catch(() => { if (this.kept.get(agreement)?.p === p) this.kept.delete(agreement); });
    return p;
  }

  /** The agreement's release and the job outputs it keeps in state; each job view is read at most once per call. */
  private async context(agreement: string) {
    const { factory, release } = await this.release(agreement);
    const once = <T>(read: () => Promise<T>) => {
      let p: Promise<T> | undefined;
      return () => (p ??= read());
    };
    const observations = new Map<number, Promise<StoredObservation[]>>();
    return {
      release: release ? { ...release, factory } : null,
      sealed: once(() => this.view<string | null>(agreement, "get_sealed_output")),
      recipients: once(() => this.view<RecipientVersion[]>(agreement, "get_recipients")),
      observations: (period: number) => {
        let p = observations.get(period);
        if (!p) observations.set(period, (p = this.view<StoredObservation[]>(agreement, "get_observations", { period })));
        return p;
      },
    };
  }

  private async jobOutput(event: string, d: Record<string, unknown>, ctx: Awaited<ReturnType<ReceiptBuilder["context"]>>): Promise<string | null> {
    const job: JobName | undefined = specFor(event).job;
    if (!job) return null;
    if (job === "sealed_table") {
      const text = await ctx.sealed();
      if (!text) return null;
      const o = JSON.parse(text) as Record<string, unknown>;
      // the agreement keeps only the accepted outcome: attach it only when it is this event's
      if (event === "terms_proposed" && o.terms_hash === d.terms_hash && o.transcript_hash === d.transcript_hash) return text;
      if (event === "no_deal" && o.outcome === "no_deal" && o.no_deal_reason === d.reason) return text;
      return null;
    }
    if (job === "payee") {
      const v = (await ctx.recipients()).find((x) => x.version === d.version);
      if (!v?.proof) return null;
      const p = JSON.parse(v.proof) as Record<string, unknown>;
      return p.account === d.account && p.domain === d.domain ? v.proof : null;
    }
    const period = Number(d.period);
    const stored = (await ctx.observations(period)).find((s) => s.observation.period === period && s.observation.slot === d.slot);
    if (!stored) return null;
    // the bytes the observer signed: the observation with its mode and status (contracts/agreement/src/evidence.rs)
    return JSON.stringify({ ...stored.observation, mode: "observe", status: "observed", sig: stored.sig });
  }

  private async assemble(
    tx: RawTxStatus, e: EventRef, path: LightClientProof[], head: LightClientBlock, producers: BlockProducer[],
    ctx: Awaited<ReturnType<ReceiptBuilder["context"]>>,
  ): Promise<AccordReceipt> {
    const outcome = tx.receipts_outcome.find((o) => o.id === e.receiptId)!;
    const log = outcome.outcome.logs[e.logIndex]!;
    const ev = parseAccordLog(log)!;
    const agreement = outcome.outcome.executor_id;
    const spec = specFor(ev.event);
    const t = tx.transaction;
    const delegate = delegateOf(t.actions);
    // a job output the agreement does not keep is null; an RPC too busy to say fails the build instead, so a receipt
    // is never built without a job output it has (built receipts are kept: see the app's receipt cache)
    const job = await this.jobOutput(ev.event, ev.data, ctx).catch((e: unknown) => {
      if (isRpcBusy(e)) throw e;
      return null;
    });
    const hdr = path[path.length - 1]!.block_header_lite;
    const record: ReceiptRecord = {
      schema: spec.schema,
      kind: spec.kind,
      event: ev.event,
      ref: `${agreement}#${spec.ref(ev.data)}`,
      network: this.network,
      agreement,
      data: ev.data,
      change: changeFor(ev.event, ev.data, agreement),
      actor: delegate?.sender_id
        ? { account: delegate.sender_id, public_key: delegate.public_key ?? null, relayed_by: t.signer_id }
        : { account: t.signer_id, public_key: t.public_key ?? null, relayed_by: null },
      cause: causeFor(ev.event, ev.data, outcome.outcome.logs.slice(0, e.logIndex)),
      chain: {
        tx_hash: t.hash, receipt_id: e.receiptId, log_index: e.logIndex, block_hash: path[path.length - 1]!.outcome_proof.block_hash,
        block_height: Number(hdr.inner_lite.height), timestamp_ns: String(hdr.inner_lite.timestamp_nanosec),
      },
      release: ctx.release ? { factory: ctx.release.factory, version: ctx.release.version } : null,
      job: job && spec.job ? { name: spec.job, output_sha256: sha256Hex(job) } : null,
    };
    const model = job && spec.job === "sealed_table" ? (JSON.parse(job) as { model?: { id?: string; nonce?: string; report_sha256?: string; local?: string } }).model : undefined;
    return {
      schema: RECEIPT_SCHEMA,
      record,
      binding_hash: `sha256:${jcsSha256(record)}`,
      evidence: {
        log,
        transaction: { hash: t.hash, signer_id: t.signer_id, public_key: t.public_key, nonce: t.nonce, receiver_id: t.receiver_id, actions: t.actions, signature: t.signature, priority_fee: t.priority_fee },
        job_output: job,
        release: ctx.release,
      },
      inclusion: { head, path },
      witnesses: { epoch_id: head.inner_lite.epoch_id, producers },
      attestation: model && !model.local && model.report_sha256
        ? { model: String(model.id), nonce: String(model.nonce), report_sha256: model.report_sha256, report: null } : null,
      built: { at: this.now(), by: "@accord/sdk receipt builder", rpc: this.urls.map((u) => { try { return new URL(u).host; } catch { return "rpc"; } }) },
    };
  }
}

/** The outcomes from the transaction's own to the given receipt's, each a receipt of the one before. */
export function pathTo(tx: RawTxStatus, receiptId: string): OutcomeWithId[] {
  const byId = new Map(tx.receipts_outcome.map((o) => [o.id, o]));
  const parent = new Map<string, string>();
  for (const o of [tx.transaction_outcome, ...tx.receipts_outcome]) for (const child of o.outcome.receipt_ids) if (!parent.has(child)) parent.set(child, o.id);
  const chain: OutcomeWithId[] = [];
  for (let id: string | undefined = receiptId; id && id !== tx.transaction_outcome.id; id = parent.get(id)) {
    const o = byId.get(id);
    if (!o || chain.length >= MAX_RECEIPT_PATH - 1) throw new Error(`receipt ${receiptId} is not reached from transaction ${tx.transaction.hash}`);
    chain.unshift(o);
  }
  return [tx.transaction_outcome, ...chain];
}

/** The agreement's transactions, newest first, from FastNEAR's transactions API (discovery only). */
export async function listAccountTxs(account: string, o: { network: Network; api?: string; limit?: number; fetch?: typeof fetch }): Promise<{ hash: string; height: number }[]> {
  const api = o.api ?? TX_API[o.network];
  if (!api) throw new Error(`no transactions API for ${o.network}`);
  const res = await (o.fetch ?? fetch)(`${api}/v0/account`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account_id: account, limit: o.limit ?? 200 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`transactions API HTTP ${res.status}`);
  const body = (await res.json()) as { account_txs?: { transaction_hash: string; tx_block_height: number }[] };
  return (body.account_txs ?? []).map((t) => ({ hash: t.transaction_hash, height: t.tx_block_height }));
}
