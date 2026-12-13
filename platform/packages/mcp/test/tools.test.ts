import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ReceiptBuilder, jcs, type AccordReceipt, type ActResult, type AgreementRecord, type PreflightResult, type Rating, type ReceiptVerdict } from "@accord/sdk";
import { buildServer } from "../src/server.js";
import { LIST_DEFAULT, TOOLS, envFlags, toolsFor, type McpDeps } from "../src/tools.js";

const AGREEMENT = "a7.accord-v1.testnet";
const READ = [
  "accord_tender_jobs", "accord_tender_job", "accord_list_agreements", "accord_get_agreement", "accord_due_items", "accord_preflight", "accord_refusals",
  "accord_receipts", "accord_verify", "accord_get_receipt", "accord_verify_receipt",
];
const PAY = ["accord_pay", "accord_request_exception"];
const BID = ["accord_tender_bid", "accord_tender_reveal", "accord_tender_award"];
const PRINCIPAL = ["accord_seal_mandate", "accord_approve_terms", "accord_submit_delivery", "accord_propose_recipient"];

function preflightResult(rating: Rating, approvedByBuyer = false): PreflightResult {
  return {
    rating, reasons: rating === "allow" ? [] : [`${rating} reason`], approvedByBuyer,
    signals: {} as PreflightResult["signals"], sources: {} as PreflightResult["sources"],
  };
}

function fakeDeps(rating: Rating, approved = false) {
  const paid: unknown[] = [];
  const deps: McpDeps = {
    listAgreements: async () => [],
    agreement: () => { throw new Error("not used"); },
    preflight: async () => preflightResult(rating, approved),
    verify: async () => ({ agreement: AGREEMENT, checks: [], ok: 0, partial: 0, failed: 0, notChecked: 0 }),
    agent: {
      agreement: AGREEMENT,
      publicKey: "ed25519:AgentPub",
      pay: async (p): Promise<ActResult> => { paid.push(p); return { status: "sent", txHash: "TX" }; },
      requestException: async () => ({ status: "exception_requested", seq: 1 }),
    },
  };
  return { deps, paid };
}

const payArgs = { agreement: AGREEMENT, item: 1, amount: "12000000", recipient: "halcyon-mm.testnet" };
const pay = TOOLS.find((t) => t.name === "accord_pay")!;

describe("tool list per environment", () => {
  it("read tools only, with no keys", () => {
    expect(toolsFor(envFlags({})).map((t) => t.name)).toEqual(READ);
  });
  it("payment tools need both ACCORD_AGENT_KEY and AGENT_AGREEMENT", () => {
    expect(toolsFor(envFlags({ ACCORD_AGENT_KEY: "k" })).map((t) => t.name)).toEqual(READ);
    const names = toolsFor(envFlags({ ACCORD_AGENT_KEY: "k", AGENT_AGREEMENT: AGREEMENT })).map((t) => t.name);
    expect(names.sort()).toEqual([...READ, ...PAY].sort());
  });
  it("principal tools are registered only when both principal variables are set", () => {
    expect(toolsFor(envFlags({ ACCORD_PRINCIPAL_KEY: "k" })).map((t) => t.name)).toEqual(READ);
    expect(toolsFor(envFlags({ ACCORD_PRINCIPAL_ACCOUNT: "b.testnet" })).map((t) => t.name)).toEqual(READ);
    const names = toolsFor(envFlags({ ACCORD_PRINCIPAL_KEY: "k", ACCORD_PRINCIPAL_ACCOUNT: "b.testnet" })).map((t) => t.name);
    expect(names.sort()).toEqual([...READ, ...PRINCIPAL].sort());
  });
  it("the MCP client sees exactly the registered tools", async () => {
    const { deps } = fakeDeps("allow");
    const server = buildServer(deps, { agent: true, principal: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed.sort()).toEqual([...READ, ...PAY].sort());
    await client.close();
  });
});

describe("no tool accepts a key", () => {
  it("no input field name contains key or secret, at any depth", () => {
    const names: string[] = [];
    const walk = (shape: z.ZodRawShape, prefix: string) => {
      for (const [k, v] of Object.entries(shape)) {
        names.push(`${prefix}${k}`);
        let inner: unknown = v;
        while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) inner = inner.unwrap();
        if (inner instanceof z.ZodObject) walk(inner.shape as z.ZodRawShape, `${prefix}${k}.`);
      }
    };
    for (const t of TOOLS) walk(t.input, `${t.name}:`);
    expect(names.length).toBeGreaterThan(20);
    const offending = names.filter((n) => /key|secret|private|seed|mnemonic/i.test(n.split(":")[1]!));
    expect(offending).toEqual([]);
  });
});

