// Builds `accord.receipt.v1` files (receipt.ts) from public chain data: an archival RPC for the transaction, its
// light-client proofs, a final head and its block producers, and view calls for the job output and the release. No
// key and no contract change: it works for every agreement already on chain. Building needs the network; checking the
// result (`verifyReceipt`) does not. Browser-safe (fetch only).

import { rpcEndpoints, rpcRequest, RotatingRpcProvider, type RotatingRpcOptions } from "./chain.js";
import { jcsSha256, sha256Hex } from "./hash.js";
import { checkApprovals, b58, blockHash, type BlockProducer, type LightClientBlock, type LightClientProof, type OutcomeWithId } from "./nearproof.js";
import {
  RECEIPT_SCHEMA, changeFor, parseAccordLog, specFor, type AccordReceipt, type JobName, type ReceiptRecord, type TxView,
} from "./receipt.js";
import { utf8 } from "./bytes.js";
import type { Network, Release, StoredObservation, RecipientVersion } from "./types.js";

/**
 * Archival RPC per network, in failover order: transactions and light-client proofs older than a few days are only
 * served there. FastNEAR's rate-limits keyless callers; near.org's archival host is deprecated but still answers
 * (13 Dec 2026), so it is the fallback.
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

export interface ReceiptBuilderOptions {
  network: Network;
  /** Archival RPC URLs for transactions and light-client proofs (default: the network's ARCHIVAL_RPC). */
  rpc?: string | string[];
  /** RPC URLs for the head, the producers and view calls (default: the network's public endpoints, then `rpc`). */
  readRpc?: string | string[];
  /** Answers every request instead (tests replay recorded answers). */
  call?: RpcCall;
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

export class ReceiptBuilder {
  readonly network: Network;
  readonly urls: string[];
  private readonly call: RpcCall;
  private readonly read: RpcCall;
  private readonly now: () => string;
  private head?: Promise<{ head: LightClientBlock; hash: string; producers: BlockProducer[] }>;
  private headAt = 0;

  constructor(o: ReceiptBuilderOptions) {
    this.network = o.network;
    const urls = Array.isArray(o.rpc) ? o.rpc : o.rpc ? o.rpc.split(",").map((u) => u.trim()).filter(Boolean) : [];
    this.urls = urls.length ? urls : ARCHIVAL_RPC[o.network] ?? [];
    if (o.call) {
      this.call = o.call;
      this.read = o.call;
    } else {
      if (!this.urls.length) throw new Error(`no archival RPC for ${o.network}: pass rpc`);
      // the public archival endpoint rate-limits: fewer requests reach it (only transactions and proofs), and those wait and retry
      const archival = new RotatingRpcProvider(this.urls, { rounds: 5, wait: 1500, ...o.rpcOptions });
      const readUrls = rpcEndpoints(o.readRpc, o.network);
      const reader = new RotatingRpcProvider(readUrls.length ? [...readUrls, ...this.urls] : this.urls, { rounds: 3, wait: 1000, ...o.rpcOptions });
      this.call = <T>(method: string, params: object) => rpcRequest<T>(archival, method, params);
      this.read = <T>(method: string, params: object) => rpcRequest<T>(reader, method, params);
    }
    this.now = o.now ?? (() => new Date().toISOString());
  }

  private view<T>(account: string, method: string, args: object = {}): Promise<T> {
    return this.read<{ result: number[] }>("query", {
      request_type: "call_function", finality: "final", account_id: account, method_name: method,
      args_base64: btoa(JSON.stringify(args)),
    }).then((r) => JSON.parse(utf8(Uint8Array.from(r.result))) as T);
  }

  /**
   * A final head with approvals that verify against its epoch's producers. Kept for `5` minutes, so one builder can
   * serve a long-running caller: a transaction newer than the head is proven under a fresh one (proofs need the head
   * to be later than the transaction's block).
   */
  private finalHead() {
    if (this.head && Date.now() - this.headAt > 300_000) this.head = undefined;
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
    const { head, hash, producers } = await this.finalHead();
    const context = await this.context(agreement);
    const proofs = new Map<string, Promise<LightClientProof>>();
    const prove = (id: string, outcome: OutcomeWithId): Promise<LightClientProof> => {
      let p = proofs.get(id);
      if (!p) {
        p = id === tx.transaction.hash
          ? this.call<LightClientProof>("EXPERIMENTAL_light_client_proof", { type: "transaction", transaction_hash: id, sender_id: tx.transaction.signer_id, light_client_head: hash })
          : this.call<LightClientProof>("EXPERIMENTAL_light_client_proof", { type: "receipt", receipt_id: id, receiver_id: outcome.outcome.executor_id, light_client_head: hash });
        proofs.set(id, p);
      }
      return p;
    };
    const out: AccordReceipt[] = [];
    for (const e of events) {
      const chain = pathTo(tx, e.receiptId);
      // one proof at a time: the public archival endpoints rate-limit bursts
      const path: LightClientProof[] = [];
      for (const oc of chain) path.push(await prove(oc.id, oc));
      out.push(await this.assemble(tx, e, path, head, producers, context));
    }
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

  /** The agreement's release and the job outputs it keeps in state, read once per call. */
  private async context(agreement: string) {
    const view = await this.view<{ factory: string; release: number }>(agreement, "get_agreement");
    const release = await this.view<Release | null>(view.factory, "release", { version: view.release });
    return {
      release: release ? { ...release, factory: view.factory } : null,
      sealed: () => this.view<string | null>(agreement, "get_sealed_output"),
      recipients: () => this.view<RecipientVersion[]>(agreement, "get_recipients"),
      observations: (period: number) => this.view<StoredObservation[]>(agreement, "get_observations", { period }),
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
    const delegate = (t.actions as Record<string, unknown>[]).map((a) => (a as { Delegate?: { delegate_action?: { sender_id?: string; public_key?: string } } }).Delegate).find(Boolean);
    const job = await this.jobOutput(ev.event, ev.data, ctx).catch(() => null);
    const hdr = path[path.length - 1]!.block_header_lite;
    // a key revoked by the refusal limit or a canary: the refusal logged before it in the same receipt
    const refusal = ev.event === "agent_key_revoked" && ev.data.reason !== "buyer" && ev.data.reason !== "replaced"
      ? outcome.outcome.logs.slice(0, e.logIndex).map(parseAccordLog).reverse().find((x) => x?.event === "act_refused") : undefined;
    const record: ReceiptRecord = {
      schema: spec.schema,
      kind: spec.kind,
      event: ev.event,
      ref: `${agreement}#${spec.ref(ev.data)}`,
      network: this.network,
      agreement,
      data: ev.data,
      change: changeFor(ev.event, ev.data, agreement),
      actor: delegate?.delegate_action?.sender_id
        ? { account: delegate.delegate_action.sender_id, public_key: delegate.delegate_action.public_key ?? null, relayed_by: t.signer_id }
        : { account: t.signer_id, public_key: t.public_key ?? null, relayed_by: null },
      cause: refusal ? { event: "act_refused", seq: refusal.data.seq, code: refusal.data.code, reason: ev.data.reason } : null,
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
    if (!o || chain.length > 64) throw new Error(`receipt ${receiptId} is not reached from transaction ${tx.transaction.hash}`);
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
