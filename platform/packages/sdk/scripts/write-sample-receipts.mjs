// Writes the sample receipts the website's /verify offers ("Try a sample"), built from the RPC answers recorded in
// test/fixtures/receipts (no network), so anyone can rebuild them byte for byte. Run from packages/sdk after `pnpm build`:
//   node scripts/write-sample-receipts.mjs
// Writes apps/web/public/receipts/a13-revoke.receipt.json (the buyer's revoke) and a6-negotiation.receipt.json (the
// Sealed Table's terms_proposed, all seven domains passing).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { ReceiptBuilder, jcs, verifyReceipt } from "../dist/index.js";

const OUT = new URL("../../../../apps/web/public/receipts/", import.meta.url);
const SAMPLES = [
  { fixture: "a13-revoke", event: "agent_key_revoked", file: "a13-revoke.receipt.json" },
  { fixture: "a6", event: "terms_proposed", file: "a6-negotiation.receipt.json" },
];

mkdirSync(OUT, { recursive: true });
for (const s of SAMPLES) {
  const f = JSON.parse(readFileSync(new URL(`../test/fixtures/receipts/${s.fixture}.json`, import.meta.url), "utf8"));
  const call = async (method, params) => {
    const key = jcs({ method, params });
    if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 160)}`);
    return structuredClone(f.calls[key]);
  };
  const b = new ReceiptBuilder({ network: f.network, call, now: () => f.built_at });
  const all = [];
  for (const tx of f.txs) all.push(...(await b.forTransaction(f.agreement, tx)));
  const r = all.find((x) => x.record.event === s.event);
  if (!r) throw new Error(`${s.fixture}: no ${s.event} receipt`);
  const v = verifyReceipt(r);
  if (!v.ok) throw new Error(`${s.fixture}: the sample does not verify`);
  writeFileSync(new URL(s.file, OUT), `${JSON.stringify(r, null, 2)}\n`);
  console.log(`${s.file}: ${r.record.ref} · ${r.record.event} · ${v.domains.map((d) => `${d.name} ${d.status}`).join(", ")}`);
}
