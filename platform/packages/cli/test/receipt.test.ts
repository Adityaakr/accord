import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ReceiptBuilder, jcs, type AccordReceipt, type ReceiptVerdict } from "@accord/sdk";
import { run, type DepsFactory } from "../src/cli.js";
import type { Deps, ReceiptSource } from "../src/commands.js";

interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../sdk/test/fixtures/receipts/a13-revoke.json", import.meta.url)), "utf8")) as Fixture;

/** A builder that answers every RPC request from the recorded run, so receipts are real and built offline. */
function recorded(): ReceiptBuilder {
  return new ReceiptBuilder({
    network: fixture.network,
    now: () => fixture.built_at,
    call: async <T>(method: string, params: object): Promise<T> => {
      const key = jcs({ method, params });
      if (!(key in fixture.calls)) throw new Error(`no recorded answer for ${key}`);
      return fixture.calls[key] as T;
    },
  });
}

let receipts: AccordReceipt[] = [];
beforeAll(async () => {
  const b = recorded();
  for (const tx of fixture.txs) receipts.push(...(await b.forTransaction(fixture.agreement, tx)));
});

interface Captured { code: number; stdout: string; stderr: string; files: Record<string, string>; built: unknown[] }

/** Runs the CLI with no factory configured and fake dependencies: files in memory, a builder of our choosing. */
async function cli(argv: string[], o: { files?: Record<string, string>; builder?: ReceiptSource; env?: Record<string, string> } = {}): Promise<Captured> {
  const files: Record<string, string> = { ...o.files };
  const built: unknown[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const factory: DepsFactory = () => ({
    readText: async (path: string) => {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path]!;
    },
    writeNewFile: async (path: string, content: string) => {
      if (path in files) throw new Error(`${path} already exists; not overwritten`);
      files[path] = content;
    },
    receiptBuilder: (x: { archivalRpc?: string }) => {
      built.push(x);
      if (!o.builder) throw new Error("no builder in this test");
      return o.builder;
    },
  }) as unknown as Deps;
  const code = await run(argv, o.env ?? {}, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, factory);
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), files, built };
}

describe("accord receipt verify", () => {
  it("a receipt built from the recorded run verifies offline, with no factory", async () => {
    expect(receipts.length).toBeGreaterThan(0);
    const r = await cli(["receipt", "verify", "r.json"], { files: { "r.json": JSON.stringify(receipts[0]) } });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("receipt: ok");
    expect(r.stdout).toMatch(/^ {2}binding {5}pass/m);
    expect(r.stdout).toMatch(/^ {2}inclusion {3}pass/m);
  });

  it("a bundle verifies every receipt; --json gives the verdicts", async () => {
    const bundle = { schema: "accord.receipts.v1", receipts: [receipts[0], receipts[0]] };
    const r = await cli(["receipt", "verify", "b.json", "--json"], { files: { "b.json": JSON.stringify(bundle) } });
    expect(r.code).toBe(0);
    const v = JSON.parse(r.stdout) as { file: string; ok: boolean; verdicts: ReceiptVerdict[] };
    expect(v.ok).toBe(true);
    expect(v.verdicts).toHaveLength(2);
    expect(v.verdicts[0]!.domains.map((d) => d.name)).toEqual(["binding", "signature", "inclusion", "witnesses", "attestation", "enclave", "anchor"]);
  });

  it("a changed record field fails binding and exits 1", async () => {
    const bad = structuredClone(receipts[0]!);
    const key = Object.keys(bad.record.data)[0]!;
    bad.record.data[key] = "changed";
    const r = await cli(["receipt", "verify", "bad.json"], { files: { "bad.json": JSON.stringify(bad) } });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^ {2}binding {5}fail/m);
    expect(r.stdout).toContain("receipt: not ok");
  });

  it("a changed log byte fails and exits 1", async () => {
    const bad = structuredClone(receipts[0]!);
    const log = bad.evidence.log;
    const i = log.lastIndexOf("\"");
    bad.evidence.log = `${log.slice(0, i - 1)}${log[i - 1] === "x" ? "y" : "x"}${log.slice(i)}`;
    const r = await cli(["receipt", "verify", "bad.json"], { files: { "bad.json": JSON.stringify(bad) } });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/ fail /);
  });

  it("--trust-head pins the head; the flag repeats", async () => {
    const head = (await cli(["receipt", "verify", "r.json", "--json"], { files: { "r.json": JSON.stringify(receipts[0]) } }));
    const hash = (JSON.parse(head.stdout) as { verdicts: ReceiptVerdict[] }).verdicts[0]!.head!.hash;
    const r = await cli(["receipt", "verify", "r.json", "--trust-head", "11111111111111111111111111111111", "--trust-head", hash],
      { files: { "r.json": JSON.stringify(receipts[0]) } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("a head you trust");
  });

  it("a file that is not a receipt is one failing verdict, not a crash", async () => {
    const r = await cli(["receipt", "verify", "x.json"], { files: { "x.json": JSON.stringify({ hello: 1 }) } });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("receipt: not ok");
    const t = await cli(["receipt", "verify", "t.json"], { files: { "t.json": "not json" } });
    expect(t.code).toBe(1);
    expect(t.stderr).toBe("error: t.json is not JSON");
  });
});

