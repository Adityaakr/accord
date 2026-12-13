// The MCP server's receipt log (INTERFACES.md section 15a), opt in with ACCORD_RECEIPT_LOG=<file>: an append-only JSONL
// file of hash-chained, signed records. At start it seals the server's tool configuration (which tools, which agent
// key, which model drives it when ACCORD_AGENT_MODEL says), and then one record per call to a tool that signs. The
// signer is ACCORD_RECEIPT_KEY, else the agent's own key, so a buyer can show the record of a decision was made by
// the same key that signed `act`. Inputs are never logged, and only public ones are hashed: a mandate's limits pass through accord_seal_mandate.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import {
  chainEntry, configChange, jcsSha256, receiptKey, sealRecord, verifyChain,
  type Actor, type ChainReport, type ChangeRecord, type LogEntry, type LogRecord, type ReceiptKey,
} from "@accord/sdk";
import type { Needs } from "./tools.js";

export const MCP_LOG = "accord-mcp";

export class FileReceiptLog {
  private head: LogEntry | null | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly file: string, private readonly key: ReceiptKey | null, readonly log = MCP_LOG) {}

  /** Every entry in the file, in order. A torn last line (a crash mid-write) is reported by `verify`, not hidden. */
  entries(): LogEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as LogEntry);
  }

  /** Appends one record; calls are serialised so concurrent tool calls never take the same sequence number. */
  append(record: LogRecord): Promise<LogEntry> {
    const next = this.queue.then(() => {
      if (this.head === undefined) this.head = this.entries().filter((e) => e.log === this.log).at(-1) ?? null;
      const e = chainEntry(this.log, this.head, sealRecord(record, this.key));
      appendFileSync(this.file, `${JSON.stringify(e)}\n`, { mode: 0o600 });
      this.head = e;
      return e;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The last configuration sealed for `ref`. */
  lastChange(ref: string): ChangeRecord | null {
    const e = this.entries().filter((x) => x.record.schema === "accord.change.v1" && x.record.ref === ref).at(-1);
    return (e?.record as ChangeRecord | undefined) ?? null;
  }

  async sealConfig(ref: string, config: unknown, actor: Actor): Promise<LogEntry | null> {
    await this.queue;
    const r = configChange(ref, "tool", config, this.lastChange(ref), actor);
    return r ? this.append(r) : null;
  }

  verify(): ChainReport {
    return verifyChain(this.entries(), this.key ? { trustedKeys: [this.key.publicKey] } : {});
  }
}

/** The log from the environment, or null when ACCORD_RECEIPT_LOG is not set. */
export function receiptLogFromEnv(env: Record<string, string | undefined>): FileReceiptLog | null {
  const file = env.ACCORD_RECEIPT_LOG?.trim();
  if (!file) return null;
  const secret = env.ACCORD_RECEIPT_KEY?.trim() || env.ACCORD_AGENT_KEY?.trim();
  return new FileReceiptLog(file, secret ? receiptKey(secret) : null);
}

/**
 * One call to a signing tool: which tool, a hash of its input, and what came back (transaction hash and status). Only
 * the agent's payment tools hash their input (item, amount and recipient are public once `act` runs); a principal's
 * mandate and a bidder's sealed price are private and low in entropy, so their records carry no hash of them.
 */
export function toolCallRecord(tool: string, needs: Needs, args: Record<string, unknown>, outcome: { value?: unknown; error?: string }, actor: Actor, model: string | null): LogRecord {
  const v = (outcome.value ?? {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof v[k] === "string" || typeof v[k] === "number" ? v[k] : undefined);
  return {
    schema: "accord.action.v1", kind: "mcp.tool", ref: `mcp:${tool}`,
    data: {
      tool, ...(needs === "agent" ? { args_hash: jcsSha256(args) } : {}), agreement: typeof args.agreement === "string" ? args.agreement : null, model,
      result: outcome.error !== undefined
        ? { error: outcome.error.slice(0, 300) }
        : { status: pick("status") ?? null, code: pick("code") ?? null, tx_hash: pick("txHash") ?? pick("tx") ?? null },
    },
    actor, at: new Date().toISOString(),
  };
}