describe("accord_pay runs preflight first", () => {
  it("block refuses to sign and returns preflight_blocked with reasons", async () => {
    const { deps, paid } = fakeDeps("block");
    const r = await pay.run(payArgs, deps) as ActResult;
    expect(r.status).toBe("preflight_blocked");
    expect(r.reasons).toEqual(["block reason"]);
    expect(paid).toEqual([]);
  });
  it("warn returns needs_human unless the buyer approved the recipient", async () => {
    const warn = fakeDeps("warn");
    expect((await pay.run(payArgs, warn.deps) as ActResult).status).toBe("needs_human");
    expect(warn.paid).toEqual([]);
    const approved = fakeDeps("warn", true);
    expect((await pay.run(payArgs, approved.deps) as ActResult).status).toBe("sent");
    expect(approved.paid).toHaveLength(1);
  });
  it("allow calls the SDK pay", async () => {
    const { deps, paid } = fakeDeps("allow");
    expect((await pay.run(payArgs, deps) as ActResult).status).toBe("sent");
    expect(paid).toEqual([{ item: 1, amount: "12000000", recipient: "halcyon-mm.testnet", memo: undefined }]);
  });
  it("refuses an agreement the agent key does not belong to", async () => {
    const { deps } = fakeDeps("allow");
    await expect(pay.run({ ...payArgs, agreement: "a8.accord-v1.testnet" }, deps)).rejects.toThrow("signs only for");
  });
  it("over MCP: JSON text results, schema-checked input, errors flagged", async () => {
    const { deps, paid } = fakeDeps("block");
    const server = buildServer(deps, { agent: true, principal: false }, ["SECRETVALUE"]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "accord_pay", arguments: payArgs });
    const content = r.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]!.text)).toMatchObject({ status: "preflight_blocked", reasons: ["block reason"] });
    const bad = await client.callTool({ name: "accord_pay", arguments: { ...payArgs, amount: "12.5" } });
    expect(bad.isError).toBe(true);
    expect(paid).toEqual([]);
    await client.close();
  });
});

