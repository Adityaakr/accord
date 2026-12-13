// The keeper's receipt-log checkpoints (src/checkpoint.ts): only when the log grew, at most once per interval.
import { describe, expect, it } from "vitest";
import { LogCheckpointer, type CheckpointDeps } from "../src/checkpoint.js";

function deps(heads: ({ seq: number; entry_hash: string } | null)[], last: number | null = null) {
  let t = 0;
  const made: { seq: number; head: string }[] = [];
  const d: CheckpointDeps & { made: typeof made; tick(ms: number): void } = {
    made,
    tick: (ms) => { t += ms; },
    now: () => t,
    head: async () => heads.shift() ?? null,
    last: async (log) => (last === null ? null : { log, seq: last, head: "x" }),
    checkpoint: async (c) => { made.push({ seq: c.seq, head: c.head }); return { ...c, contract: "notary.testnet", tx: `T${c.seq}` }; },
    record: async () => undefined,
  };
  d.tick(1_000_000);
  return d;
}

describe("receipt-log checkpoints", () => {
  it("checkpoints a grown log, then waits for the interval and for growth", async () => {
    const d = deps([{ seq: 3, entry_hash: "a".repeat(64) }, { seq: 3, entry_hash: "a".repeat(64) }, { seq: 7, entry_hash: "b".repeat(64) }]);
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
    const d = deps([{ seq: 5, entry_hash: "c".repeat(64) }], 5);
    expect(await new LogCheckpointer("accord-ops", 1, d).step()).toBeNull();
    expect(d.made).toEqual([]);
  });
});
