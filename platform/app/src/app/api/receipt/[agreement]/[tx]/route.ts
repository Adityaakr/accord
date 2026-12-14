// `accord.receipt.v1` files for one transaction's Accord events on one agreement (server/receiptroute.ts): built from
// public chain data with no key, checked anywhere with `verifyReceipt` and no network. `?receipt=<id>&log=<n>` picks
// one event; `?download=1` saves it as a file. Readable from any origin (server/cors.ts): GET only, no credentials.
// Transactions and light-client proofs come from the app's regular RPCs while they keep them (about the last day and a
// half), else from NEAR_ARCHIVAL_RPC_URL when set, else the network's public archival RPC; the head, the producers and
// view calls from the app's own RPC first. A built receipt is kept (server/receiptroute.ts): in memory, and in
// Postgres when the app has one, so each is built once.
import { ReceiptBuilder } from "@accord/sdk";
import { config } from "@/server/accord";
import { readPreflight, withReadCors } from "@/server/cors";
import { ReceiptCache, receiptResponse } from "@/server/receiptroute";
import { builtReceipts } from "@/server/store";

export const dynamic = "force-dynamic";

let cache: { network: string; c: ReceiptCache } | null = null;

function receiptCache(): ReceiptCache {
  const network = config().network;
  if (cache?.network !== network) cache = { network, c: new ReceiptCache(undefined, undefined, undefined, builtReceipts, network) };
  return cache.c;
}
let builder: { key: string; b: ReceiptBuilder } | null = null;

function receiptBuilder(): ReceiptBuilder {
  const c = config();
  // a local node keeps everything: its own RPC is its archive
  const archival = process.env.NEAR_ARCHIVAL_RPC_URL || (c.network === "sandbox" ? c.rpc : undefined);
  const key = `${c.network}|${c.rpc}|${archival ?? ""}`;
  if (builder?.key !== key) builder = { key, b: new ReceiptBuilder({ network: c.network, rpc: archival, readRpc: c.rpc }) };
  return builder.b;
}

export async function GET(req: Request, ctx: { params: Promise<{ agreement: string; tx: string }> }) {
  const { agreement, tx } = await ctx.params;
  const q = new URL(req.url).searchParams;
  return withReadCors(await receiptResponse(
    { agreement, tx, receipt: q.get("receipt"), log: q.get("log"), download: q.get("download") },
    (a, t, only) => receiptBuilder().forTransaction(a, t, { only }),
    receiptCache(),
  ));
}

export function OPTIONS() {
  return readPreflight();
}
