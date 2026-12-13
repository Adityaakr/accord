// The MCP server's receipt log (src/receipts.ts): a signed, hash-chained JSONL file holding the tool configuration and
// one record per call to a tool that signs; inputs hashed, never logged.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { jcsSha256, type ActionRecord, type PreflightResult } from "@accord/sdk";
import { FileReceiptLog, receiptLogFromEnv, toolCallRecord } from "../src/receipts.js";
import { buildServer } from "../src/server.js";
import type { McpDeps } from "../src/tools.js";

const dir = mkdtempSync(path.join(tmpdir(), "accord-mcp-receipts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const agentKey = KeyPair.fromRandom("ed25519").toString();
const AGREEMENT = "a7.accord-v1.testnet";

function deps(log: FileReceiptLog): McpDeps {
  return {
    listAgreements: async () => [],
    agreement: () => { throw new Error("not used"); },
    preflight: async () => ({ rating: "allow", reasons: [], approvedByBuyer: false, signals: {}, sources: {} }) as unknown as PreflightResult,
    verify: async () => ({ agreement: AGREEMENT, checks: [], ok: 0, partial: 0, failed: 0, notChecked: 0 }),
    agent: { agreement: AGREEMENT, publicKey: "ed25519:AgentPub", pay: async () => ({ status: "sent", txHash: "TXPAY" }), requestException: async () => ({ status: "exception_requested", seq: 1 }) },
    receiptLog: { append: (r) => log.append(r), actor: { service: "mcp", account: AGREEMENT }, model: "my-model" },
  };
}

describe("MCP receipt log", () => {
  it("is off unless ACCORD_RECEIPT_LOG is set, and signs with the agent key by default", () => {
    expect(receiptLogFromEnv({})).toBeNull();
    const l = receiptLogFromEnv({ ACCORD_RECEIPT_LOG: path.join(dir, "env.jsonl"), ACCORD_AGENT_KEY: agentKey })!;
    expect(l).not.toBeNull();
  });

  it("seals the configuration once per change", async () => {
    const l = new FileReceiptLog(path.join(dir, "config.jsonl"), null);
    const actor = { service: "mcp" };
    expect(await l.sealConfig("mcp:k#tools", { tools: ["a"] }, actor)).not.toBeNull();
    expect(await l.sealConfig("mcp:k#tools", { tools: ["a"] }, actor)).toBeNull();
    expect((await l.sealConfig("mcp:k#tools", { tools: ["a", "b"] }, actor))!.seq).toBe(1);
  });

  it("seals a call to a signing tool with its input hashed, and no read call", async () => {
    const file = path.join(dir, "calls.jsonl");
    const log = receiptLogFromEnv({ ACCORD_RECEIPT_LOG: file, ACCORD_AGENT_KEY: agentKey })!;
    const server = buildServer(deps(log), { agent: true, principal: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: "accord_verify", arguments: { agreement: AGREEMENT } });
    await client.callTool({ name: "accord_pay", arguments: { agreement: AGREEMENT, item: 1, amount: "5", recipient: "secret-recipient.testnet" } });
    const entries = log.entries();
    expect(entries).toHaveLength(1);
    const r = entries[0]!.record as ActionRecord;
    expect(r).toMatchObject({ kind: "mcp.tool", ref: "mcp:accord_pay", data: { tool: "accord_pay", model: "my-model", agreement: AGREEMENT, result: { status: "sent", tx_hash: "TXPAY" } } });
    expect(JSON.stringify(r)).not.toContain("secret-recipient");
    expect(entries[0]!.sig!.public_key).toBe(KeyPair.fromString(agentKey as never).getPublicKey().toString());
    expect(log.verify().ok).toBe(true);
  });

  it("keeps concurrent appends contiguous and finds an edited line", async () => {
    const file = path.join(dir, "edit.jsonl");
    const l = new FileReceiptLog(file, null);
    await Promise.all(Array.from({ length: 10 }, (_, i) => l.append({ schema: "accord.action.v1", kind: "t", ref: `r${i}`, data: i, actor: { service: "t" }, at: "x" })));
    expect(l.entries().map((e) => e.seq)).toEqual([...Array(10).keys()]);
    expect(l.verify().ok).toBe(true);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    lines.splice(4, 1);
    writeFileSync(file, lines.join("\n") + "\n");
    expect(new FileReceiptLog(file, null).verify().domains.chain).toBe("fail");
  });

  it("carries no unsalted hash of a mandate or a sealed bid, and keeps the hash of a payment's public inputs", () => {
    const actor = { service: "mcp" };
    const mandate = { agreement: AGREEMENT, mandate: { role: "buyer", max_price: "120", instructions: "never above 120" } };
    const sealed = JSON.stringify(toolCallRecord("accord_seal_mandate", "principal", mandate, { value: { txHash: "TXM" } }, actor, null));
    expect(sealed).not.toContain(jcsSha256(mandate));
    expect(sealed).not.toContain(jcsSha256(mandate.mandate));
    expect(sealed).not.toContain("args_hash");
    const bid = { job: 1, price: "90", agent: "me" };
    expect(JSON.stringify(toolCallRecord("accord_tender_bid", "bidder", bid, {}, actor, null))).not.toContain(jcsSha256(bid));
    const pay = { agreement: AGREEMENT, item: 1, amount: "5", recipient: "v.testnet" };
    expect((toolCallRecord("accord_pay", "agent", pay, {}, actor, null) as ActionRecord).data).toMatchObject({ args_hash: jcsSha256(pay) });
  });
});
