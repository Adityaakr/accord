// The `release` check with OutLayer's own verifier, for Node only (`@accord/sdk/node`: it spawns a process, so it is
// kept out of the main entry the browser bundles).
//
// The factory stores each job's `pubkey_task_id`, which is the OutLayer *request* id on chain (13987 for release 4's
// Sealed Table), not OutLayer's internal task id (28880): `outlayer-verify job 13987` would check someone else's run.
// So the record is looked up by request (`lookupReleaseRecord`, public, no key), its build and caller are compared
// with the release, and then `outlayer-verify job <task_id>` proves the TDX quote, the approved measurement and the
// binding (https://github.com/out-layer/outlayer-verify; exit 0 proven, 1 a layer failed, 2 unproven). Without the
// tool (OUTLAYER_VERIFY_BIN, else PATH), or when it runs past the timeout, the check stays `not checked`: nothing is
// assumed. The CLI, the app's /api/verify and the MCP server all use this, so they print the same release line.
//
// A worker build OutLayer has since taken off its approved list (DECISIONS.md section 38): the tool reads the list as
// it is now, so a run that was approved when it ran fails its identity layer once the operator moves to a new worker
// image, while the Intel quote, the binding, the input and the output still verify. That alone is `not checked`, never
// `fail`. Any other failed layer fails the check.
//
// Old runs whose payloads OutLayer no longer returns (13 Dec 2026): when `outlayer-verify` cannot read a run's input
// and output on chain (the archival RPC rate-limits it) it falls back to OutLayer's API copy, which for runs of
// releases 3 to 6 now carries no payloads, so its JSON has no `input` or `output` layer at all. A layer that is
// absent was not checked: the detail says which were not returned, and the verdict stays `not checked`. It is never
// read as a pass, and never as a failure either, since nothing was compared.

import { spawn } from "node:child_process";
import { fetchAttestationRecord, lookupReleaseRecord, recordOnlyDetail, type AttestationRecord } from "./release.js";
import type { ReleaseJob, ReleaseProof } from "./verify.js";

export interface RunResult { code: number | null; stdout: string; stderr: string; missing: boolean; timedOut?: boolean }

export interface ReleaseProofDeps {
  fetchRecord(api: string, requestId: number): Promise<AttestationRecord | null>;
  run(bin: string, args: string[]): Promise<RunResult>;
  bin: string;
  api?: string;
  /** Pause before the one retry of an unproven run (exit 2); 0 in tests. */
  retryDelayMs?: number;
}

/** One layer of `outlayer-verify --json`: `pass`, `fail` or `unproven`, with a detail or the reason it failed. */
interface Layer { verdict?: string; detail?: string; reason?: string }

/** The parts of `outlayer-verify --json` read here. */
export interface VerifyJson {
  authenticity?: Layer;
  identity?: Layer;
  binding?: Layer;
  input?: Layer;
  output?: Layer;
  measurements?: Record<string, string>;
}

const LAYERS = ["authenticity", "identity", "binding", "input", "output"] as const;

function parseVerifyJson(text: string): VerifyJson | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as VerifyJson) : null;
  } catch {
    return null;
  }
}

/** The layers that failed, as `identity (reason)`, for the detail. */
function failedLayers(v: VerifyJson): string {
  return LAYERS.filter((l) => v[l]?.verdict === "fail").map((l) => `${l}${v[l]?.reason ? ` (${v[l]!.reason})` : ""}`).join(", ");
}

/**
 * Every layer passed except identity, and identity failed only because the worker's measurements are not on the
 * approved list now: the run is a genuine, bound TDX execution of a worker build the operator has since de-listed.
 */
