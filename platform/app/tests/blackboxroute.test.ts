// /api/blackbox/<agreement>/log: an id that is not one of this app's agreements is a 400 before the store is read; a
// store that cannot be read is a 503; an agreement the log knows nothing about says why instead of an empty slice.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { verifyRecording, type LogSegment, type Recording } from "@accord/sdk";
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

  it("serves the store's slice end to end: another agreement's records as links only, checked by the verifier across them", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "accord-blackbox-route-"));
    delete process.env.DATABASE_URL;
    delete process.env.ACCORD_RECEIPT_KEY;
    process.env.ACCORD_STORE_FILE = path.join(dir, "store.json");
    vi.resetModules();
    try {
      const store = await import("@accord/store");
      await store.receipts.sealConfig("service:agent#config", "params", { planner: "literal" }, { service: "agent" });
      const first = await store.agentActions.begin({ agreement: AG, trigger: "auto", instruction: "pay item 1", intent: { item: 1, amount: "5", recipient: "r.testnet" } });
      const other = await store.agentActions.begin({ agreement: "a7.accord-v2.testnet", trigger: "auto", instruction: "pay item 1", intent: { item: 1, amount: "5", recipient: "r.testnet" } });
      await store.agentActions.finish(other, { outcome: "sent", tx_hash: "TX7" });
      await store.agentActions.finish(first, { outcome: "refused", code: "ERR_PAYEE_MISMATCH", tx_hash: "TX6" });
      const head = (await store.receipts.head())!;
      await store.receipts.recordCheckpoint({ log: head.log, seq: head.seq, head: head.entry_hash, contract: "notary.accord-v2.testnet", tx: "TXC" });
      const notary = { contract: "notary.accord-v2.testnet", account: "accord-keeper.testnet" };

      const r = await blackboxLogResponse(AG, isAgreement, (a) => store.receipts.segmentFor(a), notary);
      expect(r.status).toBe(200);
      const body = await r.json() as { segment: LogSegment; gap: string | null };
      expect(body.gap).toBeNull();
      expect(body.segment.entries.map((e) => e.seq)).toEqual([0, 1, 4]);
      expect(body.segment.links).toHaveLength(5);
      expect(JSON.stringify(body.segment)).not.toContain("a7.accord-v2.testnet");
      const rec: Recording = { schema: "accord.blackbox.v1", subject: { agreement: AG, network: "testnet" }, recorded_at: "", receipts: [], log: body.segment, gaps: [] };
      const report = verifyRecording(rec, { notary: { ...notary, checkpoints: body.segment.checkpoints } });
      expect(report.problems).toEqual([]);
      expect(report.counts).toEqual({ pass: 3, fail: 0, not_checked: 0 });
      expect(report.log).toMatchObject({ from: 0, head_seq: 4, anchored: { seq: 4 } });
      expect(report.log!.complete.detail).toMatch(/^2 of the slice's 5 entries \(0\.\.4\) are link only/);
    } finally {
      delete process.env.ACCORD_STORE_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
