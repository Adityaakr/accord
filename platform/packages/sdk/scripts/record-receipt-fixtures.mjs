// Records the RPC answers behind receipts for a few testnet transactions, so the receipt tests replay them with no
// network (test/receipt.test.ts). Run from packages/sdk after `pnpm build`:
//   node scripts/record-receipt-fixtures.mjs <name> <agreement> <tx> [<tx> ...]
// Writes test/fixtures/receipts/<name>.json: the calls in the order the builder made them, keyed by method and params.
import { writeFileSync, mkdirSync } from "node:fs";
import { ARCHIVAL_RPC, RotatingRpcProvider, ReceiptBuilder, jcs, rpcEndpoints, rpcRequest } from "../dist/index.js";

const [name, agreement, ...txs] = process.argv.slice(2);
if (!name || !agreement || !txs.length) throw new Error("usage: record-receipt-fixtures.mjs <name> <agreement> <tx>...");
const archival = new RotatingRpcProvider(ARCHIVAL_RPC.testnet, { rounds: 5, wait: 1500 });
const reader = new RotatingRpcProvider([...rpcEndpoints(undefined, "testnet"), ...ARCHIVAL_RPC.testnet], { rounds: 3, wait: 1000 });
const ARCHIVAL_METHODS = new Set(["EXPERIMENTAL_tx_status", "EXPERIMENTAL_light_client_proof"]);
const calls = {};
const call = async (method, params) => {
  const result = await rpcRequest(ARCHIVAL_METHODS.has(method) ? archival : reader, method, params);
  calls[jcs({ method, params })] = result;
  return result;
};
const at = new Date().toISOString();
const b = new ReceiptBuilder({ network: "testnet", call, now: () => at });
let receipts = 0;
for (const tx of txs) {
  const rs = await b.forTransaction(agreement, tx);
  receipts += rs.length;
  console.log(tx, rs.map((r) => r.record.event).join(", "));
}
mkdirSync("test/fixtures/receipts", { recursive: true });
writeFileSync(`test/fixtures/receipts/${name}.json`, `${JSON.stringify({ network: "testnet", agreement, txs, built_at: at, calls }, null, 0)}\n`);
console.log(`${name}: ${txs.length} transactions, ${receipts} receipts, ${Object.keys(calls).length} calls`);
