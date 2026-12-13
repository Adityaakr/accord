// Builds the MCP server from the tool list and the dependencies; results are JSON text.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { toolsFor, type EnvFlags, type McpDeps, type ToolDef } from "./tools.js";
import { toolCallRecord } from "./receipts.js";

export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("<redacted>");
  return out;
}

export function buildServer(deps: McpDeps, flags: EnvFlags, secrets: readonly string[] = []): McpServer {
  const server = new McpServer({ name: "accord", version: "0.1.0" });
  for (const tool of toolsFor(flags)) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.input },
      async (args: Record<string, unknown>): Promise<CallToolResult> => {
        try {
          const value = await tool.run(args, deps);
          await sealCall(deps, tool, args, { value }, secrets);
          return { content: [{ type: "text", text: redact(toJson(value), secrets) }] };
        } catch (e) {
          const message = redact(e instanceof Error ? e.message : String(e), secrets);
          await sealCall(deps, tool, args, { error: message }, secrets);
          return { isError: true, content: [{ type: "text", text: toJson({ error: message }) }] };
        }
      });
  }
  return server;
}

/** Seals a call to a tool that signs into the receipt log, when there is one. A failure to seal is reported on stderr
 *  and never changes the tool's answer: the transaction is already on chain either way. */
async function sealCall(deps: McpDeps, tool: ToolDef, args: Record<string, unknown>, outcome: { value?: unknown; error?: string }, secrets: readonly string[]) {
  if (!deps.receiptLog || tool.needs === "nothing") return;
  try {
    await deps.receiptLog.append(toolCallRecord(tool.name, tool.needs, args, outcome, deps.receiptLog.actor, deps.receiptLog.model));
  } catch (e) {
    process.stderr.write(`receipt not sealed for ${tool.name}: ${redact(e instanceof Error ? e.message : String(e), secrets)}\n`);
  }
}
