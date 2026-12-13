// The notary client (src/notary.ts): readCheckpoints pages through get_checkpoints until a short page, so a verifier
// sees every checkpoint, not only the newest.
import { describe, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import { readCheckpoints } from "../src/notary.js";

/** A stand-in for the contract's view: checkpoints at seq 0, 3, 6, …, a page capped at 100 as the contract caps it. */
function notary(count: number) {
  const all = Array.from({ length: count }, (_, i) => ({ seq: i * 3, head: i.toString(16).padStart(64, "0"), block: 100 + i, at: 0 }));
  const calls: { from_seq: number; limit: number }[] = [];
  const chain = {
    view: async (_c: string, method: string, a: { from_seq: number; limit: number }) => {
      expect(method).toBe("get_checkpoints");
      calls.push({ from_seq: a.from_seq, limit: a.limit });
      return all.filter((c) => c.seq >= a.from_seq).slice(0, Math.min(a.limit, 100));
    },
  } as unknown as Chain;
  return { chain, calls };
}

describe("readCheckpoints", () => {
  it("reads every checkpoint across pages, oldest first", async () => {
    const { chain, calls } = notary(250);
    const cps = await readCheckpoints(chain, "notary.testnet", "keeper.testnet", "accord-ops");
    expect(cps).toHaveLength(250);
    expect(cps.map((c) => c.seq)).toEqual(Array.from({ length: 250 }, (_, i) => i * 3));
    expect(cps[0]).toEqual({ log: "accord-ops", seq: 0, head: "0".repeat(64), contract: "notary.testnet", block: 100 });
    expect(calls.map((c) => c.from_seq)).toEqual([0, 298, 598]);
  });

  it("makes one more call when the last page is exactly full", async () => {
    const { chain, calls } = notary(100);
    expect(await readCheckpoints(chain, "n", "k", "l")).toHaveLength(100);
    expect(calls).toHaveLength(2);
    expect((await readCheckpoints(notary(0).chain, "n", "k", "l"))).toEqual([]);
  });
});
