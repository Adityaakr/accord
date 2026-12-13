// GET /api/evidence/<sha256>: the exact bytes of a stored evidence file, re-hashed before they are served, immutable
// and readable from any origin (server/cors.ts). 400 for a malformed name, 404 when absent (server/evidence.ts).
import { readPreflight, withReadCors } from "@/server/cors";
import { getEvidence } from "@/server/evidence";
import { evidenceFiles } from "@/server/store";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ sha256: string }> }) {
  const { sha256 } = await ctx.params;
  return withReadCors(await getEvidence(sha256, evidenceFiles));
}

export function OPTIONS() {
  return readPreflight();
}
