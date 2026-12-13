// Black Box recordings (src/blackbox.ts): a6's real negotiation receipt and a sealed log slice checked offline, and the
// edit each check catches. Nothing here reads the network.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  BLACKBOX_SCHEMA, NOTARIES, formatRecording, logSegment, notaryFor, recordingSummary, verifyRecording, withCheckpoints, type Recording,
} from "../src/blackbox.js";
import { chainEntry, sealRecord, type ActionRecord, type ChangeRecord, type LogEntry, type LogRecord } from "../src/receiptlog.js";
import { receiptKey } from "../src/receiptkey.js";
import { receiptsIn, type AccordReceipt } from "../src/receipt.js";

const A6 = "a6.accord-v2.testnet";
const a6 = JSON.parse(readFileSync(new URL("../../../../apps/web/public/receipts/a6-negotiation.receipt.json", import.meta.url), "utf8")) as AccordReceipt;
const key = receiptKey(KeyPair.fromRandom("ed25519").toString());
const clone = <T>(v: T): T => structuredClone(v);

const intent = (agreement: string, n: number): ActionRecord => ({
  schema: "accord.action.v1", kind: "agent.intent", ref: `agent_action:${n}`,
  data: { agreement, trigger: "auto", instruction: "pay item 1", intent: { item: 1, amount: "16000000", recipient: "halcyon-demo.testnet" } },
  actor: { service: "app", account: agreement }, at: `2026-11-08T23:0${n}:00.000Z`,
});
const config: ChangeRecord = {
  schema: "accord.change.v1", kind: "params", ref: "service:agent#config", before_hash: null, after_hash: "ab".repeat(32),
  after: { planner: "literal" }, actor: { service: "agent" }, at: "2026-11-08T22:00:00.000Z",
};
const other = (n: number): ActionRecord => ({ ...intent("a7.accord-v2.testnet", n), ref: `agent_action:x${n}` });

function chain(records: LogRecord[]): LogEntry[] {
  const out: LogEntry[] = [];
  for (const r of records) out.push(chainEntry("accord-ops", out.at(-1) ?? null, sealRecord(r, key)));
  return out;
}

// seq 0 another room, 1 the agent's config, 2 a6's intent, 3 another room, 4 a6's intent, 5 another room
const log = chain([other(1), config, intent(A6, 2), other(3), intent(A6, 4), other(5)]);
const mine = (e: LogEntry) => e.seq === 1 || e.seq === 2 || e.seq === 4;

function recording(o: { checkpoints?: { seq: number; head: string }[]; from?: number } = {}): Recording {
  const from = o.from ?? 1;
  const cps = (o.checkpoints ?? []).map((c) => ({ log: "accord-ops", ...c, contract: "notary.accord-v2.testnet", tx: "Tx" }));
  return {
    schema: BLACKBOX_SCHEMA,
    subject: { agreement: A6, network: "testnet" },
    recorded_at: "2026-12-14T00:00:00.000Z",
    receipts: [clone(a6)],
    log: logSegment(clone(log.slice(from)), mine, cps, log[from - 1]?.entry_hash),
    gaps: [],
  };
}

