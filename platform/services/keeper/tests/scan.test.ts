import { describe, expect, it } from "vitest";
import type { AgreementRecord } from "@accord/sdk";
import { AgreementScan, type ListPage } from "../src/scan.js";

const rec = (id: number): AgreementRecord => ({
  id, account: `a${id}.accord-v2.testnet`, kind: "procurement", title: "t", buyer: "b.testnet", vendor: "v.testnet",
  vendor_authority: "va.testnet", release: 7, created_at: id,
} as AgreementRecord);

/** A factory with `n` agreements, paged like the `agreements` view (from id, at most `limit`); records each call. */
function factory(n: { count: number }) {
  const calls: { from: number; limit: number }[] = [];
  const list: ListPage = async (from, limit) => {
    calls.push({ from, limit });
    const out: AgreementRecord[] = [];
    for (let id = Math.max(1, from); id <= n.count && out.length < limit; id++) out.push(rec(id));
    return out;
  };
  return { list, calls };
}

describe("AgreementScan.records", () => {
  it("reads every page once, then only the ids after the last one seen", async () => {
    const n = { count: 136 };
    const f = factory(n);
    const scan = new AgreementScan();
    expect((await scan.records(f.list)).map((r) => r.id)).toEqual(Array.from({ length: 136 }, (_, i) => i + 1));
    expect(f.calls).toEqual([{ from: 1, limit: 100 }, { from: 101, limit: 100 }]);

    f.calls.length = 0;
    expect((await scan.records(f.list)).length).toBe(136);
    expect(f.calls).toEqual([{ from: 137, limit: 100 }]);

    n.count = 138;
    f.calls.length = 0;
    expect((await scan.records(f.list)).map((r) => r.id).slice(-3)).toEqual([136, 137, 138]);
    expect(f.calls).toEqual([{ from: 137, limit: 100 }]);
  });

  it("keeps what it had when a page read fails, and reads from the same id next time", async () => {
    const n = { count: 3 };
    const f = factory(n);
    const scan = new AgreementScan();
    await scan.records(f.list);
    const failing: ListPage = async () => { throw new Error("NEAR RPC unavailable"); };
    await expect(scan.records(failing)).rejects.toThrow(/unavailable/);
    n.count = 4;
    f.calls.length = 0;
    expect((await scan.records(f.list)).map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(f.calls).toEqual([{ from: 4, limit: 100 }]);
  });
});

describe("AgreementScan.due and seen", () => {
  it("skips an ended agreement until its recheck, and never one that is still running", () => {
    let now = 1_000_000;
    const scan = new AgreementScan({ endedRecheckMs: 60_000, now: () => now, random: () => 0.5 });
    const records = [rec(1), rec(2), rec(3), rec(4)];
    expect(scan.seen(records[0]!.account, "Settled")).toBe(true);
    expect(scan.seen(records[1]!.account, "NoDeal")).toBe(true);
    expect(scan.seen(records[2]!.account, "Cancelled")).toBe(true);
    expect(scan.seen(records[3]!.account, "Executing")).toBe(false);
    expect(scan.due(records).map((r) => r.id)).toEqual([4]);
    expect(scan.skipped).toBe(3);
    // random 0.5: the recheck comes due after exactly the period
    now += 59_999;
    expect(scan.due(records).map((r) => r.id)).toEqual([4]);
    now += 1;
    expect(scan.due(records).map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(scan.skipped).toBe(0);
  });

  it("reads an agreement every pass again once it is seen running after an ended state", () => {
    let now = 0;
    const scan = new AgreementScan({ endedRecheckMs: 60_000, now: () => now, random: () => 0 });
    const r = rec(5);
    scan.seen(r.account, "Cancelled");
    expect(scan.due([r])).toEqual([]);
    now = 45_000; // random 0: 0.75 of the period
    expect(scan.due([r])).toEqual([r]);
    expect(scan.seen(r.account, "Attested")).toBe(false);
    now += 1;
    expect(scan.due([r])).toEqual([r]);
  });

  it("spreads the rechecks between 0.75 and 1.25 of the period", () => {
    let now = 0;
    const r = rec(1);
    const late = new AgreementScan({ endedRecheckMs: 100_000, now: () => now, random: () => 1 });
    late.seen(r.account, "Settled");
    now = 124_999;
    expect(late.due([r])).toEqual([]);
    now = 125_000;
    expect(late.due([r])).toEqual([r]);
  });
});

describe("AgreementScan.nextWait", () => {
  it("waits the loop's own time after a pass that finished, and doubles up to the cap while busy", () => {
    const scan = new AgreementScan({ loopMs: 15_000, maxBackoffMs: 120_000 });
    expect(scan.nextWait(false)).toBe(15_000);
    expect([scan.nextWait(true), scan.nextWait(true), scan.nextWait(true), scan.nextWait(true)]).toEqual([30_000, 60_000, 120_000, 120_000]);
    expect(scan.nextWait(false)).toBe(15_000);
    expect(scan.nextWait(true)).toBe(30_000);
  });
});
