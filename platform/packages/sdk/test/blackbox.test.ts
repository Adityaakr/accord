// Black Box recordings (src/blackbox.ts): a6's real negotiation receipt and a sealed log slice checked offline, and the
// edit each check catches. Nothing here reads the network.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  BLACKBOX_SCHEMA, NOTARIES, activityEvents, formatRecording, logSegment, parseNotaryPair, readNotaryFor, recordingSummary, verifyRecording as verifyWith, withCheckpoints,
  type BlackboxOptions, type LogSegment, type Recording,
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

function chain(records: LogRecord[], by = key): LogEntry[] {
  const out: LogEntry[] = [];
  for (const r of records) out.push(chainEntry("accord-ops", out.at(-1) ?? null, sealRecord(r, by)));
  return out;
}

// a6's on-chain events as a chain read lists them: the one transaction and event its receipt is about
const A6_EVENTS = [{ tx: a6.record.chain.tx_hash, event: a6.record.event }];
// the sealer's key is the one this check pins, as a verifier pins a service's published key
const verifyRecording = (f: unknown, o: BlackboxOptions = {}) => verifyWith(f, { trustedKeys: [key.publicKey], events: A6_EVENTS, ...o });
// checkpoints as if read from the notary contract at verify time
const notaryRead = (...cps: { seq: number; head: string }[]): BlackboxOptions => ({
  notary: { contract: "notary.accord-v2.testnet", account: "accord-keeper.testnet", checkpoints: cps.map((c) => ({ log: "accord-ops", ...c, block: 7 })) },
});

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
  it("checks a real receipt and the log slice; with no notary read the log's anchor reads not checked", () => {
    const r = verifyRecording(recording());
    expect(r.problems).toEqual([]);
    expect(r.entries.map((e) => [e.source, e.what])).toEqual([
      ["chain", "terms_proposed"], ["log", "params"], ["log", "agent.intent"], ["log", "agent.intent"],
    ]);
    expect(r.entries[0]!.status).toBe("pass");
    expect(r.entries[1]!.about).toBe("context");
    for (const e of r.entries.slice(1)) {
      expect(e.status).toBe("not checked");
      expect(e.checks.find((c) => c.name === "anchor")).toMatchObject({ status: "not checked", detail: expect.stringMatching(/^needs a notary read/) });
      expect(e.checks.filter((c) => c.name !== "anchor").every((c) => c.status === "pass")).toBe(true);
    }
    expect(r.ok).toBe(true);
    expect(r.status).toBe("not checked");
    expect(r.log).toMatchObject({ from: 1, head_seq: 5, head: log[5]!.entry_hash, anchored: null });
    expect(recordingSummary(r)).toBe("blackbox: ok · 4 entries · 1 pass · 0 fail · 3 not checked");
  });

  it("passes every log entry a checkpoint read from the notary covers, and only those", () => {
    const r = verifyRecording(recording(), notaryRead({ seq: 2, head: log[2]!.entry_hash }));
    const status = Object.fromEntries(r.entries.filter((e) => e.source === "log").map((e) => [e.position, e.status]));
    expect(status).toEqual({ 1: "pass", 2: "pass", 4: "not checked" });
    const all = verifyRecording(recording(), notaryRead({ seq: 5, head: log[5]!.entry_hash }, { seq: 9, head: "e".repeat(64) }));
    expect(all.status).toBe("pass");
    expect(all.counts).toEqual({ pass: 4, fail: 0, not_checked: 0 });
    expect(all.entries.find((e) => e.source === "log")!.checks.find((c) => c.name === "anchor")!.detail).toBe("reaches the notary checkpoint at 5 on notary.accord-v2.testnet by accord-keeper.testnet in block 7");
    // a head the notary holds that the log does not reach: rewritten
    expect(verifyRecording(recording(), notaryRead({ seq: 5, head: "f".repeat(64) })).status).toBe("fail");
  });

  it("never takes the checkpoints a file carries as the notary's word", () => {
    for (const head of [log[5]!.entry_hash, "f".repeat(64)]) {
      const r = verifyRecording(recording({ checkpoints: [{ seq: 5, head }] }));
      expect(r.counts).toEqual({ pass: 1, fail: 0, not_checked: 3 });
      expect(r.log!.anchored).toBeNull();
    }
    const f = recording();
    const read = withCheckpoints(f.log!, NOTARIES.testnet!, [{ log: "accord-ops", seq: 5, head: log[5]!.entry_hash, block: 7 }, { log: "other", seq: 1, head: "0".repeat(64) }]);
    expect(read.notary).toEqual(NOTARIES.testnet);
    expect(read.checkpoints).toEqual([{ log: "accord-ops", seq: 5, head: log[5]!.entry_hash, block: 7, contract: "notary.accord-v2.testnet" }]);
  });

  it("reads only a notary pair the verifier pins; a log naming none or another pair is not checked, never failed", async () => {
    // the hosted keeper's heads for accord-ops: they are not this log's
    const reads: string[] = [];
    const chainRead = async (contract: string, account: string, name: string) => {
      reads.push(`${contract} ${account}`);
      if (contract === NOTARIES.testnet!.contract) return [{ log: name, seq: 5, head: "c".repeat(64) }];
      if (contract === "notary.self.testnet") return [{ log: name, seq: 5, head: log[5]!.entry_hash }];
      throw new Error("no such account");
    };
    const f = recording();
    const none = await readNotaryFor(f.log!, "testnet", chainRead);
    expect(none).toEqual({ unread: "this log is not the one notary.accord-v2.testnet checkpoints: the slice names no notary" });
    const r = verifyRecording(f, none);
    expect(r.counts).toEqual({ pass: 1, fail: 0, not_checked: 3 });
    expect(r.entries.find((e) => e.source === "log")!.checks.find((c) => c.name === "anchor")!.detail).toBe("needs a notary read: this log is not the one notary.accord-v2.testnet checkpoints: the slice names no notary");

    // a self-hosted notary: not checked unless the verifier pins its pair, then read and passed, naming both
    const own = { ...f, log: { ...f.log!, notary: { contract: "notary.self.testnet", account: "keeper.self.testnet" } } };
    const unpinned = await readNotaryFor(own.log, "testnet", chainRead);
    expect(unpinned).toEqual({ unread: "checkpointed by keeper.self.testnet on notary.self.testnet, not a pinned Accord notary" });
    expect(verifyRecording(own, unpinned).counts).toEqual({ pass: 1, fail: 0, not_checked: 3 });
    expect(reads).toEqual([]);
    const pinned = await readNotaryFor(own.log, "testnet", chainRead, [parseNotaryPair("notary.self.testnet:keeper.self.testnet")]);
    const ok = verifyRecording(own, pinned);
    expect(ok.counts).toEqual({ pass: 4, fail: 0, not_checked: 0 });
    expect(ok.status).toBe("pass");
    expect(ok.entries.find((e) => e.source === "log")!.checks.find((c) => c.name === "anchor")!.detail).toBe("reaches the notary checkpoint at 5 on notary.self.testnet by keeper.self.testnet (a notary this check was told to trust, not Accord's hosted one)");

    const hosted = { ...f.log!, notary: NOTARIES.testnet! };
    expect(await readNotaryFor(hosted, "testnet", async () => { throw new Error("rpc down"); })).toEqual({ unread: "notary.accord-v2.testnet could not be read from NEAR testnet (rpc down)" });
    expect(() => parseNotaryPair("notary.self.testnet")).toThrow(/<contract>:<account>/);
  });

  it("a forger's own account on the hosted notary contract anchors nothing: an edited, unsigned, re-chained slice never passes", async () => {
    // 1. edit an agent record, re-seal it unsigned and re-chain
    const edited = intent(A6, 2);
    (edited.data as { intent: { recipient: string } }).intent.recipient = "evil.testnet";
    const forgedLog: LogEntry[] = [];
    for (const r of [other(1), config, edited, other(3), intent(A6, 4), other(5)]) forgedLog.push(chainEntry("accord-ops", forgedLog.at(-1) ?? null, sealRecord(r)));
    // 2. checkpoint the forged head on the hosted contract from the forger's own account (the contract keeps it under them)
    const chainRead = async (contract: string, account: string, name: string) =>
      contract === NOTARIES.testnet!.contract && account === "x.testnet" ? [{ log: name, seq: 5, head: forgedLog[5]!.entry_hash }] : [{ log: name, seq: 5, head: log[5]!.entry_hash }];
    // 3. name that account in the file
    const f = recording();
    f.log = { ...logSegment(forgedLog.slice(1), mine, [], forgedLog[0]!.entry_hash)!, notary: { contract: NOTARIES.testnet!.contract, account: "x.testnet" } };
    const read = await readNotaryFor(f.log, "testnet", chainRead);
    expect(read).toEqual({ unread: "checkpointed by x.testnet on notary.accord-v2.testnet, not a pinned Accord notary" });
    const r = verifyRecording(f, read);
    expect(r.status).not.toBe("pass");
    expect(r.entries.filter((e) => e.source === "log").every((e) => e.status === "not checked")).toBe(true);
    // naming the hosted pair instead reads the keeper's real heads, which the forged walk does not reach
    f.log.notary = NOTARIES.testnet;
    const real = verifyRecording(f, await readNotaryFor(f.log, "testnet", chainRead));
    expect(real.entries.filter((e) => e.source === "log").every((e) => e.status === "fail")).toBe(true);
  });

  it("an unsigned log record never lets the recording read pass overall", () => {
    const unsignedLog: LogEntry[] = [];
    for (const r of [other(1), config, intent(A6, 2), other(3), intent(A6, 4), other(5)]) unsignedLog.push(chainEntry("accord-ops", unsignedLog.at(-1) ?? null, sealRecord(r)));
    const f = recording();
    f.log = logSegment(unsignedLog.slice(1), mine, [], unsignedLog[0]!.entry_hash);
    const r = verifyRecording(f, { notary: { ...NOTARIES.testnet!, checkpoints: [{ log: "accord-ops", seq: 5, head: unsignedLog[5]!.entry_hash }] } });
    expect(r.counts).toEqual({ pass: 4, fail: 0, not_checked: 0 });
    expect(r.unsigned).toBe(3);
    expect(r.status).toBe("not checked");
    expect(recordingSummary(r)).toBe("blackbox: ok · 4 entries · 4 pass · 0 fail · 0 not checked · 3 unsigned (partly checked)");
  });

  it("says the slice stops short when the notary's only checkpoint is past its last link", () => {
    const r = verifyRecording(recording(), notaryRead({ seq: 9, head: "e".repeat(64) }));
    for (const e of r.entries.filter((x) => x.source === "log")) {
      expect(e.status).toBe("not checked");
      expect(e.checks.find((c) => c.name === "anchor")!.detail).toBe("the slice ends at 5, before the notary's checkpoint at 9: the file does not carry the links to it");
    }
  });

  it("a forged slice (record edited, re-sealed and re-chained by another key, checkpoint rewritten to match) never passes", () => {
    const attacker = receiptKey(KeyPair.fromRandom("ed25519").toString());
    const edited = intent(A6, 2);
    (edited.data as { intent: { recipient: string } }).intent.recipient = "evil.testnet";
    const forgedLog = chain([other(1), config, edited, other(3), intent(A6, 4), other(5)], attacker);
    const f = recording();
    f.log = logSegment(forgedLog.slice(1), mine, [{ log: "accord-ops", seq: 5, head: forgedLog[5]!.entry_hash, contract: "notary.accord-v2.testnet", tx: "Tx" }], forgedLog[0]!.entry_hash);

    // offline: the file's own checkpoint anchors nothing, and the forger's key is not a trusted one
    const offline = verifyRecording(f);
    const logEntries = offline.entries.filter((e) => e.source === "log");
    expect(logEntries.every((e) => e.status === "fail")).toBe(true);
    expect(logEntries.every((e) => e.checks.find((c) => c.name === "signature")!.status === "fail")).toBe(true);
    expect(logEntries.every((e) => e.checks.find((c) => c.name === "anchor")!.status === "not checked")).toBe(true);
    expect(offline.ok).toBe(false);

    // even trusting the forger's key, nothing passes without the notary, and the notary's real head fails the walk
    const trusting = verifyWith(f, { trustedKeys: [attacker.publicKey] });
    expect(trusting.entries.filter((e) => e.source === "log").every((e) => e.status === "not checked")).toBe(true);
    const read = verifyWith(f, { trustedKeys: [attacker.publicKey], ...notaryRead({ seq: 5, head: log[5]!.entry_hash }) });
    expect(read.entries.filter((e) => e.source === "log").every((e) => e.checks.find((c) => c.name === "anchor")!.status === "fail")).toBe(true);
    expect(read.ok).toBe(false);
  });

  it("a signature passes only from a pinned key, never from the key the entry names", () => {
    const r = verifyWith(recording()); // the hosted services publish no key yet (LOG_SIGNERS)
    for (const e of r.entries.filter((x) => x.source === "log")) {
      expect(e.status).toBe("fail");
      expect(e.checks.find((c) => c.name === "signature")!.detail).toMatch(/not a key this check trusts/);
    }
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

  it("a re-sealed edit (new binding hash, new entry hash) fails chain, and a notary checkpoint shows the rewrite", () => {
    const f = recording();
    const e = f.log!.entries[1]!;
    (e.record as ActionRecord).at = "2026-11-09T00:00:00.000Z";
    const forged = chainEntry("accord-ops", { seq: 1, entry_hash: e.prev }, sealRecord(e.record, key));
    f.log!.entries[1] = forged;
    f.log!.links[forged.seq - f.log!.from] = { binding_hash: forged.binding_hash, sig_hash: f.log!.links[1]!.sig_hash };
    const r = verifyRecording(f, notaryRead({ seq: 5, head: log[5]!.entry_hash }));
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

  it("log completeness: every link of the slice has its record in the file (entries or rest), else not checked; a hidden record fails", () => {
    const withRest = (): Recording => { const f = recording(); f.log = logSegment(clone(log.slice(1)), mine, [], log[0]!.entry_hash, { rest: true }); return f; };
    const links = verifyRecording(recording());
    expect(links.log!.complete).toEqual({ status: "not checked", detail: "2 of the slice's 5 entries (1..5) are carried as links only, so a record about the agreement among them would not be caught" });
    expect(links.unchecked).toContain(`log completeness: not checked: ${links.log!.complete.detail}`);
    const whole = verifyRecording(withRest(), notaryRead({ seq: 5, head: log[5]!.entry_hash }));
    expect(whole.problems).toEqual([]);
    expect(whole.log!.complete).toEqual({ status: "pass", detail: "every entry 1..5 of accord-ops has its record in the file: 2 about the agreement, 1 configuration, 2 about neither" });
    expect(whole.status).toBe("pass");
    expect(whole.entries).toHaveLength(4); // the rest is checked, never shown as the agreement's entries
    expect(whole.unchecked).toContain("log completeness covers entries 1..5 only: a log record about the agreement sealed before entry 1 or after 5 is outside the slice and is not caught");
    expect(formatRecording(whole)).toContain("  log-complete pass · every entry 1..5 of accord-ops has its record in the file: 2 about the agreement, 1 configuration, 2 about neither");
    // a record about the agreement moved out of the entries into the rest: the recording fails
    const hidden = withRest();
    const moved = hidden.log!.entries.splice(2, 1)[0]!;
    hidden.log!.rest!.push(moved);
    const h = verifyRecording(hidden, notaryRead({ seq: 5, head: log[5]!.entry_hash }));
    expect(h.ok).toBe(false);
    expect(h.problems).toEqual([`entry 4 is about ${A6} but the file carries it apart from the recording's entries`]);
    // an edited rest record is not the one the chain holds: it fails, and leaves its link uncovered
    const edited = withRest();
    (edited.log!.rest![0]!.record as ActionRecord).data.agreement = "a8.accord-v2.testnet";
    const e = verifyRecording(edited);
    expect(e.ok).toBe(false);
    expect(e.problems).toEqual(["entry 3 of the slice's rest is not the record the chain holds at its position"]);
    expect(e.log!.complete.status).toBe("not checked");
    // a record left out of both: its link is uncovered
    const dropped = withRest();
    dropped.log!.entries = dropped.log!.entries.filter((x) => x.seq !== 2);
    expect(verifyRecording(dropped).log!.complete).toMatchObject({ status: "not checked", detail: expect.stringMatching(/^1 of the slice's 5 entries/) });
  });

  it("a154's real slice, as the hosted app served it on 14 Dec 2026: 11 records, every link carried, anchored at 11", () => {
    const served = JSON.parse(readFileSync(new URL("./fixtures/a154-blackbox-log.json", import.meta.url), "utf8")) as { segment: LogSegment };
    const seg = served.segment;
    // the two checkpoints the notary holds for accord-ops (read from notary.accord-v2.testnet on 14 Dec 2026, the same
    // two the app lists), taken here as the verifier's own notary read
    const read: BlackboxOptions = { notary: { ...NOTARIES.testnet!, checkpoints: seg.checkpoints } };
    const f: Recording = { schema: BLACKBOX_SCHEMA, subject: { agreement: "a154.accord-v2.testnet", network: "testnet" }, recorded_at: "2026-12-14T00:00:00.000Z", receipts: [], log: seg, gaps: [] };
    const r = verifyWith(f, read);
    expect(r.problems).toEqual([]);
    expect(r.counts).toEqual({ pass: 11, fail: 0, not_checked: 0 });
    expect(r.unsigned).toBe(11); // the hosted services sign nothing yet
    expect(r.log).toMatchObject({ from: 1, head_seq: 11, anchored: { seq: 11, tx: "BKgs1zr9oT2WiwhsFvMFwqudxufCJTLSa5ZFCZaKcM2h" } });
    expect(r.log!.complete).toEqual({ status: "pass", detail: "every entry 1..11 of accord-ops has its record in the file: 8 about the agreement, 3 configuration, 0 about neither" });
    expect(r.entries.filter((e) => e.what === "agent.outcome").map((e) => (e.record as ActionRecord).data.outcome)).toEqual(["sent", "sent", "refused", "sent"]);
  });

  it("never throws on a malformed file", () => {
    for (const x of [null, 1, "x", [], {}, { schema: BLACKBOX_SCHEMA }, { ...recording(), receipts: [null] }, { ...recording(), log: { log: "x" } }, { ...recording(), log: { ...recording().log, entries: [null] } }]) {
      const r = verifyRecording(x);
      expect(r.ok).toBe(false);
    }
  });

  it("names an on-chain event with no receipt in the file as missing and fails the recording; offline it never reads pass", () => {
    const left = { ...recording({ checkpoints: [{ seq: 5, head: log[5]!.entry_hash }] }), receipts: [] };
    const cut = verifyRecording(left, { ...notaryRead({ seq: 5, head: log[5]!.entry_hash }) });
    expect(cut.counts.fail).toBe(0);
    expect(cut.ok).toBe(false);
    expect(cut.status).toBe("fail");
    expect(cut.completeness).toMatchObject({ status: "fail", missing: A6_EVENTS });
    expect(recordingSummary(cut)).toMatch(/· 1 missing$/);
    expect(formatRecording(cut).some((l) => l.startsWith("  complete  fail · 1 of the agreement's on-chain events has no receipt in the file: terms_proposed (tx "))).toBe(true);
    const whole = verifyRecording(recording(), notaryRead({ seq: 5, head: log[5]!.entry_hash }));
    expect(whole.completeness.status).toBe("pass");
    expect(whole.status).toBe("pass");
    const offline = verifyWith(recording(), { trustedKeys: [key.publicKey], ...notaryRead({ seq: 5, head: log[5]!.entry_hash }), eventsUnread: "no network" });
    expect(offline.counts.not_checked).toBe(0);
    expect(offline.status).toBe("not checked");
    expect(offline.completeness.detail).toMatch(/^needs a chain read: no network/);
    expect(offline.unchecked.some((u) => u.startsWith("log completeness: not checked"))).toBe(true);
  });

  it("an event list of 200 transactions, the most the app's FastNEAR listing returns, may be cut short: completeness is not checked, never pass", () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({ key: `T${i}:R${i}:0`, tx: `T${i}`, event: "act_refused" }));
    entries.push({ key: `${a6.record.chain.tx_hash}:${a6.record.chain.receipt_id}:${a6.record.chain.log_index}`, tx: a6.record.chain.tx_hash, event: a6.record.event });
    const capped = activityEvents(200, { complete: true, capped: false, entries: entries.slice(1) });
    expect(capped).toEqual({ eventsUnread: "the app lists at most 200 transactions and this agreement has 200, so the list may be cut short" });
    const r = verifyWith(recording(), { trustedKeys: [key.publicKey], ...notaryRead({ seq: 5, head: log[5]!.entry_hash }), ...capped });
    expect(r.completeness.status).toBe("not checked");
    expect(r.status).toBe("not checked");
    // the app says its listing reached the limit, though only one transaction has an Accord event
    expect(activityEvents(200, { complete: true, capped: true, entries: entries.slice(-1) })).toEqual({ eventsUnread: "the app lists at most 200 transactions and reached that limit for this agreement, so the list may be cut short" });
    // an app from before the cap was reported (no `capped`): its list is never taken as the whole history
    const silent = activityEvents(200, { complete: true, entries: entries.slice(-1) });
    expect(silent).toEqual({ eventsUnread: "the app does not say whether its listing reached the 200-transaction limit" });
    expect(verifyWith(recording(), { trustedKeys: [key.publicKey], ...notaryRead({ seq: 5, head: log[5]!.entry_hash }), ...silent }).status).toBe("not checked");
    const under = activityEvents(200, { complete: true, capped: false, entries: entries.slice(2) });
    expect("events" in under && under.events.length).toBe(199);
  });

  it("two events of the same name in one transaction are two events: the one whose receipt is left out is missing", () => {
    const { tx_hash: tx, receipt_id: rid, log_index: li } = a6.record.chain;
    const listed = activityEvents(200, { complete: true, capped: false, entries: [
      { key: `${tx}:${rid}:${li}`, tx, event: a6.record.event },
      { key: `${tx}:${rid}:${li + 1}`, tx, event: a6.record.event },
    ] });
    if (!("events" in listed)) throw new Error(listed.eventsUnread);
    const r = verifyRecording(recording(), { ...notaryRead({ seq: 5, head: log[5]!.entry_hash }), events: listed.events });
    expect(r.completeness.status).toBe("fail");
    expect(r.completeness.missing).toEqual([{ tx, event: a6.record.event, emitted: `${rid}:${li + 1}` }]);
    expect(verifyRecording(recording(), { ...notaryRead({ seq: 5, head: log[5]!.entry_hash }), events: listed.events.slice(0, 1) }).completeness.status).toBe("pass");
  });

  it("formats like the CLI and is read by receiptsIn as a receipt bundle", () => {
    const lines = formatRecording(verifyRecording(recording()));
    expect(lines[0]).toBe(`blackbox  ${A6} · testnet · 4 entries`);
    expect(lines.at(-1)).toBe("blackbox: ok · 4 entries · 1 pass · 0 fail · 3 not checked");
    expect(receiptsIn(recording())).toHaveLength(1);
  });
});
