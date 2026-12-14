// accord.receipt.v1 against recorded testnet transactions (a6's negotiation, refusal and revoke on release 3; a13's
// buyer revoke on release 4): built from replayed RPC answers, then checked with no network at all. Every tamper case
// changes one thing a forger would change and must fail the domain that covers it.
import { sha256 } from "@noble/hashes/sha2";
import { baseEncode } from "near-api-js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RECEIPT_DOMAINS, ReceiptBuilder, RpcUnavailableError, b58, blockHash, jcs, jcsSha256, outcomeHash, pathTo, receiptFile, receiptsIn, sha256Hex, verifyReceipt,
  type AccordReceipt, type LightClientProof, type OutcomeWithId, type ReceiptRecord, type ReceiptVerdict,
} from "../src/index.js";
import { fixture, receiptsOf } from "./receiptfixtures.js";

const status = (v: ReceiptVerdict) => Object.fromEntries(v.domains.map((d) => [d.name, d.status]));
const detail = (v: ReceiptVerdict, name: string) => v.domains.find((d) => d.name === name)!.detail;
const rebind = (r: AccordReceipt) => { r.binding_hash = `sha256:${jcsSha256(r.record)}`; return r; };
const clone = (r: AccordReceipt) => structuredClone(r);

let a6: AccordReceipt[];
let a13: AccordReceipt[];
beforeAll(async () => {
  a6 = await receiptsOf("a6");
  a13 = await receiptsOf("a13-revoke");
});
afterEach(() => vi.unstubAllGlobals());

const one = (list: AccordReceipt[], event: string) => list.find((r) => r.record.event === event)!;

describe("receipts from recorded transactions", () => {
  it("a13's buyer revoke: an agent-permission change, proven and approved, no enclave part", () => {
    expect(a13).toHaveLength(1);
    const r = a13[0]!;
    expect(r.record).toMatchObject({
      schema: "accord.change.v1", kind: "agent-permission", event: "agent_key_revoked", ref: "a13.accord-v2.testnet#agent-key",
      agreement: "a13.accord-v2.testnet", data: { reason: "buyer" }, change: { after: null },
      actor: { account: "northwind-demo.testnet", relayed_by: null }, cause: null, release: { factory: "accord-v2.testnet", version: 4 },
      chain: { tx_hash: "8b8FC1HeiHCTJcUaga87zWuNCg6LTgYGYDzRptdHh2H3" },
    });
    const v = verifyReceipt(r);
    expect(v.ok).toBe(true);
    expect(status(v)).toEqual({ binding: "pass", signature: "absent", inclusion: "pass", witnesses: "pass", attestation: "absent", enclave: "absent", anchor: "pass" });
    expect(detail(v, "anchor")).toMatch(/^NEAR testnet block 276840945 .* at 2026-11-08T23:14:30/);
  });

  it("a6's negotiation: all seven domains pass for the Sealed Table's signed outcome", () => {
    expect(a6.map((r) => r.record.event)).toEqual(["negotiation_requested", "terms_proposed", "act_refused", "agent_key_revoked"]);
    const r = one(a6, "terms_proposed");
    expect(r.record).toMatchObject({ schema: "accord.inference.v1", kind: "negotiation", job: { name: "sealed_table" }, actor: { account: "accord-keeper.testnet" } });
    expect(r.inclusion.path).toHaveLength(3);
    const v = verifyReceipt(r);
    expect(v.ok).toBe(true);
    expect(v.domains.map((d) => d.status)).toEqual(RECEIPT_DOMAINS.map(() => "pass"));
    expect(detail(v, "signature")).toMatch(/4 model responses, each EIP-191 signature recovered .* terms_hash recomputed/);
    expect(detail(v, "attestation")).toMatch(/raw report not retained/);
    expect(detail(v, "enclave")).toMatch(/release 3 of accord-v2.testnet .* pubkey run 13682/);
    expect(r.attestation).toMatchObject({ model: "z-ai/glm-5.3-flash", report: null });
  });

  it("a6's refused redirect and its revoke are each a receipt that checks", () => {
    for (const e of ["negotiation_requested", "act_refused", "agent_key_revoked"]) {
      const v = verifyReceipt(one(a6, e));
      expect(v.ok, `${e}: ${JSON.stringify(v.domains)}`).toBe(true);
    }
    expect(one(a6, "act_refused").record).toMatchObject({ schema: "accord.action.v1", kind: "refusal", data: { code: "ERR_PAYEE_MISMATCH" } });
  });

  it("checks with no network: fetch is never called", () => {
    vi.stubGlobal("fetch", () => { throw new Error("the verifier must not use the network"); });
    for (const r of [...a6, ...a13]) expect(verifyReceipt(r).ok).toBe(true);
  });

  it("a head or producer set you pin is named as trusted", () => {
    const r = a13[0]!;
    const v = verifyReceipt(r);
    expect(detail(verifyReceipt(r, { trustHeads: [v.head!.hash] }), "witnesses")).toMatch(/a head you trust/);
    expect(detail(verifyReceipt(r, { trustProducers: [v.head!.producers_hash] }), "witnesses")).toMatch(/a producer set you trust/);
    expect(detail(v, "witnesses")).toMatch(/compare head .* with any NEAR node, or pin it/);
  });

  it("files: one receipt stays a receipt, several make a bundle", () => {
    expect(receiptFile([a13[0]!])).toBe(a13[0]);
    const bundle = receiptFile(a6);
    expect(receiptsIn(JSON.parse(JSON.stringify(bundle)))).toHaveLength(4);
    expect(receiptsIn(a6)).toHaveLength(4);
  });

  it("refuses a receipt id that the transaction does not reach", () => {
    const f = fixture("a13-revoke");
    const key = Object.keys(f.calls).find((k) => k.includes("EXPERIMENTAL_tx_status"))!;
    expect(() => pathTo(f.calls[key] as never, "CAkEkeFYhcWcP8ghUHUqYnFcWY8cL9dE1PahGxQoRx1X")).toThrow(/not reached/);
  });
});

