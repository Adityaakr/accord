// A JSON-RPC client for endpoints that rate-limit keyless callers, used by the receipt builder for transactions and
// light-client proofs. RotatingRpcProvider (chain.ts) retries each request on every endpoint, round after round: many
// requests at once against a limited endpoint then send several refused attempts each, and those keep the endpoint's
// allowance empty (measured on FastNEAR, 14 Dec 2026: about 4 refused attempts per answered one). Here an endpoint
// that answers 429 (or fails as a transport) is paused for every request, its pause doubling while it keeps refusing
// and cleared by its next answer; requests go round the endpoints that are not paused and wait for the first to
// resume, until a deadline. An endpoint that does not serve a method (dRPC has no light-client proofs) is not asked
// for it again. An answer that the endpoint does not keep what was asked (a regular node keeps a day or two of
// history, each a different span) sends the request to the next endpoint that is not paused, and is thrown when
// none is left to ask now (with `waitForPausedAfterNotKept`, when none is left to ask by the deadline): a busy
// endpoint never turns it into a failure as busy.
// Any other error is the request's answer and is thrown at once, named by nearcore's cause, never sent again.
// Browser-safe (fetch only).

import { RpcUnavailableError, rpcHost } from "./chain.js";

export interface PacedRpcOptions {
  /** First pause of an endpoint that refused (ms, default 1000); doubled while it keeps refusing. */
  pauseMs?: number;
  /** Longest pause (ms, default 8000). */
  maxPauseMs?: number;
  /** How long one request may wait for an endpoint before it fails as busy (ms, default 10000). */
  deadlineMs?: number;
  /**
   * After an endpoint said it does not keep what was asked, still wait (within the deadline) for a paused endpoint
   * that may keep it (default false: the answer is thrown at once). On for nodes that each keep a different span.
   */
  waitForPausedAfterNotKept?: boolean;
  /** One attempt's timeout (ms, default 20000). */
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** An answer that is the request's own: thrown to the caller as is. */
export class RpcAnswerError extends Error {
  constructor(readonly cause_name: string, message: string, readonly data?: unknown) {
    super(message);
    this.name = cause_name || "RpcAnswerError";
  }
}

type RpcBody = { result?: unknown; error?: { name?: string; code?: number; message?: string; data?: unknown; cause?: { name?: string; info?: unknown } } };
type Attempt = { ok: true; result: unknown } | { ok: false; kind: "busy" | "transport" | "no-method" | "answer"; error: Error };

const RATE = /rate.?limit|too many requests|-429\b|deprecated/i;
/** Answers that mean this node does not keep what was asked (another may). */
export const NOT_KEPT = /unknown[_ ]?(transaction|receipt|block|chunk)|garbage[_ ]?collected|not[_ ]synced|doesn't exist|does not exist/i;
const NO_METHOD = /method (is )?not (available|found|supported)|unknown method|-32601\b/i;

interface Endpoint { url: string; pausedUntil: number; pause: number; lacks: Set<string> }

export class PacedRpc {
  readonly urls: string[];
  private readonly endpoints: Endpoint[];
  private readonly o: Required<Omit<PacedRpcOptions, "fetch" | "now" | "sleep">>;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private turn = 0;
  private id = 0;

