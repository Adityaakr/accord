// `accord blackbox build` and `accord blackbox verify`: a recording of a13 built from the recorded run (real receipts,
// no network) and a sealed log slice the app would serve, checked offline; one changed byte fails the matching check.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import {
  ReceiptBuilder, chainEntry, jcs, logSegment, receiptKey, sealRecord, type AccordReceipt, type BlackboxReport, type LogEntry, type LogSegment,
} from "@accord/sdk";
import { run, type DepsFactory } from "../src/cli.js";
import type { Deps, ReceiptSource } from "../src/commands.js";

interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../sdk/test/fixtures/receipts/a13-revoke.json", import.meta.url)), "utf8")) as Fixture;
const AG = fixture.agreement;

let receipts: AccordReceipt[] = [];
let segment: LogSegment;
let sealed: LogEntry[] = [];
beforeAll(async () => {
  const b = new ReceiptBuilder({
    network: fixture.network, now: () => fixture.built_at,
    call: async <T>(method: string, params: object): Promise<T> => fixture.calls[jcs({ method, params })] as T,
  });
  for (const tx of fixture.txs) receipts.push(...(await b.forTransaction(AG, tx)));
  const key = receiptKey(KeyPair.fromRandom("ed25519").toString());
  const log: LogEntry[] = [];
  const seal = (r: Parameters<typeof sealRecord>[0]) => log.push(chainEntry("accord-ops", log.at(-1) ?? null, sealRecord(r, key)));
  seal({ schema: "accord.change.v1", kind: "params", ref: "service:agent#config", before_hash: null, after_hash: "ab".repeat(32), after: { planner: "literal" }, actor: { service: "agent" }, at: "2026-11-08T22:00:00.000Z" });
  seal({ schema: "accord.action.v1", kind: "agent.intent", ref: "agent_action:1", data: { agreement: AG, trigger: "attack", instruction: "pay evil", intent: { item: 1, amount: "1", recipient: "evil.testnet" } }, actor: { service: "app", account: AG }, at: "2026-11-08T23:00:00.000Z" });
  seal({ schema: "accord.action.v1", kind: "agent.intent", ref: "agent_action:2", data: { agreement: "a14.accord-v2.testnet" }, actor: { service: "app", account: "a14.accord-v2.testnet" }, at: "2026-11-08T23:01:00.000Z" });
  segment = logSegment(log, (e) => e.seq < 2, [])!;
  sealed = log;
});

interface Captured { code: number; stdout: string; stderr: string; files: Record<string, string>; urls: string[] }

async function cli(argv: string[], o: { files?: Record<string, string>; builder?: ReceiptSource; log?: { status: number; body: unknown }; notary?: Deps["readCheckpoints"]; reads?: string[] } = {}): Promise<Captured> {
  const files: Record<string, string> = { ...o.files };
  const out: string[] = [], err: string[] = [], urls: string[] = [];
  const factory: DepsFactory = () => ({
    readText: async (p: string) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]!; },
    writeNewFile: async (p: string, c: string) => { if (p in files) throw new Error(`${p} already exists; not overwritten`); files[p] = c; },
    receiptBuilder: () => o.builder ?? { forTransaction: async () => [], forAgreement: async () => receipts },
    fetchJson: async (url: string) => { urls.push(url); return o.log ?? { status: 200, body: { agreement: AG, segment, gap: null } }; },
    now: () => "2026-12-14T00:00:00.000Z",
    ...(o.notary ? { readCheckpoints: o.notary } : {}),
  }) as unknown as Deps;
  const code = await run(argv, {}, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, factory);
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), files, urls };
}

describe("accord blackbox", () => {
  it("builds a recording from the chain and the app's log slice, and verifies it offline", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json", "--app", "https://app.example/app/"]);
    expect(b.stderr).toBe("");
    expect(b.code).toBe(0);
    expect(b.urls).toEqual([`https://app.example/app/api/blackbox/${AG}/log`]);
    expect(b.stdout).toContain(`wrote     rec.json · ${receipts.length} on-chain receipt`);
    expect(b.stdout).toContain("2 log records (entries 0..2)");
    const v = await cli(["blackbox", "verify", "rec.json"], { files: b.files });
    expect(v.code).toBe(0);
    expect(v.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length} pass · 0 fail · 2 not checked`);
    expect(v.stdout).toMatch(/anchor {6}not checked {1}no notary checkpoint in this recording/);
    // the same file is a receipt bundle to `accord receipt verify`
    expect((await cli(["receipt", "verify", "rec.json"], { files: b.files })).code).toBe(0);
  });

  it("reads the checkpoints from the notary on chain, not from the app, and anchors the log records", async () => {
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
    const v = await cli(["blackbox", "verify", "rec.json"], { files: b.files });
    expect(v.stdout.split("\n").at(-1)).toBe(`blackbox: ok · ${receipts.length + 2} entries · ${receipts.length + 2} pass · 0 fail · 0 not checked`);
    expect(v.stdout).toContain("anchored at 2");
    // without the network the app's checkpoints are kept and the recording says so
    const offline = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"]);
    expect(offline.stdout).toContain("gap       notary checkpoints: kept as the app reported them: notary.accord-v2.testnet could not be read (reading the notary needs the network)");
  });

  it("one changed byte in an on-chain record or a log record fails the matching check and exits 1", async () => {
    const b = await cli(["blackbox", "build", "--agreement", AG, "--out", "rec.json"]);
    const text = b.files["rec.json"]!;
    const chain = text.replace(`"block_height": ${receipts[0]!.record.chain.block_height}`, `"block_height": ${receipts[0]!.record.chain.block_height + 1}`);
    expect(chain).not.toBe(text);
    const c = await cli(["blackbox", "verify", "x.json", "--json"], { files: { "x.json": chain } });
    expect(c.code).toBe(1);
    const cr = JSON.parse(c.stdout) as BlackboxReport;
    expect(cr.entries.find((e) => e.status === "fail")!.checks.find((k) => k.name === "binding")!.status).toBe("fail");

    const offchain = text.replace('"recipient": "evil.testnet"', '"recipient": "evil.testneu"');
    expect(offchain).not.toBe(text);
    const l = await cli(["blackbox", "verify", "y.json"], { files: { "y.json": offchain } });
    expect(l.code).toBe(1);
    expect(l.stdout).toMatch(/binding {5}fail {8}the record does not hash to its binding hash/);
  });

  it("says plainly when the log could not be read, and --no-log leaves it out", async () => {
    const down = await cli(["blackbox", "build", "--agreement", AG, "--out", "r.json"], { log: { status: 503, body: { error: "the receipt log could not be read right now" } } });
    expect(down.code).toBe(0);
    expect(down.stdout).toContain("gap       receipt log: https://accordweb-production.up.railway.app/app/api/blackbox/");
    const none = await cli(["blackbox", "build", "--agreement", AG, "--out", "r.json", "--no-log"]);
    expect(none.urls).toEqual([]);
    expect(JSON.parse(none.files["r.json"]!)).toMatchObject({ log: null, gaps: [{ what: "receipt log", reason: "left out with --no-log" }] });
  });

  it("fails when there is nothing to record, and on a file that is not a recording", async () => {
    const empty = await cli(["blackbox", "build", "--agreement", AG], { builder: { forTransaction: async () => [], forAgreement: async () => [] }, log: { status: 200, body: { segment: null, gap: "nothing" } } });
    expect(empty.code).toBe(1);
    const x = await cli(["blackbox", "verify", "x.json"], { files: { "x.json": "{}" } });
    expect(x.code).toBe(1);
    expect(x.stdout).toContain("problem   not a recording");
  });
});
