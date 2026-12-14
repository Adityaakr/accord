// The receipt builder's speed (src/receiptbuild.ts): transactions and proofs from a regular RPC first and the archive
// only for what a regular node does not keep, a cap on requests in flight per source, a transaction's proofs asked
// together, and an agreement's release read once. None of it changes a receipt: every build here equals the plain
// replay of the recorded testnet answers, byte for byte.
import { describe, expect, it } from "vitest";
import { Limiter, ReceiptBuilder, RpcUnavailableError, isNotKeptHere, jcs, verifyReceipt, type AccordReceipt, type RpcCall } from "../src/index.js";
import { fixture, receiptsOf, type Fixture } from "./receiptfixtures.js";

const PROOF = "EXPERIMENTAL_light_client_proof";
const TX = "EXPERIMENTAL_tx_status";

/**
 * Answers from the recording, after `delayMs`, counting requests by method and the most transactions and proofs in
 * flight at once (with `call` the head and the views come through here too, outside the archive's cap).
 */
function recorded(f: Fixture, delayMs = 0) {
  const stats = { byMethod: new Map<string, number>(), inFlight: 0, maxInFlight: 0 };
  const call: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
    stats.byMethod.set(method, (stats.byMethod.get(method) ?? 0) + 1);
    const capped = method === TX || method === PROOF;
    if (capped) stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const key = jcs({ method, params });
      if (!(key in f.calls)) throw new Error(`not recorded: ${key.slice(0, 160)}`);
      return structuredClone(f.calls[key]) as T;
    } finally {
      if (capped) stats.inFlight--;
    }
  };
  return { call, stats };
}

async function build(b: ReceiptBuilder, f: Fixture): Promise<AccordReceipt[]> {
  const out: AccordReceipt[] = [];
  for (const tx of f.txs) out.push(...(await b.forTransaction(f.agreement, tx)));
  return out;
}

describe("Limiter", () => {
  it("runs at most max tasks at once, in the order they came, and frees a slot when a task fails", async () => {
    const l = new Limiter(2);
    let now = 0, most = 0;
    const order: number[] = [];
    const task = (i: number, fail = false) => l.run(async () => {
      now++;
      most = Math.max(most, now);
      order.push(i);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      if (fail) throw new Error(`task ${i} failed`);
      return i;
    });
    const results = await Promise.allSettled([task(0), task(1, true), task(2), task(3), task(4)]);
    expect(most).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect(l.running).toBe(0);
  });
  it("refuses a limiter with no slot", () => {
    expect(() => new Limiter(0)).toThrow(/at least one slot/);
  });
});

describe("isNotKeptHere", () => {
  it("sends a regular node's 'not kept' answers and its busy answers on to the archive", () => {
    for (const msg of [
      "Unknown transaction GfX5qKq35rvtUVkp9nBPgw3kkzDSXx6hfY2H5cb3wfHW", "Unknown transaction or receipt C7h6vti7", "UNKNOWN_BLOCK",
      "GARBAGE_COLLECTED_BLOCK", "Transaction 8meZ doesn't exist", "method is not available",
    ]) expect(isNotKeptHere(new Error(msg)), msg).toBe(true);
    expect(isNotKeptHere(new RpcUnavailableError(PROOF, true, 3, { url: "https://rpc.example", error: new Error("429") }))).toBe(true);
  });
  it("keeps every other answer: a refused proof head or a contract error is the answer", () => {
    for (const msg of ["the head is not after the outcome's block", "Smart contract panicked: ERR_NOT_BUYER", "invalid params"]) {
      expect(isNotKeptHere(new Error(msg)), msg).toBe(false);
    }
  });
});