describe("accord_get_agreement on a bad id", () => {
  const get = TOOLS.find((t) => t.name === "accord_get_agreement")!;
  const raw = (message: string) => ({
    get: async () => { throw new Error(message); }, terms: async () => null, items: async () => [],
  });
  it("refuses a malformed id before any read, with one clean line", async () => {
    let reads = 0;
    const { deps } = fakeDeps("allow");
    deps.agreement = () => { reads++; return raw("unused") as never; };
    const server = buildServer(deps, { agent: false, principal: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    for (const bad of ["bogus..x", "Bogus.testnet", ".x.testnet", "a-.testnet", "x"]) {
      const r = await client.callTool({ name: "accord_get_agreement", arguments: { agreement: bad } });
      expect(r.isError).toBe(true);
      const text = (r.content as { text: string }[])[0]!.text;
      expect(text).toContain("not a NEAR account id");
      expect(text).not.toMatch(/near-sdk|panicked|Smart contract/i);
    }
    expect(reads).toBe(0);
    await client.close();
  });
  it("a well-formed account that is not an agreement is one line, not the RPC's text", async () => {
    const { deps } = fakeDeps("allow");
    deps.agreement = () => raw("Server error: account nobody.testnet does not exist while viewing") as never;
    await expect(get.run({ agreement: "nobody.testnet" }, deps)).rejects.toThrow(/^nobody\.testnet is not an Accord agreement$/);
    deps.agreement = () => raw("RPC busy") as never;
    await expect(get.run({ agreement: "a7.accord-v1.testnet" }, deps)).rejects.toThrow("RPC busy");
  });
  it("the account schema accepts real ids", () => {
    const shape = z.object(get.input);
    for (const ok of ["a7.accord-v1.testnet", "halcyon_mm.testnet", "ab", "a".repeat(64)]) {
      expect(shape.safeParse({ agreement: ok }).success).toBe(true);
    }
  });
});

describe("accord_list_agreements is paginated", () => {
  const list = TOOLS.find((t) => t.name === "accord_list_agreements")!;
  const records = Array.from({ length: 60 }, (_, i) => ({ id: `a${i + 1}.accord-v2.testnet` })) as unknown as AgreementRecord[];
  type Page = { agreements: AgreementRecord[]; total: number; offset: number; limit: number; next_offset: number | null };
  it(`returns the first ${LIST_DEFAULT} with no arguments, and the total`, async () => {
    const { deps } = fakeDeps("allow");
    deps.listAgreements = async () => records;
    const r = await list.run({}, deps) as Page;
    expect(r.agreements).toHaveLength(LIST_DEFAULT);
    expect(r).toMatchObject({ total: 60, offset: 0, limit: LIST_DEFAULT, next_offset: LIST_DEFAULT });
  });
  it("limit and offset page through, with next_offset null on the last page", async () => {
    const { deps } = fakeDeps("allow");
    deps.listAgreements = async () => records;
    const r = await list.run({ limit: 50, offset: 50 }, deps) as Page;
    expect(r.agreements.map((x) => (x as unknown as { id: string }).id)).toEqual(records.slice(50).map((x) => (x as unknown as { id: string }).id));
    expect(r.next_offset).toBeNull();
    expect(z.object(list.input).safeParse({ limit: 101 }).success).toBe(false);
    expect(z.object(list.input).safeParse({ offset: -1 }).success).toBe(false);
  });
});

describe("tender tools", () => {
  it("bid, reveal and award appear only with ACCORD_BIDDER_SEED", () => {
    expect(toolsFor(envFlags({})).map((t) => t.name)).not.toContain("accord_tender_bid");
    expect(toolsFor(envFlags({ ACCORD_BIDDER_SEED: "01".repeat(32) })).map((t) => t.name).sort()).toEqual([...READ, ...BID].sort());
  });
});

describe("receipt tools", () => {
  interface Fixture { network: "testnet"; agreement: string; txs: string[]; built_at: string; calls: Record<string, unknown> }
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../sdk/test/fixtures/receipts/a13-revoke.json", import.meta.url)), "utf8")) as Fixture;
  // every RPC answer comes from the recorded run, so the receipts are real and built offline
  const builder = () => new ReceiptBuilder({
    network: fixture.network,
    now: () => fixture.built_at,
    call: async <T>(method: string, params: object): Promise<T> => {
      const key = jcs({ method, params });
      if (!(key in fixture.calls)) throw new Error(`no recorded answer for ${key}`);
      return fixture.calls[key] as T;
    },
  });
  const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
  type Built = { receipts: AccordReceipt[]; verdicts: ReceiptVerdict[] };
  const asked: unknown[] = [];
  const withReceipts = (): McpDeps => ({
    ...fakeDeps("allow").deps,
    receipts: { forTransaction: (a, tx, o) => { asked.push(o ?? {}); return builder().forTransaction(a, tx, o); } },
  });
  let built: Built;
  beforeAll(async () => {
    built = await tool("accord_get_receipt").run({ agreement: fixture.agreement, tx: fixture.txs[0] }, withReceipts()) as Built;
  });

  it("both are keyless read tools", () => {
    expect(tool("accord_get_receipt").needs).toBe("nothing");
    expect(tool("accord_verify_receipt").needs).toBe("nothing");
  });
  it("accord_get_receipt builds the transaction's receipts and returns each verdict", () => {
    expect(built.receipts.length).toBeGreaterThan(0);
    expect(built.verdicts).toHaveLength(built.receipts.length);
    expect(built.verdicts.every((v) => v.ok)).toBe(true);
    expect(built.receipts[0]!.schema).toBe("accord.receipt.v1");
  });
  it("accord_get_receipt passes one event through, and refuses half a selection", async () => {
    const r = built.receipts[0]!;
    asked.length = 0;
    const one = await tool("accord_get_receipt").run({ agreement: fixture.agreement, tx: fixture.txs[0], receipt_id: r.record.chain.receipt_id, log_index: r.record.chain.log_index }, withReceipts()) as Built;
    expect(asked).toEqual([{ only: { receiptId: r.record.chain.receipt_id, logIndex: r.record.chain.log_index } }]);
    expect(one.receipts.map((x) => x.binding_hash)).toEqual([r.binding_hash]);
    await expect(tool("accord_get_receipt").run({ agreement: fixture.agreement, tx: fixture.txs[0], log_index: 0 }, withReceipts())).rejects.toThrow("go together");
  });
  it("accord_get_receipt says so when the server cannot build receipts", async () => {
    await expect(tool("accord_get_receipt").run({ agreement: fixture.agreement, tx: fixture.txs[0] }, fakeDeps("allow").deps)).rejects.toThrow("not configured");
  });
  it("accord_verify_receipt checks a receipt, a bundle and an array with no network", async () => {
    const { deps } = fakeDeps("allow");
    const r = built.receipts[0]!;
    const one = await tool("accord_verify_receipt").run({ receipt: r }, deps) as { ok: boolean; verdicts: ReceiptVerdict[] };
    expect(one.ok).toBe(true);
    expect(one.verdicts[0]!.domains.find((x) => x.name === "binding")!.status).toBe("pass");
    const bundle = await tool("accord_verify_receipt").run({ receipt: { schema: "accord.receipts.v1", receipts: [r, r] } }, deps) as { ok: boolean; verdicts: ReceiptVerdict[] };
    expect(bundle.verdicts).toHaveLength(2);
    const arr = await tool("accord_verify_receipt").run({ receipt: [r] }, deps) as { ok: boolean };
    expect(arr.ok).toBe(true);
  });
  it("accord_verify_receipt fails a changed record and a non-receipt, without throwing", async () => {
    const { deps } = fakeDeps("allow");
    const bad = structuredClone(built.receipts[0]!);
    const key = Object.keys(bad.record.data)[0]!;
    bad.record.data[key] = "changed";
    const v = await tool("accord_verify_receipt").run({ receipt: bad }, deps) as { ok: boolean; verdicts: ReceiptVerdict[] };
    expect(v.ok).toBe(false);
    expect(v.verdicts[0]!.domains.find((x) => x.name === "binding")!.status).toBe("fail");
    const junk = await tool("accord_verify_receipt").run({ receipt: { schema: "accord.receipt.v1", record: {}, evidence: {}, inclusion: {} } }, deps) as { ok: boolean; verdicts: ReceiptVerdict[] };
    expect(junk.ok).toBe(false);
    expect(junk.verdicts[0]!.domains.find((x) => x.name === "binding")!.status).toBe("fail");
  });
  it("over MCP: the input schema takes an object or an array and refuses a bare string", async () => {
    const { deps } = fakeDeps("allow");
    const server = buildServer(deps, { agent: false, principal: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "accord_verify_receipt", arguments: { receipt: built.receipts[0] } });
    expect(JSON.parse((r.content as { text: string }[])[0]!.text)).toMatchObject({ ok: true });
    const bad = await client.callTool({ name: "accord_verify_receipt", arguments: { receipt: "x" } });
    expect(bad.isError).toBe(true);
    const tx = await client.callTool({ name: "accord_get_receipt", arguments: { agreement: fixture.agreement, tx: "not a hash" } });
    expect(tx.isError).toBe(true);
    await client.close();
  });
});
