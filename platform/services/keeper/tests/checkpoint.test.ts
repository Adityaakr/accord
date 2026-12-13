// The keeper's receipt-log checkpoints (src/checkpoint.ts): only when the log grew past the newest checkpoint (the
// store's record or the notary's view, whichever is newer), at most once per interval, failures included.
import { describe, expect, it } from "vitest";
import { LogCheckpointer, type CheckpointDeps } from "../src/checkpoint.js";

function deps(heads: ({ seq: number; entry_hash: string } | null)[], last: number | null = null, onChain: number | null = null) {
  let t = 0;
  const made: { seq: number; head: string }[] = [];
  const d: CheckpointDeps & { made: typeof made; tick(ms: number): void; failRecord: boolean; failSend: boolean } = {
    made,
    failRecord: false,
    failSend: false,
    tick: (ms) => { t += ms; },
    now: () => t,
    head: async () => heads.shift() ?? null,
    last: async (log) => (last === null ? null : { log, seq: last, head: "x" }),
    onChain: async (log) => (onChain === null ? null : { log, seq: onChain, head: "y" }),
    checkpoint: async (c) => {
      made.push({ seq: c.seq, head: c.head });
      if (d.failSend) throw new Error("notary refused the checkpoint");
      return { ...c, contract: "notary.testnet", tx: `T${c.seq}` };
    },
    record: async () => { if (d.failRecord) throw new Error("db down"); },
  };
  d.tick(1_000_000);
  return d;
}

const h = (seq: number, c = "a") => ({ seq, entry_hash: c.repeat(64) });

describe("receipt-log checkpoints", () => {
  it("checkpoints a grown log, then waits for the interval and for growth", async () => {
    const d = deps([h(3), h(3), h(7, "b")]);
    const c = new LogCheckpointer("accord-ops", 60_000, d);
    expect(await c.step()).toMatch(/seq 3 .* tx T3/);
    expect(await c.step()).toBeNull(); // inside the interval
    d.tick(60_000);
    expect(await c.step()).toBeNull(); // same head
    d.tick(60_000);
    expect(await c.step()).toMatch(/seq 7/);
    expect(d.made.map((m) => m.seq)).toEqual([3, 7]);
  });

  it("does nothing for an empty log or one already checkpointed at its head", async () => {
    expect(await new LogCheckpointer("accord-ops", 1, deps([null])).step()).toBeNull();
    const d = deps([h(5, "c")], 5);
    expect(await new LogCheckpointer("accord-ops", 1, d).step()).toBeNull();
    expect(d.made).toEqual([]);
  });

  it("starts from the notary's checkpoint when it is ahead of the store's record", async () => {
    const d = deps([h(8), h(9, "b")], 2, 8);
    const c = new LogCheckpointer("accord-ops", 60_000, d);
    expect(await c.step()).toBeNull(); // the notary already holds 8
    d.tick(60_000);
    expect(await c.step()).toMatch(/seq 9/);
    expect(d.made.map((m) => m.seq)).toEqual([9]);
  });

  it("waits out the interval after a failed send, and does not resend a head the notary took when recording fails", async () => {
    const d = deps([h(4), h(4), h(4), h(6, "b")]);
    d.failSend = true;
    const c = new LogCheckpointer("accord-ops", 60_000, d);
    await expect(c.step()).rejects.toThrow(/refused/);
    expect(await c.step()).toBeNull(); // no retry inside the interval
    expect(d.made).toHaveLength(1);
    d.tick(60_000);
    d.failSend = false;
    d.failRecord = true;
    await expect(c.step()).rejects.toThrow(/db down/);
    d.tick(60_000);
    expect(await c.step()).toBeNull(); // seq 4 is on chain: not sent again
    d.failRecord = false;
    d.tick(60_000);
    expect(await c.step()).toMatch(/seq 6/);
    expect(d.made.map((m) => m.seq)).toEqual([4, 4, 6]);
  });
});
