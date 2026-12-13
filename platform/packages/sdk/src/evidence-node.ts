// Release 8's evidence file (`accord.evidence.v1`, jobs/sealed-table/src/evidence.rs), checked offline, for Node only
// (`@accord/sdk/node`). A negotiation's signed output binds `model.evidence_sha256`; the file holds what the Sealed
// Table's attestation checks read: NEAR AI's report (exact bytes), the Intel collateral each TDX quote verified with
// and NVIDIA's answer for each model instance with the published key that signed it. This runs the same checks
// again, at the run's own time, with nothing fetched but the file itself:
//
//   the bytes hash to `model.evidence_sha256`, and the file names this run (agreement, request nonce, attestation
//   nonce, model, report sha256);
//   gateway and every model instance: the TDX quote verifies against the kept collateral at the run's time (Intel
//   signs the collateral, so where it comes from does not matter), TCB accepted, not debug, `report_data` binds the
//   signer and the nonce, `MRCONFIGID` matches `app_compose`, the event log replays to RTMR3 (model-node.ts);
//   every model instance: its GPU evidence carries the nonce, and NVIDIA's token for it verifies (ES384) under the
//   kept key, names NVIDIA as issuer, the run's nonce, a validity window around the run's time and an accepted
//   overall result;
//   the run's model responses recover to signing keys verified here;
//   the ML-DSA-65 key in the file is the one the output names, and `sig_pq` verifies under it.
//
// The limits, said where the result is shown: the kept NVIDIA key is the one the enclave read from NVIDIA's
// published set at the run's time; its x5c chain is not walked to NVIDIA's root here. And the run's time is the one
// the signed output's enclave recorded.

import { createHash, type JsonWebKey } from "node:crypto";
import { verify as verifyQuote, type Collateral } from "@phala/dcap-qvl";
import { checkInstance, judgeInstances, parseJwt, verifyEs384, type GpuVerifier, type QuoteVerifier } from "./model-node.js";
import { pinnedPqKey, pqKeySha256, verifyPq } from "./pq.js";
import { runSigners } from "./verify.js";

/** Where the Sealed Table posts evidence files (evidence.rs EVIDENCE_STORE); GET `<store>/<sha256>` serves them. */
export const EVIDENCE_STORE = "https://useaccord.tech/app/api/evidence";
export const NRAS_ISSUER = "https://nras.attestation.nvidia.com";
/** The clock skew allowed around a token's window, as the job allows (attest.rs NRAS_SKEW_SECS). */
const SKEW_SECS = 300;

type Json = Record<string, unknown>;
const sha256Hex = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const short = (s: string, n = 8) => `${s.slice(0, n)}…`;

export interface EvidenceResult {
  /** ok: every check passed; fail: one failed; not_checked: no file to check (not stored, the store unreachable, or it served other bytes). */
  status: "ok" | "fail" | "not_checked";
  detail: string;
  /** The model signing keys whose instances verified here (lowercase). */
  signers: string[];
}

/**
 * The file's bytes from a store, or why there are none. The store is untrusted: bytes that do not hash to `sha256` are
 * not that run's evidence, so they are `missing` (the check falls back), never a failed check.
 */
