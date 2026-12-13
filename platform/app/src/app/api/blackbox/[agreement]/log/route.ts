// GET /api/blackbox/<agreement>/log: the receipt log's slice for a Black Box recording of the agreement
// (server/blackboxroute.ts). Read-only, keyless, readable from any origin (server/cors.ts); limited per client.
import { isConfiguredAgreement } from "@/server/accord";
import { blackboxLogResponse, notaryFrom } from "@/server/blackboxroute";
import { readPreflight, withReadCors } from "@/server/cors";
import { allow, clientIp } from "@/server/ratelimit";
import { receipts } from "@/server/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ agreement: string }> }) {
  const { agreement } = await ctx.params;
  if (!allow(`blackbox-log:${clientIp(req)}`, 60, 60_000)) {
    return withReadCors(Response.json({ error: "too many requests; wait a minute" }, { status: 429, headers: { "retry-after": "20" } }));
  }
  return withReadCors(await blackboxLogResponse(agreement, isConfiguredAgreement, (a) => receipts.segmentFor(a), notaryFrom(process.env)));
}

export function OPTIONS() {
  return readPreflight();
}