describe("a regular RPC first, the archive for what it does not keep", () => {
  const f = fixture("a6");

  it("builds the same receipts when a regular node keeps everything, and never asks the archive", async () => {
    const plain = await receiptsOf("a6");
    const regular = recorded(f);
    const archive = recorded(f);
    const b = new ReceiptBuilder({ network: "testnet", call: archive.call, recent: regular.call, now: () => f.built_at });
    const got = await build(b, f);
    expect(got).toEqual(plain);
    expect(archive.stats.byMethod.get(TX) ?? 0).toBe(0);
    expect(archive.stats.byMethod.get(PROOF) ?? 0).toBe(0);
    expect(regular.stats.byMethod.get(TX)).toBe(f.txs.length);
  });

  it("asks the archive for each transaction or proof a regular node says it does not keep, with the same receipts", async () => {
    const plain = await receiptsOf("a6");
    const archive = recorded(f);
    let refused = 0;
    // a node past its history: it keeps the first transaction and none of its proofs, and nothing of the others
    const regular: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      const first = (params as { tx_hash?: string }).tx_hash === f.txs[0];
      if (method === PROOF || (method === TX && !first)) {
        refused++;
        throw new Error(method === PROOF ? "Unknown transaction or receipt" : `Unknown transaction ${(params as { tx_hash: string }).tx_hash}`);
      }
      return recorded(f).call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: archive.call, recent: regular, now: () => f.built_at });
    expect(await build(b, f)).toEqual(plain);
    expect(refused).toBeGreaterThan(0);
    expect(archive.stats.byMethod.get(TX)).toBe(f.txs.length - 1);
    expect(archive.stats.byMethod.get(PROOF)).toBeGreaterThan(0);
  });

  it("does not ask the archive when a regular node's answer is the answer (a refused head)", async () => {
    const archive = recorded(f);
    const regular: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      if (method === PROOF) throw new Error("the head is not after the outcome's block");
      return recorded(f).call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: archive.call, recent: regular, now: () => f.built_at });
    await expect(b.forTransaction(f.agreement, f.txs[0]!)).rejects.toThrow(/not after/);
    expect(archive.stats.byMethod.get(PROOF) ?? 0).toBe(0);
  });

  it("with URLs, asks the regular RPCs that are not also archival ones, and none when told not to", () => {
    const b = new ReceiptBuilder({ network: "testnet", rpc: "https://archive.example", readRpc: "https://rpc.example,https://archive.example/" });
    expect(b.recentUrls[0]).toBe("https://rpc.example");
    expect(b.recentUrls.some((u) => u.startsWith("https://archive.example"))).toBe(false);
    expect(new ReceiptBuilder({ network: "testnet", rpc: "https://archive.example", recent: false }).recentUrls).toEqual([]);
    // a local node is its own archive: asked once, as the archive
    expect(new ReceiptBuilder({ network: "sandbox", rpc: "http://127.0.0.1:3030", readRpc: "http://127.0.0.1:3030" }).recentUrls).toEqual([]);
  });
});

describe("the archive when the regular RPCs are only busy", () => {
  const TXH = "8meZp8cuGf4pu9HQCEA19HUntQdvz7PP1E52fiLv2dwN";
  /** Endpoints by host on a fake clock: the regular one always 429; the archive answers as `archive` says. */
  function rig(archive: () => "ok" | "limited") {
    let t = 0, slept = 0;
    const asked: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      const host = new URL(String(url)).host;
      asked.push(host);
      const refuse = host === "rpc.example" || archive() === "limited";
      return new Response(JSON.stringify(refuse ? { jsonrpc: "2.0", error: { code: -429, message: "Rate limits exceeded" } } : { jsonrpc: "2.0", result: { from: host } }), { status: refuse ? 429 : 200 });
    }) as typeof fetch;
    const clock = { fetch: fetchFn, now: () => t, sleep: async (ms: number) => { t += ms; slept += ms; } };
    const b = new ReceiptBuilder({
      network: "testnet", rpc: "https://archive.example", readRpc: "https://rpc.example", recent: "https://rpc.example",
      pacing: { recent: { ...clock, deadlineMs: 3000 }, archival: { ...clock, deadlineMs: 30_000 } },
    });
    return { b, asked, waited: () => slept };
  }

  it("answers from the archive when it can answer now", async () => {
    const { b, asked } = rig(() => "ok");
    expect(await b.txStatus(TXH, "a153.accord-v2.testnet")).toEqual({ from: "archive.example" });
    expect(asked.at(-1)).toBe("archive.example");
  });

  it("fails as busy at once, without waiting on the archive, when the archive is refusing too", async () => {
    const { b, asked, waited } = rig(() => "limited");
    const first = await b.txStatus(TXH, "a153.accord-v2.testnet").catch((x: unknown) => x);
    expect(isNotKeptHere(first) && (first as Error).name).toBe("RpcUnavailableError");
    const before = waited();
    const archiveAsks = asked.filter((h) => h === "archive.example").length;
    // the archive is paused now: the next busy request does not ask it, and does not wait for it
    await expect(b.txStatus(TXH, "a153.accord-v2.testnet")).rejects.toThrow(/unavailable/i);
    expect(asked.filter((h) => h === "archive.example")).toHaveLength(archiveAsks);
    // only the regular tier's own short wait, never the archive's half minute
    expect(waited() - before).toBeLessThanOrEqual(3000);
  });
});

