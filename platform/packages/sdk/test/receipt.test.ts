// accord.receipt.v1 against recorded testnet transactions (a6's negotiation, refusal and revoke on release 3; a13's
// buyer revoke on release 4): built from replayed RPC answers, then checked with no network at all. Every tamper case
// changes one thing a forger would change and must fail the domain that covers it.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RECEIPT_DOMAINS, jcsSha256, pathTo, receiptFile, receiptsIn, sha256Hex, verifyReceipt, type AccordReceipt, type ReceiptVerdict,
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

  it("a forged approval fails witnesses, which does not gate ok", () => {
    const r = clone(a13[0]!);
    const i = r.inclusion.head.approvals_after_next.findIndex(Boolean);
    r.inclusion.head.approvals_after_next[i] = r.inclusion.head.approvals_after_next.find((a, j) => a && j !== i)!;
    const v = verifyReceipt(r);
    expect(status(v).witnesses).toBe("fail");
    expect(v.ok).toBe(true);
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
