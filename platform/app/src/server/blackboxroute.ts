// /api/blackbox/<agreement>/log's answers, pure of server-only so they are testable: the slice of the receipt log a
// Black Box recording of the agreement carries (`accord.blackbox.v1`, packages/sdk/src/blackbox.ts): the records
// about it, the services' configuration while it ran, the chain's links to the log's head and the notary
// checkpoints and where they are (ACCORD_NOTARY, KEEPER_ACCOUNT). The page and `accord blackbox build` put it next to the agreement's on-chain receipts
// (/api/receipt/<agreement>/<tx>) and check the whole file offline. 400 for an id that is not an agreement of this
// app's factories, before the store is read. `segment: null` with a reason when the log holds nothing about it.
import type { LogSegment } from "@accord/sdk";

export type SegmentFor = (agreement: string) => Promise<{ segment: LogSegment | null; gap: string | null }>;

export interface BlackboxLog {
  agreement: string;
  segment: LogSegment | null;
  /** Why there is no slice, or what the slice leaves out. */
  gap: string | null;
}

const NOTHING = "the receipt log holds no record about this agreement: it ran before Accord's services sealed their actions (13 Dec 2026), or no agent of this app acted in it";

/** Where the log's head is checkpointed, from `ACCORD_NOTARY` and `KEEPER_ACCOUNT` (the keeper checkpoints it). */
export function notaryFrom(env: Record<string, string | undefined>): { contract: string; account: string } | undefined {
  const contract = env.ACCORD_NOTARY?.trim();
  const account = env.KEEPER_ACCOUNT?.trim();
  return contract && account ? { contract, account } : undefined;
}

export async function blackboxLogResponse(agreement: string, isAgreement: (id: string) => boolean, segmentFor: SegmentFor, notary?: { contract: string; account: string }): Promise<Response> {
  if (!isAgreement(agreement)) return Response.json({ error: `${JSON.stringify(agreement.slice(0, 80))} is not an agreement of this app's factories` }, { status: 400 });
  let s: Awaited<ReturnType<SegmentFor>>;
  try {
    s = await segmentFor(agreement);
  } catch {
    return Response.json({ error: "the receipt log could not be read right now" }, { status: 503, headers: { "retry-after": "10" } });
  }
  // the slice names its notary so a recorder reads the checkpoints from the chain itself, not from this answer
  const segment = s.segment && notary ? { ...s.segment, notary } : s.segment;
  const body: BlackboxLog = { agreement, segment, gap: segment ? s.gap : (s.gap ?? NOTHING) };
  return Response.json(body, { headers: { "cache-control": "public, max-age=30" } });
}
