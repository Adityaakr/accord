// The buyer approves a warned recipient for its agent: a NEP-413 signature over
// accord:preflight:v1:<agreement>:<recipient> (recipient = the agreement, nonce = sha256(message)), checked against
// the buyer's full-access keys over RPC. The signature is stored with the key that made it, append-only, so the
// agent's preflight can check it again and need not trust this store (packages/store saveApproval).
import { isAccountId } from "@accord/sdk";
import { accord } from "@/server/accord";
import { verifySigned } from "@/server/nep413";
import { saveApproval } from "@/server/store";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { agreement?: unknown; recipient?: unknown; signature?: unknown; public_key?: unknown } | null;
  if (!b || typeof b.agreement !== "string" || typeof b.recipient !== "string" || typeof b.signature !== "string" || typeof b.public_key !== "string"
    || !isAccountId(b.agreement) || !isAccountId(b.recipient) || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.public_key) || b.signature.length > 200) {
    return Response.json({ error: "expected { agreement, recipient, signature, public_key }: two NEAR account ids, a base64 signature and an ed25519 key" }, { status: 400 });
  }
  const { agreement, recipient, signature, public_key } = b as { agreement: string; recipient: string; signature: string; public_key: string };
  const view = await accord().agreement(agreement).get().catch(() => null);
  if (!view) return Response.json({ error: "unknown agreement" }, { status: 404 });
  const message = `accord:preflight:v1:${agreement}:${recipient}`;
  const ok = await verifySigned({ account: view.buyer, publicKey: public_key, message, recipient: agreement, signature });
  if (!ok) return Response.json({ error: "not signed by the buyer" }, { status: 403 });
  await saveApproval({ agreement, recipient, buyer: view.buyer, public_key, signature });
  return Response.json({ ok: true });
}
