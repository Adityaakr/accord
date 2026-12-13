// `accord log verify` (src/commands.ts): a receipt log checked offline, and against the notary's checkpoint.
import { describe, expect, it } from "vitest";
import { KeyPair } from "near-api-js";
import { chainEntry, receiptKey, sealRecord, type LogCheckpoint, type LogEntry } from "@accord/sdk";
import { run, type DepsFactory } from "../src/cli.js";
import type { Deps } from "../src/commands.js";

const key = receiptKey(KeyPair.fromRandom("ed25519").toString());
function log(n: number, edit = -1): LogEntry[] {
  const out: LogEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push(chainEntry("accord-ops", out.at(-1) ?? null, sealRecord({ schema: "accord.action.v1", kind: "t", ref: `r${i}`, data: i === edit ? 99 : i, actor: { service: "t" }, at: "2026-12-13T00:00:00.000Z" }, key)));
  }
  return out;
}

async function cli(argv: string[], files: Record<string, string>, checkpoint: LogCheckpoint | null = null) {
  const out: string[] = [];
  const err: string[] = [];
  const factory: DepsFactory = () => ({
    readText: async (p: string) => files[p] ?? "",
    readCheckpoint: async () => checkpoint,
  }) as unknown as Deps;
  const code = await run(argv, { NEAR_NETWORK: "testnet" }, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, factory);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("accord log verify", () => {
  const entries = log(4);
  const jsonl = entries.map((e) => JSON.stringify(e)).join("\n");

  it("passes a whole log, and reads anchor pending without a checkpoint", async () => {
    const r = await cli(["log", "verify", "ops.jsonl"], { "ops.jsonl": jsonl });
    expect(r.code).toBe(0);
    expect(r.out).toContain("anchor");
    expect(r.out.split("\n").at(-1)).toMatch(/^log: ok · 4 entries · head [0-9a-f]{16}…$/);
  });

  it("passes against the notary's checkpoint at the head", async () => {
    const cp = { log: "accord-ops", seq: 3, head: entries[3]!.entry_hash, contract: "notary.testnet" };
    const r = await cli(["log", "verify", "ops.jsonl", "--notary", "notary.testnet", "--account", "keeper.testnet", "--json"], { "ops.jsonl": jsonl }, cp);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).domains.anchor).toBe("pass");
  });

  it("fails an edited entry and names it", async () => {
    const t = structuredClone(entries);
    (t[2]!.record as { data: number }).data = 99;
    const r = await cli(["log", "verify", "ops.json"], { "ops.json": JSON.stringify(t) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("binding 2");
    expect(r.out.split("\n").at(-1)).toMatch(/^log: failed/);
  });

  it("fails a log rewritten below the notary's checkpoint", async () => {
    // re-sealed and re-chained from genesis with entry 1 changed: its own chain is whole, the checkpoint is not reached
    const other = log(4, 1);
    const cp = { log: "accord-ops", seq: 3, head: entries[3]!.entry_hash };
    const r = await cli(["log", "verify", "x.jsonl", "--notary", "n.testnet", "--account", "k.testnet"], { "x.jsonl": other.map((e) => JSON.stringify(e)).join("\n") }, cp);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/chain +pass/);
    expect(r.out).toContain("it was rewritten");
  });
});
