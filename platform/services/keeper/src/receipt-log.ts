// `make receipt-log` (from platform/): the receipt log the app, the agent and the keeper seal into (INTERFACES.md section 15a), read
// from the store (DATABASE_URL, or the local JSON file) and checked: binding, signature, chain, and the anchor against
// the checkpoints the keeper recorded and, with ACCORD_NOTARY and KEEPER_ACCOUNT, every head the notary holds on chain.
// `OUT=<file>` also writes the log as JSON lines, for `accord log verify <file>` anywhere else.
import { writeFileSync } from "node:fs";
import { Accord, OPS_LOG, readCheckpoints, type LogCheckpoint, type Network } from "@accord/sdk";
import { receipts } from "@accord/store";
import { loadEnv } from "../../agent/src/config.js";

loadEnv();
const env = process.env;
const log = env.LOG || OPS_LOG;
const entries = await receipts.list(log, { limit: 1_000_000 });
if (env.OUT) {
  writeFileSync(env.OUT, entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
  console.log(`receipt-log: ${entries.length} entries written to ${env.OUT}`);
}
let onChain: LogCheckpoint[] = [];
if (env.ACCORD_NOTARY && env.KEEPER_ACCOUNT) {
  const accord = new Accord({ network: (env.NEAR_NETWORK ?? "testnet") as Network, factory: env.ACCORD_FACTORY ?? "", rpc: env.NEAR_RPC_URL || undefined });
  onChain = await readCheckpoints(accord.chain, env.ACCORD_NOTARY, env.KEEPER_ACCOUNT, log);
}
const trusted = env.RECEIPT_TRUSTED_KEYS?.split(",").map((k) => k.trim()).filter(Boolean);
const r = await receipts.verify(log, { checkpoints: onChain, trustedKeys: trusted });
const pad = (s: string) => s.padEnd(10);
console.log(`accord receipt-log · ${log} · ${env.DATABASE_URL ? "postgres" : "file store"}`);
console.log(`  ${pad("binding")}${r.domains.binding}`);
console.log(`  ${pad("signature")}${r.domains.signature}${trusted?.length ? ` (trusted: ${trusted.length} keys)` : ""}`);
console.log(`  ${pad("chain")}${r.domains.chain}`);
console.log(`  ${pad("anchor")}${r.domains.anchor}${r.anchored ? ` · checkpoint at ${r.anchored.seq}${onChain.length ? ` on ${env.ACCORD_NOTARY} (${onChain.length} checked)` : ""}` : ""}`);
for (const p of r.problems.slice(0, 10)) console.log(`    ${p.domain} ${p.seq}: ${p.detail}`);
console.log(`receipt-log: ${r.ok ? "ok" : "failed"} · ${r.entries} ${r.entries === 1 ? "entry" : "entries"}${r.head ? ` · head ${r.head.slice(0, 16)}…` : ""}`);
process.exit(r.ok ? 0 : 1);