describe("tampering fails the domain that covers it", () => {
  it("changing the record without rebinding fails binding", () => {
    const r = clone(a13[0]!);
    r.record.data.reason = "canary";
    const v = verifyReceipt(r);
    expect(v.ok).toBe(false);
    expect(status(v).binding).toBe("fail");
  });

  it("changing the record and rebinding still fails: the log says otherwise", () => {
    const r = rebind(Object.assign(clone(a13[0]!), {}));
    r.record.data.public_key = "ed25519:11111111111111111111111111111111";
    rebind(r);
    const v = verifyReceipt(r);
    expect(status(v).binding).toBe("fail");
    expect(detail(v, "binding")).toMatch(/log data differs/);
  });

  it("forging the log and the outcome together fails inclusion", () => {
    const r = clone(a13[0]!);
    const forged = r.evidence.log.replace('"reason":"buyer"', '"reason":"canary"');
    r.evidence.log = forged;
    r.inclusion.path[r.inclusion.path.length - 1]!.outcome_proof.outcome.logs[0] = forged;
    r.record.data.reason = "canary";
    rebind(r);
    const v = verifyReceipt(r);
    expect(status(v).binding).toBe("pass");
    expect(status(v).inclusion).toBe("fail");
    expect(status(v).anchor).toBe("absent");
    expect(v.ok).toBe(false);
  });

  it("a forged approval fails witnesses, and the receipt is not ok", () => {
    const r = clone(a13[0]!);
    const i = r.inclusion.head.approvals_after_next.findIndex(Boolean);
    r.inclusion.head.approvals_after_next[i] = r.inclusion.head.approvals_after_next.find((a, j) => a && j !== i)!;
    const v = verifyReceipt(r);
    expect(status(v).witnesses).toBe("fail");
    expect(v.ok).toBe(false);
  });

  it("a record whose actor, cause, release or network the evidence does not give fails binding, even rebound", () => {
    const cases: [string, (r: AccordReceipt) => void, RegExp][] = [
      ["relayed actor", (r) => { r.record.actor = { account: "someone.testnet", public_key: null, relayed_by: r.record.actor.account }; }, /actor is not the transaction's signer/],
      ["cause", (r) => { r.record.cause = { event: "act_refused", seq: 1, code: "ERR_PAYEE_MISMATCH", reason: "buyer" }; }, /cause is not what the outcome logged/],
      ["release", (r) => { r.evidence.release = null; }, /attached release is not the record's/],
      ["network", (r) => { r.record.network = "mainnet"; }, /is not a mainnet account/],
    ];
    for (const [name, change, why] of cases) {
      const r = clone(a13[0]!);
      change(r);
      const v = verifyReceipt(rebind(r));
      expect(status(v).binding, name).toBe("fail");
      expect(detail(v, "binding"), name).toMatch(why);
      expect(v.ok, name).toBe(false);
    }
  });

  it("a relayed actor must be the delegate action's sender, proven by the path", () => {
    const r = clone(a13[0]!);
    const signer = r.evidence.transaction.signer_id;
    r.evidence.transaction.actions = [{ Delegate: { delegate_action: { sender_id: "someone.testnet", public_key: "ed25519:11111111111111111111111111111111" } } }];
    r.record.actor = { account: "someone.testnet", public_key: null, relayed_by: signer };
    const v = verifyReceipt(rebind(r));
    expect(detail(v, "binding")).toMatch(/not the delegate action's sender whose receipt the path proves/);
  });

  it("an altered job output, rebound, fails signature and enclave", () => {
    const r = clone(one(a6, "terms_proposed"));
    const out = JSON.parse(r.evidence.job_output!) as Record<string, unknown>;
    out.rounds = 1;
    r.evidence.job_output = JSON.stringify(out);
    r.record.job!.output_sha256 = sha256Hex(r.evidence.job_output);
    rebind(r);
    const v = verifyReceipt(r);
    expect(status(v)).toMatchObject({ binding: "pass", signature: "fail", enclave: "fail", attestation: "fail" });
    expect(v.ok).toBe(false);
  });

  it("a model response whose signature does not recover to its signer fails signature", () => {
    const r = clone(one(a6, "terms_proposed"));
    const out = JSON.parse(r.evidence.job_output!) as { responses: { response_hash: string }[] };
    out.responses[0]!.response_hash = "00".repeat(32);
    r.evidence.job_output = JSON.stringify(out);
    r.record.job!.output_sha256 = sha256Hex(r.evidence.job_output);
    rebind(r);
    expect(detail(verifyReceipt(r), "signature")).toMatch(/model response 1's signature recovers to 0x/);
  });

  it("a release that names another Sealed Table key fails", () => {
    const r = clone(one(a6, "terms_proposed"));
    r.evidence.release!.sealed_table.signing_pubkey = r.evidence.release!.payee.signing_pubkey;
    const v = verifyReceipt(r);
    expect(status(v).signature).toBe("fail");
    expect(status(v).enclave).toBe("fail");
  });

  it("a half-formed receipt is a failed verdict, not an exception", () => {
    const r = clone(a13[0]!) as unknown as { record: { chain?: unknown } };
    delete r.record.chain;
    const v = verifyReceipt(r as unknown as AccordReceipt);
    expect(v.ok).toBe(false);
    expect(status(v).binding).toBe("fail");
  });

  it("a file that is not a receipt fails binding", () => {
    const v = verifyReceipt({ schema: "cool.receipt.v2" } as never);
    expect(v.ok).toBe(false);
    expect(status(v).binding).toBe("fail");
  });
});

describe("a fabricated head is not ok unless you pin it", () => {
  const h = (n: number) => baseEncode(new Uint8Array(32).fill(n));
  const cat = (a: Uint8Array, b: Uint8Array) => new Uint8Array([...a, ...b]);
  /**
   * A payment_sent that never happened: a transaction outcome and the agreement's outcome in one made-up block whose
   * outcome root covers both, under a made-up head whose block Merkle root is that block's own hash.
   */
  function forged(producers: AccordReceipt["witnesses"]["producers"] = [], approvals: (string | null)[] = []): AccordReceipt {
    const agreement = "a13.accord-v2.testnet", signer = "mallory.testnet", tx = h(1), rid = h(2);
    const log = `EVENT_JSON:${JSON.stringify({ standard: "accord", version: "1.0.0", event: "payment_sent", data: [{ payment_id: 9, item: 1, amount: "1000000", recipient: signer }] })}`;
    const txOut: OutcomeWithId = { id: tx, block_hash: "", proof: [], outcome: { logs: [], receipt_ids: [rid], gas_burnt: 0, tokens_burnt: "0", executor_id: signer, status: { SuccessReceiptId: rid } } };
    const evOut: OutcomeWithId = { id: rid, block_hash: "", proof: [], outcome: { logs: [log], receipt_ids: [], gas_burnt: 0, tokens_burnt: "0", executor_id: agreement, status: { SuccessValue: "" } } };
    const leafA = sha256(outcomeHash(txOut)), leafB = sha256(outcomeHash(evOut));
    const lite = (height: number, outcome_root: string, block_merkle_root: string) => ({
      height, epoch_id: h(3), next_epoch_id: h(4), prev_state_root: h(5), outcome_root, timestamp_nanosec: "1786000000000000000", next_bp_hash: h(6), block_merkle_root,
    });
    const header = { prev_block_hash: h(7), inner_rest_hash: h(8), inner_lite: lite(100, b58(sha256(cat(leafA, leafB))), h(9)) };
    const block = b58(blockHash(header));
    txOut.block_hash = block;
    evOut.block_hash = block;
    const path: LightClientProof[] = [
      { outcome_proof: txOut, outcome_root_proof: [{ hash: b58(leafB), direction: "Right" }], block_header_lite: header, block_proof: [] },
      { outcome_proof: evOut, outcome_root_proof: [{ hash: b58(leafA), direction: "Left" }], block_header_lite: header, block_proof: [] },
    ];
    const data = { payment_id: 9, item: 1, amount: "1000000", recipient: signer };
    const record: ReceiptRecord = {
      schema: "accord.action.v1", kind: "payment", event: "payment_sent", ref: `${agreement}#payment/9`, network: "testnet", agreement, data,
      change: null, actor: { account: signer, public_key: null, relayed_by: null }, cause: null,
      chain: { tx_hash: tx, receipt_id: rid, log_index: 0, block_hash: block, block_height: 100, timestamp_ns: "1786000000000000000" },
      release: null, job: null,
    };
    return {
      schema: "accord.receipt.v1", record, binding_hash: `sha256:${jcsSha256(record)}`,
      evidence: { log, transaction: { hash: tx, signer_id: signer, public_key: `ed25519:${h(14)}`, nonce: 1, receiver_id: agreement, actions: [], signature: "ed25519:1" }, job_output: null, release: null },
      inclusion: { head: { prev_block_hash: h(10), inner_rest_hash: h(11), inner_lite: lite(110, h(12), block), next_block_inner_hash: h(13), approvals_after_next: approvals }, path },
      witnesses: { epoch_id: h(3), producers },
      attestation: null,
      built: { at: "2026-12-13T00:00:00.000Z", by: "test", rpc: [] },
    };
  }

  it("a producer-less head: binding and inclusion pass, witnesses absent, not ok", () => {
    const v = verifyReceipt(forged());
    expect(status(v)).toMatchObject({ binding: "pass", inclusion: "pass", witnesses: "absent", signature: "absent", enclave: "absent", attestation: "absent" });
    expect(v.ok).toBe(false);
  });

  it("made-up producers whose approvals do not verify fail witnesses, not ok", () => {
    const v = verifyReceipt(forged([{ account_id: "p.testnet", public_key: `ed25519:${h(15)}`, stake: "1000" }], [`ed25519:${baseEncode(new Uint8Array(64).fill(1))}`]));
    expect(status(v)).toMatchObject({ binding: "pass", inclusion: "pass", witnesses: "fail" });
    expect(v.ok).toBe(false);
  });

  it("pinning the head makes it ok, and a pin of another head does not", () => {
    const r = forged();
    const head = verifyReceipt(r).head!.hash;
    expect(verifyReceipt(r, { trustHeads: [head] }).ok).toBe(true);
    expect(verifyReceipt(r, { trustHeads: [h(20)] }).ok).toBe(false);
  });
});

describe("limits on what one file makes the verifier do", () => {
  it("more block producers than the cap fail witnesses", () => {
    const r = clone(a13[0]!);
    r.witnesses.producers = Array.from({ length: 129 }, () => r.witnesses.producers[0]!);
    r.inclusion.head.approvals_after_next = Array.from({ length: 129 }, () => r.inclusion.head.approvals_after_next.find(Boolean)!);
    const v = verifyReceipt(r);
    expect(status(v).witnesses).toBe("fail");
    expect(detail(v, "witnesses")).toMatch(/129 block producers, more than 128/);
    expect(v.ok).toBe(false);
  });

  it("a path longer than the cap fails inclusion, and a deeper Merkle path fails its proof", () => {
    const long = clone(a13[0]!);
    long.inclusion.path = Array.from({ length: 66 }, () => long.inclusion.path[0]!);
    expect(detail(verifyReceipt(long), "inclusion")).toMatch(/66 outcomes in the path, more than 65/);
    const deep = clone(a13[0]!);
    deep.inclusion.path[0]!.block_proof = Array.from({ length: 65 }, () => deep.inclusion.path[0]!.block_proof[0]!);
    expect(detail(verifyReceipt(deep), "inclusion")).toMatch(/deeper than 64/);
  });

  it("a file with more receipts than the cap is refused", () => {
    expect(receiptsIn(Array.from({ length: 1000 }, () => a13[0]!))).toHaveLength(1000);
    expect(() => receiptsIn({ schema: "accord.receipts.v1", receipts: Array.from({ length: 1001 }, () => a13[0]!) })).toThrow(/more than 1000/);
  });
});

describe("the builder's kept head", () => {
  it("a kept head that a proof call refuses is replaced once; a fresh one is not retried", async () => {
    const f = fixture("a13-revoke");
    let heads = 0, refuse = 0;
    const call = async <T,>(method: string, params: object): Promise<T> => {
      if (method === "next_light_client_block") heads++;
      if (method === "EXPERIMENTAL_light_client_proof" && refuse > 0) { refuse--; throw new Error("the head is not after the outcome's block"); }
      const key = jcs({ method, params });
      if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 160)}`);
      return structuredClone(f.calls[key]) as T;
    };
    const b = new ReceiptBuilder({ network: "testnet", call, now: () => f.built_at });
    await b.forTransaction(f.agreement, f.txs[0]!);
    const first = heads;
    refuse = 1;
    const again = await b.forTransaction(f.agreement, f.txs[0]!);
    expect(heads).toBeGreaterThan(first);
    expect(verifyReceipt(again[0]!).ok).toBe(true);
    refuse = 1;
    const fresh = new ReceiptBuilder({ network: "testnet", call, now: () => f.built_at });
    await expect(fresh.forTransaction(f.agreement, f.txs[0]!)).rejects.toThrow(/not after/);
  });
  it("a busy RPC keeps the head: the build fails without reading a new one", async () => {
    const f = fixture("a13-revoke");
    let heads = 0, busy = 0;
    const call = async <T,>(method: string, params: object): Promise<T> => {
      if (method === "next_light_client_block") heads++;
      if (method === "EXPERIMENTAL_light_client_proof" && busy > 0) { busy--; throw new RpcUnavailableError(method, true, 1, { url: "https://rpc.example", error: new Error("429") }); }
      const key = jcs({ method, params });
      if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 160)}`);
      return structuredClone(f.calls[key]) as T;
    };
    const b = new ReceiptBuilder({ network: "testnet", call, now: () => f.built_at });
    await b.forTransaction(f.agreement, f.txs[0]!);
    const first = heads;
    busy = 1;
    await expect(b.forTransaction(f.agreement, f.txs[0]!)).rejects.toThrow(/unavailable/i);
    expect(heads).toBe(first);
    expect(verifyReceipt((await b.forTransaction(f.agreement, f.txs[0]!))[0]!).ok).toBe(true);
    expect(heads).toBe(first);
  });
});
