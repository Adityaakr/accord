// `accord blackbox build` and `accord blackbox verify`: a recording of a13 built from the recorded run (real receipts,
// no network) and a sealed log slice the app would serve, checked offline; one changed byte fails the matching check.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  NOTARIES, ReceiptBuilder, chainEntry, jcs, logSegment, receiptKey, sealRecord, type AccordReceipt, type BlackboxReport, type LogEntry, type LogSegment,
} from "@accord/sdk";
import { run, type DepsFactory } from "../src/cli.js";
import type { Deps, ReceiptSource } from "../src/commands.js";

interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../sdk/test/fixtures/receipts/a13-revoke.json", import.meta.url)), "utf8")) as Fixture;
const AG = fixture.agreement;

let receipts: AccordReceipt[] = [];
let segment: LogSegment;
let sealed: LogEntry[] = [];
const key = receiptKey(KeyPair.fromRandom("ed25519").toString());
const TRUST = ["--trust-key", key.publicKey];
beforeAll(async () => {
  const b = new ReceiptBuilder({
    network: fixture.network, now: () => fixture.built_at,
    call: async <T>(method: string, params: object): Promise<T> => fixture.calls[jcs({ method, params })] as T,
  });
  for (const tx of fixture.txs) receipts.push(...(await b.forTransaction(AG, tx)));
  const log: LogEntry[] = [];
  const seal = (r: Parameters<typeof sealRecord>[0]) => log.push(chainEntry("accord-ops", log.at(-1) ?? null, sealRecord(r, key)));
  seal({ schema: "accord.change.v1", kind: "params", ref: "service:agent#config", before_hash: null, after_hash: "ab".repeat(32), after: { planner: "literal" }, actor: { service: "agent" }, at: "2026-11-08T22:00:00.000Z" });
  seal({ schema: "accord.action.v1", kind: "agent.intent", ref: "agent_action:1", data: { agreement: AG, trigger: "attack", instruction: "pay evil", intent: { item: 1, amount: "1", recipient: "evil.testnet" } }, actor: { service: "app", account: AG }, at: "2026-11-08T23:00:00.000Z" });
  seal({ schema: "accord.action.v1", kind: "agent.intent", ref: "agent_action:2", data: { agreement: "a14.accord-v2.testnet" }, actor: { service: "app", account: "a14.accord-v2.testnet" }, at: "2026-11-08T23:01:00.000Z" });
  segment = { ...logSegment(log, (e) => e.seq < 2, [])!, notary: NOTARIES.testnet };
  sealed = log;
});

interface Captured { code: number; stdout: string; stderr: string; files: Record<string, string>; urls: string[] }

async function cli(argv: string[], o: { files?: Record<string, string>; builder?: ReceiptSource; log?: { status: number; body: unknown }; activity?: { status: number; body: unknown }; notary?: Deps["readCheckpoints"]; reads?: string[] } = {}): Promise<Captured> {
  const files: Record<string, string> = { ...o.files };
  const out: string[] = [], err: string[] = [], urls: string[] = [];
  const factory: DepsFactory = () => ({
    readText: async (p: string) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]!; },
    writeNewFile: async (p: string, c: string) => { if (p in files) throw new Error(`${p} already exists; not overwritten`); files[p] = c; },
    receiptBuilder: () => o.builder ?? { forTransaction: async () => [], forAgreement: async () => receipts },
    fetchJson: async (url: string) => {
      urls.push(url);
      if (url.endsWith("/activity")) return o.activity ?? { status: 503, body: { error: "no network in tests" } };
      return o.log ?? { status: 200, body: { agreement: AG, segment, gap: null } };
    },
    now: () => "2026-12-14T00:00:00.000Z",
    ...(o.notary ? { readCheckpoints: o.notary } : {}),
  }) as unknown as Deps;
  const code = await run(argv, {}, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, factory);
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), files, urls };
}

