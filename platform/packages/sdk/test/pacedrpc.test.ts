// PacedRpc (src/pacedrpc.ts): an endpoint that answers 429 is paused for every request rather than asked again by
// each, requests go round the endpoints that are not paused, an endpoint without a method is not asked for it again,
// a "not kept here" answer moves the request to the next endpoint, any other answer is thrown at once, and a request
// that cannot be served by its deadline fails as busy. Stand-in endpoints and a fake clock: no network.
import { describe, expect, it } from "vitest";
import { PacedRpc, RpcAnswerError, isRpcBusy, isNotKeptHere } from "../src/index.js";

type Reply = { status?: number; body: unknown } | "throw";
type Handler = (host: string, method: string) => Reply;

/** Endpoints answered by `handler`, on a clock that only moves when a request sleeps. */
function rig(handler: Handler) {
  let t = 0;
  const log: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(url)).host;
    const method = (JSON.parse(String(init!.body)) as { method: string }).method;
    log.push(`${t} ${host} ${method}`);
    const r = handler(host, method);
    if (r === "throw") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, log, now: () => t, sleep: async (ms: number) => { t += ms; } };
}
const ok = (result: unknown): Reply => ({ body: { jsonrpc: "2.0", id: 1, result } });
const limited: Reply = { status: 429, body: { jsonrpc: "2.0", error: { code: -429, message: "Rate limits exceeded. For higher rate limits get a subscription" } } };
const noMethod: Reply = { status: 400, body: { id: 1, jsonrpc: "2.0", error: { message: "method is not available", code: -32601 } } };
const unknownTx: Reply = { body: { jsonrpc: "2.0", error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION", info: { requested_transaction_hash: "8meZ" } }, code: -32000, message: "Server error" } } };
const A = "https://a.example", B = "https://b.example", C = "https://c.example";

describe("PacedRpc", () => {
  it("answers from the first endpoint and goes round the endpoints for the next requests", async () => {
    const r = rig(() => ok(7));
    const p = new PacedRpc([A, B], { fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    expect(await p.call("block", {})).toBe(7);
    expect(await p.call("block", {})).toBe(7);
    expect(r.log).toEqual(["0 a.example block", "0 b.example block"]);
  });

  it("pauses an endpoint that answers 429 for every request, doubling, and clears it when it answers", async () => {
    let refuse = 3;
    const r = rig((host) => (host === "a.example" && refuse-- > 0 ? limited : ok(host)));
    const p = new PacedRpc([A], { pauseMs: 100, maxPauseMs: 250, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    expect(await p.call("block", {})).toBe("a.example");
    // asked at 0, paused 100, asked, paused 200, asked, paused 250 (the cap), asked
    expect(r.log).toEqual(["0 a.example block", "100 a.example block", "300 a.example block", "550 a.example block"]);
    expect(p.state()[0]!.pausedForMs).toBe(0);
  });

  it("sends requests to the endpoint that is not paused while another is", async () => {
    const r = rig((host) => (host === "a.example" ? limited : ok(host)));
    const p = new PacedRpc([A, B], { pauseMs: 1000, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    for (let i = 0; i < 4; i++) expect(await p.call("block", {})).toBe("b.example");
    // a.example was asked once, then left alone while paused
    expect(r.log.filter((l) => l.includes("a.example"))).toHaveLength(1);
  });

  it("waits, when told to, for a paused endpoint that may keep what another said it does not", async () => {
    let refused = false;
    const r = rig((host) => {
      if (host === "a.example") return unknownTx;
      if (!refused) { refused = true; return limited; }
      return ok("kept");
    });
    const p = new PacedRpc([B, A], { pauseMs: 1000, deadlineMs: 8000, waitForPausedAfterNotKept: true, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    expect(await p.call("EXPERIMENTAL_tx_status", {})).toBe("kept");
    expect(r.log).toEqual(["0 b.example EXPERIMENTAL_tx_status", "0 a.example EXPERIMENTAL_tx_status", "1000 b.example EXPERIMENTAL_tx_status"]);
  });

  it("throws the 'not kept' answer, never busy, when the paused endpoint does not resume before the deadline", async () => {
    const r = rig((host) => (host === "a.example" ? unknownTx : limited));
    const p = new PacedRpc([B, A], { pauseMs: 1000, deadlineMs: 500, waitForPausedAfterNotKept: true, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    const e = await p.call("EXPERIMENTAL_tx_status", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcAnswerError);
    expect((e as RpcAnswerError).cause_name).toBe("UNKNOWN_TRANSACTION");
  });

  it("throws a 'not kept' answer at once, by default (the archive), rather than waiting on an endpoint that keeps refusing", async () => {
    for (const urls of [[A, B], [B, A]]) {
      const r = rig((host) => (host === "a.example" ? unknownTx : limited));
      const p = new PacedRpc(urls, { pauseMs: 1000, deadlineMs: 30_000, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
      const e = await p.call("EXPERIMENTAL_tx_status", {}).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RpcAnswerError);
      expect((e as RpcAnswerError).cause_name).toBe("UNKNOWN_TRANSACTION");
      expect(r.now()).toBe(0);
      // a second request does not wait for the paused endpoint either
      await expect(p.call("EXPERIMENTAL_tx_status", {})).rejects.toBeInstanceOf(RpcAnswerError);
      expect(r.now()).toBe(0);
    }
  });

  it("does not ask an endpoint again for a method it does not serve, and still asks it for others", async () => {
    const r = rig((host, method) => (host === "c.example" && method === "EXPERIMENTAL_light_client_proof" ? noMethod : ok(host)));
    const p = new PacedRpc([C, A], { fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    for (let i = 0; i < 3; i++) expect(await p.call("EXPERIMENTAL_light_client_proof", {})).toBe("a.example");
    expect(r.log.filter((l) => l.includes("c.example"))).toEqual(["0 c.example EXPERIMENTAL_light_client_proof"]);
    expect(p.state()[0]!.lacks).toEqual(["EXPERIMENTAL_light_client_proof"]);
    expect(await p.call("EXPERIMENTAL_tx_status", {})).toBeTruthy();
    expect(r.log.some((l) => l.endsWith("c.example EXPERIMENTAL_tx_status"))).toBe(true);
  });

  it("moves a 'not kept here' answer to the next endpoint, and throws it when every endpoint says so", async () => {
    const r = rig((host) => (host === "a.example" ? unknownTx : ok(host)));
    const p = new PacedRpc([A, B], { fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    expect(await p.call("EXPERIMENTAL_tx_status", {})).toBe("b.example");
    const none = new PacedRpc([A], { fetch: rig(() => unknownTx).fetchFn });
    const e = await none.call("EXPERIMENTAL_tx_status", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcAnswerError);
    expect((e as Error).message).toMatch(/^UNKNOWN_TRANSACTION /);
    expect(isNotKeptHere(e)).toBe(true);
    expect(isRpcBusy(e)).toBe(false);
  });

  it("throws any other answer at once, never sending it again", async () => {
    const r = rig(() => ({ body: { jsonrpc: "2.0", error: { name: "HANDLER_ERROR", cause: { name: "INVALID_ARGUMENT" }, code: -32000, message: "the head is not after the outcome's block" } } }));
    const p = new PacedRpc([A, B], { fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    await expect(p.call("EXPERIMENTAL_light_client_proof", {})).rejects.toThrow(/INVALID_ARGUMENT.*not after/);
    expect(r.log).toHaveLength(1);
  });

  it("fails as busy (RpcUnavailableError, rate-limited) once its deadline passes, with no endpoint answering", async () => {
    const r = rig(() => limited);
    const p = new PacedRpc([A, B], { pauseMs: 1000, maxPauseMs: 4000, deadlineMs: 5000, fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    const e = await p.call("block", {}).catch((x: unknown) => x);
    expect(isRpcBusy(e)).toBe(true);
    expect((e as { rateLimited: boolean }).rateLimited).toBe(true);
    expect(r.now()).toBeLessThanOrEqual(5000);
    // a refused attempt per pause, not a burst of them
    expect(r.log.length).toBeLessThanOrEqual(6);
  });

  it("with a zero deadline asks only an endpoint that is not paused, once, and never waits", async () => {
    const r = rig(() => limited);
    let slept = 0;
    const p = new PacedRpc([A], { pauseMs: 1000, fetch: r.fetchFn, now: r.now, sleep: async (ms) => { slept += ms; await r.sleep(ms); } });
    expect(isRpcBusy(await p.call("block", {}, { deadlineMs: 0 }).catch((x: unknown) => x))).toBe(true);
    expect(r.log).toHaveLength(1);
    // paused now: refused at once, with no request and no wait
    expect(isRpcBusy(await p.call("block", {}, { deadlineMs: 0 }).catch((x: unknown) => x))).toBe(true);
    expect(r.log).toHaveLength(1);
    expect(slept).toBe(0);
  });

  it("treats a network failure or a gateway error as the endpoint failing, and an endpoint that serves no method as busy", async () => {
    let n = 0;
    const r = rig((host) => (host === "a.example" && n++ === 0 ? "throw" : host === "a.example" ? { status: 502, body: "<html>Bad Gateway</html>" } : ok(host)));
    const p = new PacedRpc([A, B], { fetch: r.fetchFn, now: r.now, sleep: r.sleep });
    expect(await p.call("block", {})).toBe("b.example");
    const none = new PacedRpc([C], { fetch: rig(() => noMethod).fetchFn });
    expect(isRpcBusy(await none.call("EXPERIMENTAL_light_client_proof", {}).catch((x: unknown) => x))).toBe(true);
  });
});
