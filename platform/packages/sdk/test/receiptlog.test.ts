// The receipt log (src/receiptlog.ts): sealing, chaining, and the tampering each check catches, all offline.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  LOG_GENESIS, chainEntry, commitValue, configChange, logReceipt, sealRecord, verifyChain, verifyLogReceipt,
  type ActionRecord, type LogEntry, type LogRecord,
} from "../src/receiptlog.js";
import { receiptKey } from "../src/receiptkey.js";

const key = receiptKey(KeyPair.fromRandom("ed25519").toString());
const other = receiptKey(KeyPair.fromRandom("ed25519").toString());
const actor = { service: "test" };

const action = (n: number): ActionRecord => ({ schema: "accord.action.v1", kind: "agent.intent", ref: `a${n}.testnet`, data: { item: n }, actor, at: `2026-12-13T00:00:0${n}.000Z` });

function build(records: LogRecord[], k = key): LogEntry[] {
  const out: LogEntry[] = [];
  for (const r of records) out.push(chainEntry("t", out.at(-1) ?? null, sealRecord(r, k)));
  return out;
}
const clone = <T>(v: T): T => structuredClone(v);

describe("chaining", () => {
  it("starts at genesis and links each entry to the one before", () => {
    const log = build([action(1), action(2), action(3)]);
    expect(log[0]!.prev).toBe(LOG_GENESIS);
    expect(log[1]!.prev).toBe(log[0]!.entry_hash);
    expect(log.map((e) => e.seq)).toEqual([0, 1, 2]);
    const r = verifyChain(log);
    expect(r.ok).toBe(true);
    expect(r.domains).toEqual({ binding: "pass", signature: "pass", chain: "pass", anchor: "pending" });
    expect(r.head).toBe(log[2]!.entry_hash);
  });

  it("reads unsigned entries as absent, and fails them only when signatures are required", () => {
    const log = build([action(1)], null as never);
    expect(log[0]!.sig).toBeNull();
    expect(verifyChain(log).domains.signature).toBe("absent");
    expect(verifyChain(log).ok).toBe(true);
    expect(verifyChain(log, { requireSignatures: true }).ok).toBe(false);
  });
});

describe("tamper detection", () => {
  const log = build([action(1), action(2), action(3), action(4)]);

  it("an edited record fails binding", () => {
    const t = clone(log);
    (t[1]!.record as ActionRecord).data = { item: 99 };
    const r = verifyChain(t);
    expect(r.ok).toBe(false);
    expect(r.domains.binding).toBe("fail");
    expect(r.problems[0]).toMatchObject({ seq: 1, domain: "binding" });
  });

  it("an edited record re-hashed to fit fails the chain at the next entry", () => {
    const t = clone(log);
    const forged = chainEntry("t", t[0]!, sealRecord({ ...action(2), data: { item: 99 } }, key));
    t[1] = forged;
    const r = verifyChain(t);
    expect(r.domains.chain).toBe("fail");
    expect(r.problems.some((p) => p.seq === 2 && p.domain === "chain")).toBe(true);
  });

  it("a removed entry fails the chain", () => {
    const t = clone(log);
    t.splice(2, 1);
    expect(verifyChain(t).domains.chain).toBe("fail");
  });

  it("swapped entries fail the chain", () => {
    const t = clone(log);
    [t[1], t[2]] = [t[2]!, t[1]!];
    expect(verifyChain(t).domains.chain).toBe("fail");
  });

  it("a stripped signature fails the chain, because the entry hash covers it", () => {
    const t = clone(log);
    t[2]!.sig = null;
    expect(verifyChain(t).domains.chain).toBe("fail");
  });

  it("a forged signature fails signature", () => {
    const t = clone(log);
    t[0]!.sig!.value = sealRecord(action(9), key).sig!.value;
    expect(verifyChain(t).domains.signature).toBe("fail");
  });

  it("a signature from an untrusted key fails when keys are pinned", () => {
    expect(verifyChain(log, { trustedKeys: [other.publicKey] }).domains.signature).toBe("fail");
    expect(verifyChain(log, { trustedKeys: [key.publicKey] }).domains.signature).toBe("pass");
  });

  it("a log rewritten from genesis passes its own chain but fails the on-chain checkpoint", () => {
    const cp = { log: "t", seq: 2, head: log[2]!.entry_hash };
    expect(verifyChain(log, { checkpoints: [cp] }).domains.anchor).toBe("pending");
    expect(verifyChain(log.slice(0, 3), { checkpoints: [cp] }).domains.anchor).toBe("pass");
    const rewritten = build([action(1), { ...action(2), data: { item: 99 } }, action(3), action(4)]);
    const r = verifyChain(rewritten, { checkpoints: [cp] });
    expect(r.domains.chain).toBe("pass");
    expect(r.domains.anchor).toBe("fail");
    expect(r.ok).toBe(false);
  });

  it("a log truncated below a checkpoint fails anchor", () => {
    const r = verifyChain(log.slice(0, 2), { checkpoints: [{ log: "t", seq: 3, head: log[3]!.entry_hash }] });
    expect(r.domains.anchor).toBe("fail");
    expect(r.problems[0]!.detail).toMatch(/entries were removed/);
  });
});

describe("one receipt out of the log", () => {
  const log = build([action(1), action(2), action(3), action(4)]);

  it("walks from its entry to the head", () => {
    const r = logReceipt(log, 1);
    expect(r.path).toHaveLength(2);
    expect(verifyLogReceipt(r)).toMatchObject({ ok: true, domains: { binding: "pass", signature: "pass", inclusion: "pass", anchor: "pending" } });
    const cp = { log: "t", seq: 3, head: log[3]!.entry_hash };
    expect(verifyLogReceipt(r, { checkpoint: cp }).domains.anchor).toBe("pass");
    expect(verifyLogReceipt(r, { checkpoint: { ...cp, head: LOG_GENESIS } }).domains.anchor).toBe("fail");
  });

  it("fails inclusion when the path is altered and binding when the record is", () => {
    const r = logReceipt(log, 0);
    const p = clone(r);
    p.path[1]!.binding_hash = LOG_GENESIS;
    expect(verifyLogReceipt(p).domains.inclusion).toBe("fail");
    const b = clone(r);
    (b.entry.record as ActionRecord).ref = "evil.testnet";
    expect(verifyLogReceipt(b).domains.binding).toBe("fail");
  });

  it("proves the newest entry with an empty path", () => {
    expect(verifyLogReceipt(logReceipt(log, 3)).ok).toBe(true);
  });
});

describe("configuration changes", () => {
  it("seals the first configuration and each change, not a restart with the same one", () => {
    const first = configChange("service:agent#config", "params", { preflight: false }, null, actor);
    expect(first).toMatchObject({ before_hash: null, after_hash: commitValue({ preflight: false }) });
    expect(configChange("service:agent#config", "params", { preflight: false }, first, actor)).toBeNull();
    const next = configChange("service:agent#config", "params", { preflight: true }, first, actor);
    expect(next!.before_hash).toBe(first!.after_hash);
  });

  it("salts private material so the hash does not reveal it", () => {
    expect(commitValue({ limit: 10 }, "s1")).not.toBe(commitValue({ limit: 10 }));
    expect(commitValue({ limit: 10 }, "s1")).not.toBe(commitValue({ limit: 10 }, "s2"));
  });

  it("refuses an unknown record schema", () => {
    expect(() => sealRecord({ ...action(1), schema: "cool.change.v2" } as never)).toThrow(/unknown record schema/);
  });
});