describe("accord blackbox", () => {
  it("builds a recording from the chain and the app's log slice, and verifies it offline with the anchor not checked", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json", "--app", "https://app.example/app/"]);
    expect(b.stderr).toBe("");
    expect(b.code).toBe(0);
    expect(b.urls).toEqual([`https://app.example/app/api/blackbox/${AG}/log`]);
    expect(b.stdout).toContain(`wrote     rec.json · ${receipts.length} on-chain receipt`);
    expect(b.stdout).toContain("2 log records (entries 0..2, 1 link only)");
    expect(b.stdout).toContain("gap       notary checkpoints: not read: notary.accord-v2.testnet could not be read from NEAR testnet (reading the notary needs the network)");
    const v = await cli(["blackbox", "verify", "rec.json", ...TRUST], { files: b.files });
    expect(v.code).toBe(0);
    expect(v.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length} pass · 0 fail · 2 not checked`);
    expect(v.stdout).toMatch(/anchor {6}not checked {1}needs a notary read/);
    expect(v.stdout).toContain("note      the log's anchor is not checked: notary.accord-v2.testnet could not be read from NEAR testnet (reading the notary needs the network)");
    // the same file is a receipt bundle to `accord receipt verify`
    expect((await cli(["receipt", "verify", "rec.json"], { files: b.files })).code).toBe(0);
  });

  it("reads the checkpoints from the notary on chain, never from the app or the file, and anchors the log records", async () => {
    const reads: string[] = [];
    const forged = { ...segment, checkpoints: [{ log: "accord-ops", seq: 2, head: "f".repeat(64) }] };
    const notary: Deps["readCheckpoints"] = async (contract, account, log) => {
      reads.push(`${contract} ${account} ${log}`);
      return [{ log, seq: 2, head: sealed[2]!.entry_hash, contract, block: 281989478 }];
    };
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"], { log: { status: 200, body: { agreement: AG, segment: forged, gap: null } }, notary });
    expect(b.code).toBe(0);
    expect(reads).toEqual(["notary.accord-v2.testnet accord-keeper.testnet accord-ops"]);
    expect(b.stdout).not.toContain("gap");
    expect(b.stdout).toContain(`check     ${receipts.length} pass · 2 fail`); // the build pins no signing key
    const v = await cli(["blackbox", "verify", "rec.json", ...TRUST], { files: b.files, notary });
    expect(v.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length + 2} pass · 0 fail · 0 not checked`);
    expect(v.stdout).toContain("anchored at 2");
    // the same file verified without the notary: its own checkpoints anchor nothing
    const offline = await cli(["blackbox", "verify", "rec.json", ...TRUST], { files: b.files });
    expect(offline.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length} pass · 0 fail · 2 not checked`);
    // a file whose checkpoint was rewritten to a head the notary never held: the notary read still decides
    const rewritten = b.files["rec.json"]!.replace(sealed[2]!.entry_hash, "f".repeat(64));
    expect(rewritten).not.toBe(b.files["rec.json"]);
    const r = await cli(["blackbox", "verify", "w.json", ...TRUST], { files: { "w.json": rewritten }, notary });
    expect(r.stdout).toContain("anchored at 2");
  });

  it("a self-hosted app's log naming no notary reads not checked, never failed against the hosted keeper's heads", async () => {
    const own = { ...segment, notary: undefined };
    const hosted: Deps["readCheckpoints"] = async (contract, _account, log) => [{ log, seq: 1, head: "c".repeat(64), contract }];
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json", "--app", "http://localhost:3000/app", ...TRUST], { log: { status: 200, body: { agreement: AG, segment: own, gap: null } }, notary: hosted });
    expect(b.stdout).toContain("gap       notary checkpoints: not read: the slice names no notary (an app names one when it sets ACCORD_NOTARY and KEEPER_ACCOUNT), so no checkpoint of notary.accord-v2.testnet is read for it");
    const v = await cli(["blackbox", "verify", "rec.json", ...TRUST], { files: b.files, notary: hosted });
    expect(v.code).toBe(0);
    expect(v.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length} pass · 0 fail · 2 not checked`);
    expect(v.stdout).toMatch(/anchor {6}not checked {1}needs a notary read: the slice names no notary \(an app names one when it sets ACCORD_NOTARY and KEEPER_ACCOUNT\)/);
  });

  it("a self-hosted notary pair anchors only when the verifier pins it with --trust-notary", async () => {
    const own = { ...segment, notary: { contract: "notary.self.testnet", account: "keeper.self.testnet" } };
    const reads: string[] = [];
    const notary: Deps["readCheckpoints"] = async (contract, account, log) => { reads.push(`${contract} ${account}`); return [{ log, seq: 2, head: sealed[2]!.entry_hash, contract }]; };
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json", ...TRUST], { log: { status: 200, body: { agreement: AG, segment: own, gap: null } }, notary });
    expect(b.stdout).toContain("gap       notary checkpoints: not read: checkpointed by keeper.self.testnet on notary.self.testnet, not a pinned Accord notary");
    const without = await cli(["blackbox", "verify", "rec.json", ...TRUST], { files: b.files, notary });
    expect(without.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length} pass · 0 fail · 2 not checked`);
    expect(reads).toEqual([]);
    const pinned = await cli(["blackbox", "verify", "rec.json", ...TRUST, "--trust-notary", "notary.self.testnet:keeper.self.testnet"], { files: b.files, notary });
    expect(pinned.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length + 2} pass · 0 fail · 0 not checked`);
    expect(reads).toEqual(["notary.self.testnet keeper.self.testnet"]);
  });

  it("reads the agreement's events and names a receipt left out of the file as missing; offline completeness is not checked", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"]);
    const events = receipts.map((r) => ({ tx: r.record.chain.tx_hash, event: r.record.event }));
    const activity = { status: 200, body: { complete: true, capped: false, entries: events.map((e, i) => ({ ...e, at: i })) } };
    const whole = await cli(["blackbox", "verify", "rec.json", ...TRUST, "--app", "https://app.example/app"], { files: b.files, activity });
    expect(whole.code).toBe(0);
    expect(whole.urls).toEqual([`https://app.example/app/api/agreements/${AG}/activity`]);
    expect(whole.stdout).toContain(`complete  pass · every one of the agreement's ${new Set(events.map((e) => `${e.tx} ${e.event}`)).size} on-chain events has its receipt in the file`);
    const rec = JSON.parse(b.files["rec.json"]!) as { receipts: AccordReceipt[] };
    const dropped = rec.receipts.at(-1)!;
    const cut = JSON.stringify({ ...rec, receipts: rec.receipts.slice(0, -1) });
    const v = await cli(["blackbox", "verify", "cut.json", ...TRUST], { files: { "cut.json": cut }, activity });
    expect(v.code).toBe(1);
    expect(v.stdout.split("\n").at(-1)).toMatch(/^blackbox: not ok · .* · 0 fail · .* · 1 missing$/);
    expect(v.stdout).toContain(`complete  fail · 1 of the agreement's on-chain events has no receipt in the file: ${dropped.record.event} (tx ${dropped.record.chain.tx_hash.slice(0, 8)}…)`);
    const many = { status: 200, body: { complete: true, capped: false, entries: Array.from({ length: 200 }, (_, i) => ({ tx: `T${i}`, event: "act_refused", at: i })) } };
    const capped = await cli(["blackbox", "verify", "cut.json", ...TRUST], { files: { "cut.json": cut }, activity: many });
    expect(capped.code).toBe(0);
    expect(capped.stdout).toContain("complete  not checked · needs a chain read: https://accordweb-production.up.railway.app/app/api/agreements/");
    expect(capped.stdout).toContain("the app lists at most 200 transactions and this agreement has 200, so the list may be cut short");
    const offline = await cli(["blackbox", "verify", "cut.json", ...TRUST], { files: { "cut.json": cut } });
    expect(offline.code).toBe(0);
    expect(offline.stdout).toContain("complete  not checked · needs a chain read:");
  });

  it("a log entry signed by a key it was not told to trust fails signature", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"]);
    const v = await cli(["blackbox", "verify", "rec.json"], { files: b.files });
    expect(v.code).toBe(1);
    expect(v.stdout).toMatch(/signature {3}fail {8}signed by ed25519:.*not a key this check trusts/);
  });

  it("one changed byte in an on-chain record or a log record fails the matching check and exits 1", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"]);
    const text = b.files["rec.json"]!;
    const chain = text.replace(`"block_height": ${receipts[0]!.record.chain.block_height}`, `"block_height": ${receipts[0]!.record.chain.block_height + 1}`);
    expect(chain).not.toBe(text);
    const c = await cli(["blackbox", "verify", "x.json", "--json", ...TRUST], { files: { "x.json": chain } });
    expect(c.code).toBe(1);
    const cr = JSON.parse(c.stdout) as BlackboxReport;
    expect(cr.entries.find((e) => e.status === "fail")!.checks.find((k) => k.name === "binding")!.status).toBe("fail");

    const offchain = text.replace('"recipient": "evil.testnet"', '"recipient": "evil.testneu"');
    expect(offchain).not.toBe(text);
    const l = await cli(["blackbox", "verify", "y.json", ...TRUST], { files: { "y.json": offchain } });
    expect(l.code).toBe(1);
    expect(l.stdout).toMatch(/binding {5}fail {8}the record does not hash to its binding hash/);
  });

  it("says plainly when the log could not be read", async () => {
    const down = await cli(["blackbox", "build", "--agreement", AG, "--out", "r.json"], { log: { status: 503, body: { error: "the receipt log could not be read right now" } } });
    expect(down.code).toBe(0);
    expect(down.stdout).toContain("gap       receipt log: https://accordweb-production.up.railway.app/app/api/blackbox/");
  });

  it("fails when there is nothing to record, and on a file that is not a recording", async () => {
    const empty = await cli(["blackbox", "build", "--agreement", AG], { builder: { forTransaction: async () => [], forAgreement: async () => [] }, log: { status: 200, body: { segment: null, gap: "nothing" } } });
    expect(empty.code).toBe(1);
    const x = await cli(["blackbox", "verify", "x.json"], { files: { "x.json": "{}" } });
    expect(x.code).toBe(1);
    expect(x.stdout).toContain("problem   not a recording");
  });
});
