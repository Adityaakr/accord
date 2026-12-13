// The buyer's signed approvals of warned recipients for one agreement, oldest first, each as
// { agreement, recipient, buyer, public_key, signature, approved_at }. Read by the agent's preflight, which checks each
// NEP-413 signature again with `public_key` and that the key is a full-access key of the buyer; a row from before
// the key was kept has `public_key: null` and cannot be checked that way.
import { isAccountId } from "@accord/sdk";
import { approvals } from "@/server/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const agreement = new URL(req.url).searchParams.get("agreement") ?? "";
  if (!isAccountId(agreement)) return Response.json({ error: "?agreement= must be a NEAR account id" }, { status: 400 });
  return Response.json(await approvals(agreement));
}