export function delistedOnly(v: VerifyJson): boolean {
  return v.identity?.verdict === "fail"
    && /not in the approved list/i.test(v.identity.reason ?? "")
    && v.authenticity?.verdict === "pass" && v.binding?.verdict === "pass"
    // input and output: passed, or not returned at all (OutLayer's copy of an old run), never failed or unproven
    && PAYLOAD_LAYERS.every((l) => v[l] === undefined || v[l] === null || v[l]?.verdict === "pass")
    && !!v.measurements && Object.keys(v.measurements).length > 0;
}

const PAYLOAD_LAYERS = ["input", "output"] as const;

/** The payload layers `outlayer-verify` did not return, e.g. `["input", "output"]` for an old run's API copy. */
export function missingLayers(v: VerifyJson): string[] {
  return PAYLOAD_LAYERS.filter((l) => v[l] === undefined || v[l] === null);
}

/** What a de-listed run's detail says was proven: only the layers that were returned and passed. */
function delistedDetail(v: VerifyJson): string {
  const missing = missingLayers(v);
  if (!missing.length) return "worker build no longer approved; quote valid (identity failed only on OutLayer's current approved list; quote, binding, input and output pass)";
  const passed = ["quote", "binding", ...PAYLOAD_LAYERS.filter((l) => !missing.includes(l))];
  return `worker build no longer approved; quote valid (identity failed only on OutLayer's current approved list; ${passed.join(", ").replace(/, ([^,]*)$/, " and $1")} pass; ${missing.join(" and ")} not returned by OutLayer for this run, so not checked)`;
}

/** The release proof for one job; pure over `fetchRecord` and `run` so it is tested without the tool. */
export function releaseProof(d: ReleaseProofDeps): ReleaseProof {
  return async (j: ReleaseJob) => {
    const found = await lookupReleaseRecord(j, { fetchRecord: d.fetchRecord, api: d.api });
    if (found.status !== "match") return found;
    const { record: rec, api } = found;
    if (!Number.isSafeInteger(rec.task_id) || rec.task_id < 0) return { status: "not_checked", detail: "attestation record has no task id" };
    const args = ["job", String(rec.task_id), "--network", j.network, "--api", api, "--json", "--no-color"];
    let r = await d.run(d.bin, args);
    // exit 2 is "unproven", often one fetch from OutLayer's API that came back incomplete: ask once more
    if (r.code === 2 && !r.missing && !r.timedOut) {
      if (d.retryDelayMs) await new Promise((ok) => setTimeout(ok, d.retryDelayMs));
      r = await d.run(d.bin, args);
    }
    const json = parseVerifyJson(r.stdout.trim());
    const said = (json && failedLayers(json) ? `failed: ${failedLayers(json)}` : "")
      || ((json ? "" : r.stdout.trim()) || r.stderr.trim()).split("\n").filter(Boolean).pop() || "";
    if (r.missing) return { status: "not_checked", detail: recordOnlyDetail(rec, j) };
    if (r.timedOut) return { status: "not_checked", detail: `= task ${rec.task_id} · wasm ${j.wasmHash.slice(0, 8)}… and caller match · outlayer-verify timed out` };
    if (r.code === 0) {
      const missing = json ? missingLayers(json) : PAYLOAD_LAYERS;
      if (missing.length) {
        return { status: "not_checked", detail: `= task ${rec.task_id} · wasm ${j.wasmHash.slice(0, 8)}… · outlayer-verify exit 0, but ${json ? `${missing.join(" and ")} not returned by OutLayer for this run, so not checked` : "its JSON did not parse, so no layer was read"}` };
      }
      return { status: "ok", detail: `= task ${rec.task_id} · wasm ${j.wasmHash.slice(0, 8)}… · outlayer-verify proven` };
    }
    if (r.code === 1 && json && delistedOnly(json)) {
      return {
        status: "not_checked",
        settled: true,
        detail: `= task ${rec.task_id} · wasm ${j.wasmHash.slice(0, 8)}… · ${delistedDetail(json)}`,
      };
    }
    if (r.code === 1) return { status: "fail", detail: `= task ${rec.task_id} · outlayer-verify: a layer failed${said ? ` (${said})` : ""}` };
    return { status: "not_checked", detail: `= task ${rec.task_id} · outlayer-verify: unproven (exit ${r.code ?? "signal"})${said ? ` (${said})` : ""}` };
  };
}