describe("verifyRecording", () => {
  it("checks a real receipt and the log slice; the log reads not checked until a notary checkpoint covers it", () => {
    const r = verifyRecording(recording());
    expect(r.problems).toEqual([]);
    expect(r.entries.map((e) => [e.source, e.what])).toEqual([
      ["chain", "terms_proposed"], ["log", "params"], ["log", "agent.intent"], ["log", "agent.intent"],
    ]);
    expect(r.entries[0]!.status).toBe("pass");
    expect(r.entries[1]!.about).toBe("context");
    for (const e of r.entries.slice(1)) {
      expect(e.status).toBe("not checked");
      expect(e.checks.find((c) => c.name === "anchor")!.status).toBe("not checked");
      expect(e.checks.filter((c) => c.name !== "anchor").every((c) => c.status === "pass")).toBe(true);
    }
    expect(r.ok).toBe(true);
    expect(r.status).toBe("not checked");
    expect(r.log).toMatchObject({ from: 1, head_seq: 5, head: log[5]!.entry_hash, anchored: null });
    expect(recordingSummary(r)).toBe("blackbox: ok · 4 entries · 1 pass · 0 fail · 3 not checked");
  });

  it("passes every log entry a notary checkpoint covers, and only those", () => {
    const r = verifyRecording(recording({ checkpoints: [{ seq: 2, head: log[2]!.entry_hash }] }));
    const status = Object.fromEntries(r.entries.filter((e) => e.source === "log").map((e) => [e.position, e.status]));
    expect(status).toEqual({ 1: "pass", 2: "pass", 4: "not checked" });
    const all = verifyRecording(recording({ checkpoints: [{ seq: 5, head: log[5]!.entry_hash }] }));
    expect(all.status).toBe("pass");
    expect(all.counts).toEqual({ pass: 4, fail: 0, not_checked: 0 });
  });

  it("anchors against checkpoints read from the notary, replacing the ones the slice came with", () => {
    const f = recording({ checkpoints: [{ seq: 5, head: "f".repeat(64) }] });
    expect(verifyRecording(f).status).toBe("fail"); // a head the log does not reach: rewritten, or a forged checkpoint
    const notary = notaryFor(f.log!, "testnet")!;
    expect(notary).toEqual(NOTARIES.testnet);
    expect(notaryFor({ ...f.log!, notary: { contract: "n.test", account: "k.test" } }, "testnet")).toEqual({ contract: "n.test", account: "k.test" });
    const onChain = [{ log: "accord-ops", seq: 5, head: log[5]!.entry_hash, block: 7 }, { log: "other", seq: 1, head: "0".repeat(64) }];
    const read = withCheckpoints(f.log!, notary, onChain);
    expect(read.checkpoints).toEqual([{ log: "accord-ops", seq: 5, head: log[5]!.entry_hash, block: 7, contract: "notary.accord-v2.testnet" }]);
    const r = verifyRecording({ ...f, log: read });
    expect(r.counts).toEqual({ pass: 4, fail: 0, not_checked: 0 });
    expect(r.entries.find((e) => e.source === "log")!.checks.find((c) => c.name === "anchor")!.detail).toBe("reaches the notary checkpoint at 5 on notary.accord-v2.testnet in block 7");
  });

  it("an edited on-chain record fails its receipt's binding", () => {
    const f = recording();
    f.receipts[0]!.record.chain.block_height += 1;
    const r = verifyRecording(f);
    expect(r.ok).toBe(false);
    expect(r.entries[0]!.status).toBe("fail");
    expect(r.entries[0]!.reason).toMatch(/^binding/);
  });

  it("an edited log record fails binding at that entry only", () => {
    const f = recording();
    ((f.log!.entries[1]!.record as ActionRecord).data as { intent: { amount: string } }).intent.amount = "99000000";
    const r = verifyRecording(f);
    const bad = r.entries.filter((e) => e.status === "fail");
    expect(bad.map((e) => e.position)).toEqual([2]);
    expect(bad[0]!.checks.find((c) => c.name === "binding")!.status).toBe("fail");
  });

  it("a re-sealed edit (new binding hash, new entry hash) fails chain, and a checkpoint shows the rewrite", () => {
    const f = recording({ checkpoints: [{ seq: 5, head: log[5]!.entry_hash }] });
    const e = f.log!.entries[1]!;
    (e.record as ActionRecord).at = "2026-11-09T00:00:00.000Z";
    const forged = chainEntry("accord-ops", { seq: 1, entry_hash: e.prev }, sealRecord(e.record, key));
    f.log!.entries[1] = forged;
    f.log!.links[forged.seq - f.log!.from] = { binding_hash: forged.binding_hash, sig_hash: f.log!.links[1]!.sig_hash };
    const r = verifyRecording(f);
    expect(r.ok).toBe(false);
    const at2 = r.entries.find((x) => x.position === 2)!;
    expect(at2.status).toBe("fail");
    expect(at2.checks.find((c) => c.name === "anchor")!.status).toBe("fail");
  });

  it("a removed link breaks the chain for every entry after it", () => {
    const f = recording();
    f.log!.links.splice(2, 1);
    const r = verifyRecording(f);
    expect(r.entries.find((e) => e.position === 4)!.status).toBe("fail");
  });

  it("a record about another agreement fails subject", () => {
    const f = recording({ from: 0 });
    f.log!.entries.push(clone(log[0]!));
    f.log!.entries.sort((a, b) => a.seq - b.seq);
    const r = verifyRecording(f);
    const e = r.entries.find((x) => x.position === 0)!;
    expect(e.status).toBe("fail");
    expect(e.checks[0]).toMatchObject({ name: "subject", status: "fail" });
  });

  it("a receipt of another agreement fails subject", () => {
    const f = recording();
    f.subject.agreement = "a7.accord-v2.testnet";
    f.log = null;
    expect(verifyRecording(f).entries[0]!.reason).toMatch(/^subject/);
  });

  it("never throws on a malformed file", () => {
    for (const x of [null, 1, "x", [], {}, { schema: BLACKBOX_SCHEMA }, { ...recording(), receipts: [null] }, { ...recording(), log: { log: "x" } }, { ...recording(), log: { ...recording().log, entries: [null] } }]) {
      const r = verifyRecording(x);
      expect(r.ok).toBe(false);
    }
  });

  it("formats like the CLI and is read by receiptsIn as a receipt bundle", () => {
    const lines = formatRecording(verifyRecording(recording()));
    expect(lines[0]).toBe(`blackbox  ${A6} · testnet · 4 entries`);
    expect(lines.at(-1)).toBe("blackbox: ok · 4 entries · 1 pass · 0 fail · 3 not checked");
    expect(receiptsIn(recording())).toHaveLength(1);
  });
});