  constructor(urls: string[], o: PacedRpcOptions = {}) {
    if (!urls.length) throw new Error("PacedRpc needs at least one URL");
    this.urls = urls;
    this.endpoints = urls.map((url) => ({ url, pausedUntil: 0, pause: 0, lacks: new Set<string>() }));
    this.o = { pauseMs: 1000, maxPauseMs: 8000, deadlineMs: 10_000, timeoutMs: 20_000, waitForPausedAfterNotKept: false, ...o };
    this.fetchFn = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The endpoint to ask next for `method`: round the ones not paused; else the one that resumes first. */
  private pick(method: string, skip: Set<Endpoint>): Endpoint | null {
    const able = this.endpoints.filter((e) => !e.lacks.has(method) && !skip.has(e));
    if (!able.length) return null;
    const t = this.now();
    const ready = able.filter((e) => e.pausedUntil <= t);
    if (ready.length) return ready[this.turn++ % ready.length]!;
    return able.reduce((a, b) => (b.pausedUntil < a.pausedUntil ? b : a));
  }

  private async once(e: Endpoint, method: string, params: object): Promise<Attempt> {
    let res: Response;
    try {
      res = await this.fetchFn(e.url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `accord-${++this.id}`, method, params }),
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (err) {
      return { ok: false, kind: "transport", error: err instanceof Error ? err : new Error(String(err)) };
    }
    const text = await res.text().catch(() => "");
    let body: RpcBody | null = null;
    try {
      body = JSON.parse(text) as RpcBody | null;
    } catch {
      body = null;
    }
    if (body && "result" in body && !body.error) return { ok: true, result: body.result };
    const err = body?.error;
    const said = `${err?.cause?.name ?? ""} ${err?.name ?? ""} ${err?.code ?? ""} ${err?.message ?? ""} ${typeof err?.data === "string" ? err.data : ""}`;
    if (res.status === 429 || RATE.test(said) || (!err && RATE.test(text))) return { ok: false, kind: "busy", error: new Error(`HTTP ${res.status} ${(err?.message ?? text).slice(0, 200)}`) };
    if (err && NO_METHOD.test(said)) return { ok: false, kind: "no-method", error: new Error(`${method} is not served: ${(err.message ?? "").slice(0, 200)}`) };
    if (!err || res.status >= 500) return { ok: false, kind: "transport", error: new Error(`HTTP ${res.status} ${text.slice(0, 200)}`) };
    const name = err.cause?.name ?? err.name ?? "";
    const info = err.cause?.info ? ` ${JSON.stringify(err.cause.info)}` : "";
    const data = typeof err.data === "string" ? `: ${err.data}` : "";
    return { ok: false, kind: "answer", error: new RpcAnswerError(name, `${name || "RPC error"}${info} ${err.message ?? ""}${data}`.replace(/\s+/g, " ").trim(), err.data) };
  }

  /**
   * One request: the first answer from an endpoint that serves the method; RpcUnavailableError past the deadline
   * (`deadlineMs` here overrides the client's: `0` asks an endpoint only if one is not paused, and only once).
   */
  async call<T>(method: string, params: object, o: { deadlineMs?: number } = {}): Promise<T> {
    const deadline = this.now() + (o.deadlineMs ?? this.o.deadlineMs);
    let attempts = 0;
    let rateLimited = false;
    let last: { url: string; error: unknown } | undefined;
    const notKept = new Set<Endpoint>();
    let notKeptError: Error | null = null;
    for (;;) {
      const e = this.pick(method, notKept);
      if (!e) {
        if (notKeptError) throw notKeptError;
        throw new RpcUnavailableError(method, rateLimited, attempts, last ?? { url: this.urls[0]!, error: new Error(`no endpoint serves ${method}`) }, this.urls);
      }
      const wait = e.pausedUntil - this.now();
      if (wait > 0) {
        if (notKeptError && (!this.o.waitForPausedAfterNotKept || this.now() + wait > deadline)) throw notKeptError;
        if (this.now() + wait > deadline) throw new RpcUnavailableError(method, rateLimited, attempts, last ?? { url: e.url, error: new Error("paused") }, this.urls);
        await this.sleep(wait);
        continue;
      }
      attempts++;
      const a = await this.once(e, method, params);
      if (a.ok) {
        e.pause = 0;
        return a.result as T;
      }
      last = { url: e.url, error: a.error };
      if (a.kind === "answer") {
        if (!NOT_KEPT.test(a.error.message)) throw a.error;
        e.pause = 0;
        notKept.add(e);
        notKeptError = a.error;
        continue;
      }
      if (a.kind === "no-method") {
        e.lacks.add(method);
        continue;
      }
      if (a.kind === "busy") rateLimited = true;
      e.pause = e.pause ? Math.min(this.o.maxPauseMs, e.pause * 2) : this.o.pauseMs;
      e.pausedUntil = Math.max(e.pausedUntil, this.now() + e.pause);
      if (this.now() >= deadline) throw notKeptError ?? new RpcUnavailableError(method, rateLimited, attempts, last, this.urls);
    }
  }

  /** For tests and logs: each endpoint's host, pause and the methods it does not serve. */
  state(): { host: string; pausedForMs: number; lacks: string[] }[] {
    const t = this.now();
    return this.endpoints.map((e) => ({ host: rpcHost(e.url), pausedForMs: Math.max(0, e.pausedUntil - t), lacks: [...e.lacks] }));
  }
}