/** Runs `bin` with `args`, killed after `timeoutMs`. A missing binary is `missing`, never a throw. */
export function runBinary(bin: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    // our own timer, unref'd: spawn's `timeout` option keeps the process alive when the binary is missing
    const timer = setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, timeoutMs);
    timer.unref();
    p.stdout?.on("data", (b: Buffer) => { if (stdout.length < 64_000) stdout += b.toString(); });
    p.stderr?.on("data", (b: Buffer) => { if (stderr.length < 64_000) stderr += b.toString(); });
    p.on("error", (e: NodeJS.ErrnoException) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: e.message, missing: e.code === "ENOENT" }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, missing: false, timedOut }); });
  });
}

/**
 * The real proof: the public record API and the `outlayer-verify` binary (OUTLAYER_VERIFY_BIN, else PATH), each run
 * bounded by `timeoutMs` (OUTLAYER_VERIFY_TIMEOUT_MS when set).
 */
export function outlayerVerifyProof(env: Record<string, string | undefined>, o: { timeoutMs?: number } = {}): ReleaseProof {
  const timeoutMs = Number(env.OUTLAYER_VERIFY_TIMEOUT_MS) > 0 ? Number(env.OUTLAYER_VERIFY_TIMEOUT_MS) : (o.timeoutMs ?? 180_000);
  return releaseProof({
    fetchRecord: (api, id) => fetchAttestationRecord(api, id),
    run: (bin, args) => runBinary(bin, args, timeoutMs),
    bin: env.OUTLAYER_VERIFY_BIN || "outlayer-verify",
    api: env.OUTLAYER_API_URL || undefined,
    retryDelayMs: 2000,
  });
}

export interface CacheOptions {
  /** How long a settled verdict (`ok` or `fail`) is kept. A job's pubkey run never changes, so hours are safe. */
  ttlMs?: number;
  /** How long a `not_checked` verdict (tool missing, timed out, record unreachable) is kept before trying again. */
  retryMs?: number;
  /** At most this many jobs are kept; the oldest is dropped first. */
  max?: number;
  now?: () => number;
}

/**
 * Wraps a release proof with an in-memory cache keyed by the job (network, factory, request id, wasm). Every
 * agreement of one release shares the same three job runs, so a handful of entries covers every agreement, and
 * concurrent calls for one job share a single run: the endpoint stays fast and repeated calls never spawn more.
 */
export function cachedReleaseProof(proof: ReleaseProof, o: CacheOptions = {}): ReleaseProof {
  const ttl = o.ttlMs ?? 6 * 3600_000;
  const retry = o.retryMs ?? 60_000;
  const max = o.max ?? 256;
  const now = o.now ?? Date.now;
  const cache = new Map<string, { at: number; keep: number; p: ReturnType<ReleaseProof> }>();
  return (j) => {
    const key = `${j.network}|${j.factory}|${j.job}|${j.requestId}|${j.wasmHash}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < hit.keep) return hit.p;
    const entry = { at: now(), keep: Number.POSITIVE_INFINITY, p: proof(j) };
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > max) cache.delete(cache.keys().next().value!);
    entry.p.then(
      (r) => { entry.at = now(); entry.keep = r.status === "not_checked" && !r.settled ? retry : ttl; },
      () => { if (cache.get(key) === entry) cache.delete(key); },
    );
    return entry.p;
  };
}

export { quoteProof, checkInstance, judgeInstances, type InstanceCheck } from "./model-node.js";
export { checkEvidence, evidenceProof, fetchEvidence, EVIDENCE_STORE, type EvidenceResult } from "./evidence-node.js";