describe("requests in flight", () => {
  const f = fixture("a6");

  it("asks a transaction's proofs together, never more at once than the archive's cap, with the same receipts", async () => {
    const plain = await receiptsOf("a6");
    for (const cap of [1, 2, 4]) {
      const archive = recorded(f, 5);
      const b = new ReceiptBuilder({ network: "testnet", call: archive.call, concurrency: { archival: cap }, now: () => f.built_at });
      const got = await Promise.all(f.txs.map((tx) => b.forTransaction(f.agreement, tx)));
      expect(got.flat(), `cap ${cap}`).toEqual(plain);
      expect(archive.stats.maxInFlight, `cap ${cap}`).toBeLessThanOrEqual(cap);
    }
    // with room for them, the proofs of one transaction are in flight together
    const wide = recorded(f, 5);
    const b = new ReceiptBuilder({ network: "testnet", call: wide.call, concurrency: { archival: 8 }, now: () => f.built_at });
    await Promise.all(f.txs.map((tx) => b.forTransaction(f.agreement, tx)));
    expect(wide.stats.maxInFlight).toBeGreaterThan(1);
  });

  it("caps the regular RPCs on their own", async () => {
    const archive = recorded(f, 2);
    const regular = recorded(f, 5);
    const b = new ReceiptBuilder({ network: "testnet", call: archive.call, recent: regular.call, concurrency: { archival: 1, recent: 3 }, now: () => f.built_at });
    await Promise.all(f.txs.map((tx) => b.forTransaction(f.agreement, tx)));
    expect(regular.stats.maxInFlight).toBeLessThanOrEqual(3);
    expect(regular.stats.maxInFlight).toBeGreaterThan(1);
  });
});

describe("a failed proof stops the build's other proofs", () => {
  it("sends no further proof once one has failed", async () => {
    const f = fixture("a6");
    // the transaction whose receipts need the most proofs
    const counts = await Promise.all(f.txs.map(async (tx) => {
      const r = recorded(f);
      await new ReceiptBuilder({ network: "testnet", call: r.call, now: () => f.built_at }).forTransaction(f.agreement, tx);
      return r.stats.byMethod.get(PROOF) ?? 0;
    }));
    const most = Math.max(...counts);
    expect(most).toBeGreaterThan(1);
    const tx = f.txs[counts.indexOf(most)]!;
    const { call } = recorded(f, 2);
    const asked: string[] = [];
    const failing: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      if (method === PROOF) {
        asked.push(jcs(params));
        if (asked.length === 1) throw new RpcUnavailableError(method, true, 1, { url: "https://archive.example", error: new Error("429") });
      }
      return call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: failing, concurrency: { archival: 1 }, now: () => f.built_at });
    await expect(b.forTransaction(f.agreement, tx)).rejects.toThrow(/unavailable/i);
    expect(asked).toHaveLength(1);
  });
});

describe("an agreement's release is read once", () => {
  it("reads get_agreement and the factory's release once for all of a recording's transactions", async () => {
    const f = fixture("a6");
    const views: string[] = [];
    const { call } = recorded(f);
    const counting: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      if (method === "query") views.push((params as { method_name: string }).method_name);
      return call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: counting, now: () => f.built_at });
    const got = await build(b, f);
    expect(got.every((r) => verifyReceipt(r).ok)).toBe(true);
    expect(f.txs.length).toBeGreaterThan(1);
    expect(views.filter((m) => m === "get_agreement")).toHaveLength(1);
    expect(views.filter((m) => m === "release")).toHaveLength(1);
  });

  it("reads it again after a failed read, rather than keeping the failure", async () => {
    const f = fixture("a6");
    let fail = true, agreements = 0;
    const { call } = recorded(f);
    const flaky: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      if (method === "query" && (params as { method_name: string }).method_name === "get_agreement") {
        agreements++;
        if (fail) { fail = false; throw new Error("Smart contract panicked: try again"); }
      }
      return call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: flaky, now: () => f.built_at });
    await expect(b.forTransaction(f.agreement, f.txs[0]!)).rejects.toThrow(/try again/);
    expect((await b.forTransaction(f.agreement, f.txs[0]!)).length).toBeGreaterThan(0);
    expect(agreements).toBe(2);
  });
});

describe("a busy RPC never yields a receipt without its job output", () => {
  it("fails the build when the job output's view is refused as busy, and builds it whole once the RPC answers", async () => {
    const f = fixture("a6");
    const plain = await receiptsOf("a6");
    const withJob = plain.findIndex((r) => r.record.job);
    expect(withJob).toBeGreaterThanOrEqual(0);
    const tx = plain[withJob]!.record.chain.tx_hash;
    let busy = true;
    const { call } = recorded(f);
    const flaky: RpcCall = async <T,>(method: string, params: object): Promise<T> => {
      const m = (params as { method_name?: string }).method_name;
      if (busy && method === "query" && (m === "get_sealed_output" || m === "get_recipients" || m === "get_observations")) {
        throw new RpcUnavailableError(method, true, 1, { url: "https://rpc.example", error: new Error("429") });
      }
      return call<T>(method, params);
    };
    const b = new ReceiptBuilder({ network: "testnet", call: flaky, now: () => f.built_at });
    await expect(b.forTransaction(f.agreement, tx)).rejects.toThrow(/unavailable/i);
    busy = false;
    const again = await b.forTransaction(f.agreement, tx);
    expect(again).toEqual(plain.filter((r) => r.record.chain.tx_hash === tx));
  });
});