export async function fetchEvidence(sha256: string, o: { store?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{ bytes: Uint8Array } | { missing: string }> {
  const url = `${o.store ?? EVIDENCE_STORE}/${sha256}`;
  try {
    const res = await (o.fetch ?? fetch)(url, { signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
    if (res.status === 404) return { missing: `the evidence store has no file ${short(sha256, 12)}` };
    if (!res.ok) return { missing: `the evidence store answered HTTP ${res.status}` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    const got = sha256Hex(bytes);
    if (got !== sha256) return { missing: `the evidence store served bytes that are not this run's evidence (sha256 ${short(got)}, not ${short(sha256)})` };
    return { bytes };
  } catch (e) {
    return { missing: `the evidence store is unreachable: ${(e as Error).message}` };
  }
}

/** The quote verifier for a file: each kept collateral, at the run's time; Intel's signatures make them trustworthy. */
export function keptQuoteVerifier(collateral: Collateral[], atSecs: number): QuoteVerifier {
  return async (quote) => {
    let last: unknown = new Error("no collateral kept");
    for (const c of collateral) {
      try {
        return verifyQuote(quote, c, atSecs) as unknown as { status: string; report: unknown };
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  };
}

/** NVIDIA's kept answer for one instance: its overall token, under the kept key, for this nonce at the run's time. */
export function keptGpuVerifier(entry: Json | undefined, signingAddress: string, nonce: string, atSecs: number): GpuVerifier {
  return async () => {
    if (!entry) return { accepted: false, why: "the evidence file keeps no NVIDIA answer for this instance" };
    if (String(entry.signing_address ?? "").toLowerCase() !== signingAddress) return { accepted: false, why: "the kept NVIDIA answer names another signing key" };
    const first = Array.isArray(entry.answer) ? (entry.answer[0] as unknown) : undefined;
    const jwt = Array.isArray(first) && first[0] === "JWT" && typeof first[1] === "string" ? first[1] : undefined;
    if (!jwt) return { accepted: false, why: "the kept NVIDIA answer has no token" };
    const t = parseJwt(jwt);
    if (!t.ok) return { accepted: false, why: t.why };
    const jwk = entry.jwk as (Json & { kid?: string }) | undefined;
    if (!jwk || jwk.kid !== t.header.kid) return { accepted: false, why: "the kept key is not the one the token names" };
    const v = verifyEs384(t.signed, t.sig, jwk as JsonWebKey, t.claims);
    if (!v.ok) return { accepted: false, why: v.why };
    const c = v.claims;
    const num = (k: string) => (typeof c[k] === "number" ? (c[k] as number) : undefined);
    if (c.iss !== NRAS_ISSUER) return { accepted: false, why: `NVIDIA token issuer ${String(c.iss)}` };
    if (String(c.eat_nonce ?? "").toLowerCase() !== nonce.toLowerCase()) return { accepted: false, why: "NVIDIA token is for another nonce" };
    const from = num("nbf") ?? num("iat");
    const to = num("exp");
    if (from === undefined || to === undefined || atSecs + SKEW_SECS < from || atSecs - SKEW_SECS > to) {
      return { accepted: false, why: "NVIDIA token was not valid at the run's time" };
    }
    return c["x-nvidia-overall-att-result"] === true ? { accepted: true } : { accepted: false, why: "NVIDIA did not accept the GPU evidence (signed token)" };
  };
}

/**
 * The evidence file `bytes` against the signed output `out` (its ed25519 signature is the `sealed` check's job). `pq`
 * is the ML-DSA-65 key the reader pins for this release, when it has one: the file's key must then be that key.
 */
export async function checkEvidence(bytes: Uint8Array, out: Json, o: { pqKey?: Uint8Array | null } = {}): Promise<EvidenceResult> {
  const model = (out.model ?? {}) as Json;
  const want = String(model.evidence_sha256 ?? "");
  const no = (detail: string): EvidenceResult => ({ status: "fail", detail, signers: [] });
  const sha = sha256Hex(bytes);
  if (sha !== want) return no(`the file's sha256 ${short(sha)} is not the evidence the signed output names (${short(want)})`);
  let f: Json;
  try {
    f = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Json;
  } catch {
    return no("the evidence file is not UTF-8 JSON");
  }
  if (f.schema !== "accord.evidence.v1" || f.job !== "sealed_table") return no("not a Sealed Table evidence file (accord.evidence.v1)");
  const binds: [string, unknown, unknown][] = [
    ["agreement", f.agreement, out.agreement], ["request nonce", f.request_nonce, out.request_nonce],
    ["attestation nonce", f.nonce, model.nonce], ["model", f.model, model.id], ["report sha256", f.report_sha256, model.report_sha256],
  ];
  const differs = binds.filter(([, a, b]) => typeof a !== "string" || a !== b).map(([k]) => k);
  if (differs.length) return no(`the evidence file names another run: ${differs.join(", ")} differ from the signed output`);
  const report = typeof f.report === "string" ? Buffer.from(f.report, "utf8")
    : typeof f.report_base64 === "string" ? Buffer.from(f.report_base64, "base64") : null;
  if (!report || sha256Hex(report) !== f.report_sha256) return no("the kept report does not hash to the report sha256 the enclave signed");
  const at = typeof f.fetched_at === "number" ? f.fetched_at : NaN;
  if (!Number.isFinite(at)) return no("the evidence file has no run time (fetched_at)");
  const nonce = String(f.nonce);

  let r: Json;
  try {
    r = JSON.parse(report.toString("utf8")) as Json;
  } catch {
    return no("the kept report is not JSON");
  }
  const collateral = Object.values((f.collateral ?? {}) as Record<string, Collateral>);
  const quote = keptQuoteVerifier(collateral, at);
  const nras = Array.isArray(f.nras) ? (f.nras as Json[]) : [];
  const candidates = (r.model_attestations as Json[] | undefined) ?? [];
  if (!r.gateway_attestation) return no("the kept report has no gateway attestation");
  const [gateway, ...models] = await Promise.all([
    checkInstance("gateway", r.gateway_attestation as Json, nonce, fetch, { quote }),
    ...candidates.map((c, i) => checkInstance(`model instance ${i + 1}`, c, nonce, fetch, {
      quote, gpu: keptGpuVerifier(nras.find((n) => n.instance === i), String(c.signing_address ?? "").toLowerCase(), nonce, at),
    })),
  ]);
  const judged = judgeInstances(gateway!, models);
  // offline, nothing was unreachable: a check that could not complete is a failed check
  if (judged.status !== "ok") return no(`at the run's time: ${judged.detail}`);

  // the ML-DSA-65 key: the output names it, the reader's pin (if any) is it, and sig_pq verifies under it
  let pqLine = "no ML-DSA-65 co-signature";
  if (out.sig_pq !== undefined) {
    const key = typeof f.pq_pubkey === "string" ? new Uint8Array(Buffer.from(f.pq_pubkey, "base64")) : null;
    if (!key || pqKeySha256(key) !== out.pq_pubkey_sha256) return no("the evidence file's ML-DSA-65 key is not the one the output names");
    if (o.pqKey && Buffer.compare(Buffer.from(o.pqKey), Buffer.from(key)) !== 0) return no("the evidence file's ML-DSA-65 key is not the release's pinned key");
    if (!verifyPq(out, key)) return no("the ML-DSA-65 co-signature does not verify under the run's key");
    pqLine = `ML-DSA-65 co-signature verifies under ${o.pqKey ? "the release's pinned key" : "the key the output names (no pin for this release here)"}`;
  }
  // the run's model responses, recovered from their signatures, are keys verified here
  const ran = runSigners(JSON.stringify(out));
  const responses = Array.isArray(out.responses) ? out.responses.length : 0;
  if (!ran.all) return no("not every model response signature recovers, so the run is not tied to a key verified here");
  const foreign = ran.signers.filter((s) => !judged.signers.includes(s));
  if (foreign.length) return no(`the run's responses were signed by ${foreign.map((s) => short(s, 10)).join(", ")}, not a key verified in its evidence`);

  const when = new Date(at * 1000).toISOString().replace(/\.000Z$/, "Z");
  return {
    status: "ok",
    signers: judged.signers,
    detail: `the run's own attestation, re-verified offline from its evidence file ${short(sha, 12)} (${Math.round(bytes.length / 1024)} KB) at the run's time ${when}: `
      + `TDX quotes for the gateway and ${models.length} model instance${models.length === 1 ? "" : "s"} with the Intel collateral the enclave used (TCB ${[...new Set([gateway!, ...models].map((m) => m.tcb).filter(Boolean))].join(", ")}) · `
      + `NVIDIA's signed GPU verdict for each (ES384 under the key the enclave read from NVIDIA's published set; its x5c chain not walked here) · `
      + `${responses ? `${responses} model response${responses === 1 ? "" : "s"} recovered to keys verified there` : "no model responses"} · ${pqLine}`,
  };
}

/**
 * For `verify`: the run's evidence file fetched by hash from the store and checked offline. The ML-DSA-65 pin is
 * this SDK's for the agreement's factory and release (PQ_KEYS), unless `pqKey` gives another.
 */
export function evidenceProof(o: { store?: string; fetch?: typeof fetch; pqKey?: (factory: string, release: number) => Uint8Array | null } = {}) {
  return async (out: Json, release: number): Promise<EvidenceResult> => {
    const sha = String(((out.model ?? {}) as Json).evidence_sha256 ?? "");
    if (!/^[0-9a-f]{64}$/.test(sha)) return { status: "not_checked", detail: "the signed output names no evidence file", signers: [] };
    const got = await fetchEvidence(sha, o);
    if ("missing" in got) return { status: "not_checked", detail: got.missing, signers: [] };
    const factory = String(out.agreement ?? "").split(".").slice(1).join(".");
    const pin = o.pqKey ? o.pqKey(factory, release) : pinnedPqKey(factory, release, "sealed_table");
    return checkEvidence(got.bytes, out, { pqKey: pin });
  };
}
