// /api/blackbox/<agreement>/log: an id that is not one of this app's agreements is a 400 before the store is read; a
// store that cannot be read is a 503; an agreement the log knows nothing about says why instead of an empty slice.
import { describe, expect, it } from "vitest";
import type { LogSegment } from "@accord/sdk";
import { blackboxLogResponse, notaryFrom, type SegmentFor } from "../src/server/blackboxroute";

const AG = "a6.accord-v2.testnet";
const isAgreement = (id: string) => /^a\d+\.accord-v2\.testnet$/.test(id);
const never: SegmentFor = async () => { throw new Error("the store must not be read"); };
const seg = { log: "accord-ops", from: 0, prev: "0".repeat(64), links: [], entries: [], checkpoints: [] } as LogSegment;

describe("/api/blackbox/<agreement>/log", () => {
  it("400s an id that is not an agreement before reading the store", async () => {
    for (const id of ["nope", "a6.accord-v2.testnet.evil", "Bad..id"]) expect((await blackboxLogResponse(id, isAgreement, never)).status).toBe(400);
  });

  it("answers the slice, and the reason when there is none", async () => {
    const r = await blackboxLogResponse(AG, isAgreement, async () => ({ segment: seg, gap: null }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ agreement: AG, segment: seg, gap: null });
    const none = await (await blackboxLogResponse(AG, isAgreement, async () => ({ segment: null, gap: null }))).json() as { segment: null; gap: string };
    expect(none.segment).toBeNull();
    expect(none.gap).toMatch(/holds no record about this agreement/);
  });

  it("names the notary the keeper checkpoints on, when both are configured", async () => {
    expect(notaryFrom({ ACCORD_NOTARY: "notary.accord-v2.testnet", KEEPER_ACCOUNT: "accord-keeper.testnet" })).toEqual({ contract: "notary.accord-v2.testnet", account: "accord-keeper.testnet" });
    expect(notaryFrom({ ACCORD_NOTARY: "notary.accord-v2.testnet" })).toBeUndefined();
    const notary = { contract: "notary.accord-v2.testnet", account: "accord-keeper.testnet" };
    const r = await (await blackboxLogResponse(AG, isAgreement, async () => ({ segment: seg, gap: null }), notary)).json() as { segment: LogSegment };
    expect(r.segment.notary).toEqual(notary);
  });

  it("503s when the store cannot be read", async () => {
    const r = await blackboxLogResponse(AG, isAgreement, async () => { throw new Error("db down"); });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("10");
  });
});