describe("accord receipt build", () => {
  const fake = (list: AccordReceipt[]) => {
    const calls: string[] = [];
    const builder: ReceiptSource = {
      forTransaction: async (a, tx, o) => { calls.push(`tx ${a} ${tx} ${JSON.stringify(o ?? {})}`); return list; },
      forAgreement: async (a, o) => { calls.push(`all ${a} ${JSON.stringify(o ?? {})}`); return list; },
    };
    return { builder, calls };
  };

  it("--tx writes one receipt as JSON to stdout, with the archival RPC from the environment", async () => {
    const { builder, calls } = fake([receipts[0]!]);
    const r = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", fixture.txs[0]!],
      { builder, env: { NEAR_ARCHIVAL_RPC_URL: "https://archival.example" } });
    expect(r.code).toBe(0);
    expect(calls).toEqual([`tx ${fixture.agreement} ${fixture.txs[0]} {}`]);
    expect(r.built).toEqual([{ archivalRpc: "https://archival.example" }]);
    expect((JSON.parse(r.stdout) as AccordReceipt).binding_hash).toBe(receipts[0]!.binding_hash);
  });

  it("--receipt and --log pick one event; --archival-rpc wins over the environment", async () => {
    const { builder, calls } = fake([receipts[0]!]);
    const r = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", "T1", "--receipt", "R1", "--log", "0", "--archival-rpc", "https://a.example"],
      { builder, env: { NEAR_ARCHIVAL_RPC_URL: "https://env.example" } });
    expect(r.code).toBe(0);
    expect(calls).toEqual([`tx ${fixture.agreement} T1 {"only":{"receiptId":"R1","logIndex":0}}`]);
    expect(r.built).toEqual([{ archivalRpc: "https://a.example" }]);
  });

  it("--all --out writes a bundle, prints one line per receipt, and never overwrites", async () => {
    const { builder, calls } = fake([receipts[0]!, receipts[0]!]);
    const r = await cli(["receipt", "build", "--agreement", fixture.agreement, "--all", "--limit", "5", "--out", "a13.json"], { builder });
    expect(r.code).toBe(0);
    expect(calls).toEqual([`all ${fixture.agreement} {"limit":5}`]);
    expect(JSON.parse(r.files["a13.json"]!)).toMatchObject({ schema: "accord.receipts.v1" });
    expect(r.stdout).toContain(`accord receipt build · ${fixture.agreement}`);
    expect(r.stdout).toContain("wrote     a13.json · 2 receipts");
    expect(r.stdout.split("\n").filter((l) => l.startsWith("  receipt   ")).length).toBe(2);
    expect(r.stdout).toContain(`${receipts[0]!.record.event} · ${receipts[0]!.record.ref} · tx ${receipts[0]!.record.chain.tx_hash}`);
    const again = await cli(["receipt", "build", "--agreement", fixture.agreement, "--all", "--out", "a13.json"], { builder, files: { "a13.json": "{}" } });
    expect(again.code).toBe(1);
    expect(again.stderr).toBe("error: a13.json already exists; not overwritten");
  });

  it("the round trip: what build writes, verify accepts", async () => {
    const { builder } = fake(receipts);
    const b = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", fixture.txs[0]!, "--out", "out.json"], { builder });
    expect(b.code).toBe(0);
    const v = await cli(["receipt", "verify", "out.json"], { files: b.files });
    expect(v.code).toBe(0);
    expect(v.stdout).toContain("receipt: ok");
  });

  it("refuses ambiguous selections and a transaction with no event", async () => {
    const { builder } = fake([]);
    const both = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", "T", "--all"], { builder });
    expect(both.stderr).toBe("error: pass exactly one of --tx <hash> or --all");
    const half = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", "T", "--receipt", "R"], { builder });
    expect(half.stderr).toBe("error: --receipt <id> and --log <n> go together");
    const none = await cli(["receipt", "build", "--agreement", fixture.agreement, "--tx", "T"], { builder });
    expect(none.code).toBe(1);
    expect(none.stderr).toBe(`receipt build: ${fixture.agreement} emitted no Accord event in transaction T`);
  });
});
