// `verify(agreement)`: what anyone can check without a key (GOAL.md `make verify`). Each check reports `ok`, a
// failure with its reason, or `not checked` with why; nothing is assumed.

import { ed25519 } from "@noble/curves/ed25519";
import { baseDecode } from "near-api-js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import type { Accord } from "./accord.js";
import { KNOWN_FACTORIES } from "./chain.js";
import { PQ_KEYS, pqCheck } from "./pq.js";
import { jcsSha256, signedBytes } from "./hash.js";
import { recoverEip191, responseText, type ResponseRecord } from "./eip191.js";
import { fromBase64 } from "./bytes.js";

/** `partial`: some of the check ran and passed, and the rest was not run here; the detail says which part. */
export type CheckStatus = "ok" | "partial" | "fail" | "not_checked";

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface VerifyReport {
  agreement: string;
  checks: Check[];
  ok: number;
  partial: number;
  failed: number;
  notChecked: number;
}

/** Thrown when the account does not exist or does not run Accord's agreement code. */
export class NotAnAgreementError extends Error {
  constructor(readonly agreement: string) {
    super(`${agreement} is not an Accord agreement`);
    this.name = "NotAnAgreementError";
  }
}

// What the RPC says when an account is missing, has no code, or runs a contract without `get_agreement`.
export const NOT_AN_AGREEMENT = /does not exist|method is not found|MethodNotFound|CodeDoesNotExist|UNKNOWN_ACCOUNT/i;

export function verifyEd25519(output: Record<string, unknown>, publicKey: string): boolean {
  const sig = output.sig;
  if (typeof sig !== "string") return false;
  try {
    const key = baseDecode(publicKey.replace(/^ed25519:/, ""));
    return ed25519.verify(fromBase64(sig), signedBytes(output), key);
  } catch {
    return false;
  }
}

/** What the hardware part of the `model` check found; `signers` are the model signing keys it verified (lowercase). */
export interface ModelProofResult { status: "ok" | "fail" | "not_checked"; detail: string; signers: string[] }
/** Checks the TDX quotes and GPU evidence in an attestation report fetched with `nonce` (`quoteProof`, Node only). */
export type ModelProof = (reportText: string, nonce: string) => Promise<ModelProofResult>;

/** One of the release's three job keys, and the OutLayer request (on chain) whose output it came from. */
export interface ReleaseJob {
  job: "sealed_table" | "payee" | "observer";
  /** The OutLayer request id the factory stored as `pubkey_task_id` (a request id, not OutLayer's task id). */
  requestId: number;
  wasmHash: string;
  factory: string;
  network: Accord["network"];
}

/**
 * Proves one job key's run against OutLayer's attestation record (the CLI runs `outlayer-verify`). `not_checked`
 * when the proof could not be run here (the tool is missing, the record API is unreachable).
 */
/** `settled`: a `not_checked` verdict that will not change on a later run (a worker build OutLayer has de-listed). */
/**
 * Release 8: the run's evidence file (`model.evidence_sha256`) fetched and checked offline (`evidenceProof` in
 * `@accord/sdk/node`). `not_checked` when there is no file to check; the model check then falls back to today's report.
 */
export type EvidenceProof = (out: Record<string, unknown>, release: number) => Promise<{ status: "ok" | "fail" | "not_checked"; detail: string; signers: string[] }>;

export type ReleaseProof = (job: ReleaseJob) => Promise<{ status: "ok" | "fail" | "not_checked"; detail: string; settled?: boolean }>;

export async function verify(
  accord: Accord,
  agreement: string,
  opts: { nonce?: string; nearAiKey?: string; factories?: string[]; releaseProof?: ReleaseProof; modelProof?: ModelProof; evidenceProof?: EvidenceProof; pqPins?: typeof PQ_KEYS } = {},
): Promise<VerifyReport> {
  const deal = accord.agreement(agreement);
  let a: Awaited<ReturnType<typeof deal.get>>;
  try {
    a = await deal.get();
  } catch (e) {
    if (NOT_AN_AGREEMENT.test((e as Error).message ?? "")) throw new NotAnAgreementError(agreement);
    throw e;
  }
  // The agreement's own factory (each factory pins one token), which must be a known Accord factory that
  // registered this account; its release is the one the code and the keys are checked against.
  const known = knownFactories(accord, opts.factories);
  const own = accord.onFactory(a.factory);
  const registered = await own.chain.view<boolean>(a.factory, "is_agreement", { account: agreement }).catch(() => false);
  const release = await own.release(a.release);
  // Provenance: only an account the factory created, under its own id, with the release's job keys and the
  // factory's token, outlayer and keeper, is the agreement it claims to be (the code hash alone is public).
  const problems: string[] = [];
  if (!known.includes(a.factory)) problems.push(`factory ${a.factory} is not a known Accord factory`);
  else if (!registered) problems.push(`not registered by factory ${a.factory}`);
  if (agreement !== `a${a.id}.${a.factory}`) problems.push(`id is not a${a.id}.${a.factory}`);
  for (const j of ["sealed_table", "payee", "observer"] as const) {
    if (a.jobs?.[j]?.signing_pubkey !== release[j].signing_pubkey) problems.push(`${j} key differs from release ${release.version}`);
  }
  const config = await own.config().catch(() => null);
  if (!config) problems.push(`factory ${a.factory} config unreadable`);
  else {
    for (const k of ["token", "outlayer", "keeper"] as const) {
      if (a[k] !== config[k]) problems.push(`${k} ${a[k]} differs from the factory's ${config[k]}`);
    }
  }
  const factoryNote = problems.map((p) => ` · ${p}`).join("");
  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail });

  // code: the account runs exactly the release's code.
  const acct = await accord.chain.account(agreement);
  const running = acct.global_contract_hash ?? acct.code_hash;
  add("code", running === release.code_hash && !factoryNote ? "ok" : "fail",
    `code hash ${running.slice(0, 8)}… ${running === release.code_hash ? "=" : "≠"} release ${release.version} (${release.mode === "Global" ? "global by hash" : "embedded"}) · no deploy method${factoryNote}`);

  // keys: at most one FunctionCall key for `act` on the account itself; never full access.
  const keys = await accord.chain.accessKeys(agreement);
  const keysOk = keys.length <= 1 && keys.every((k) => {
    const p = k.access_key.permission;
    if (p === "FullAccess") return false;
    const fc = p.FunctionCall;
    return fc.receiver_id === agreement && fc.method_names.length === 1 && fc.method_names[0] === "act";
  });
  add("keys", keysOk ? "ok" : "fail",
    `${pluralCount(keys.length, "key")} · ${keys.length ? "FunctionCall · receiver self · methods [act]" : "none"} · no full access`);

  // sealed: the Sealed Table's signed outcome, against the release's key, with the commitments on chain.
  const outText = await deal.sealedOutput();
  if (!outText) {
    // a room that ended `NoDeal` with nothing stored accepted no attempt's answer: there is no outcome, and none to come
    add("sealed", "not_checked", a.state === "NoDeal" ? "No deal · no signed outcome was accepted on any attempt, so there is none to check" : "no negotiation outcome yet");
  } else {
    const out = JSON.parse(outText) as Record<string, unknown>;
    const sigOk = verifyEd25519(out, release.sealed_table.signing_pubkey);
    const c = await deal.commitments();
    const commitOk = out.buyer_commitment === c.buyer?.commitment && out.vendor_commitment === c.vendor?.commitment;
    const agreementOk = out.agreement === agreement;
    const termsLine = sealedTerms(out, a.terms_hash);
    const responses = sealedResponses(out);
    // release 8: the run used the agreement's model (the contract checks it too), and the ML-DSA-65 co-signature
    const modelLine = sealedModel(out, a.model);
    const pq = pqCheck(out, a.factory, a.release, "sealed_table", opts.pqPins);
    const pqLine = pq.status === "absent" ? "" : ` · ${pq.detail}`;
    add("sealed", sigOk && commitOk && agreementOk && termsLine.ok && responses.ok && modelLine.ok && pq.status !== "fail" ? "ok" : "fail",
      `outcome signature ${sigOk ? "ok" : "bad"}${pqLine} · ${termsLine.detail} · ${responses.detail}${modelLine.detail ? ` · ${modelLine.detail}` : ""} · commitments ${commitOk ? "match" : "differ"} · agreement ${agreementOk ? "matches" : "differs"}`);
  }

  // release: the job keys came from pubkey runs; checking the quote needs OutLayer's attestation record.
  const notHere = `sealed-table wasm ${release.sealed_table.wasm_hash.slice(0, 8)}… · keys from pubkey run ${release.sealed_table.pubkey_task_id} · OutLayer attestation record not checked here (needs outlayer-verify)`;
  if (!opts.releaseProof) {
    add("release", "not_checked", notHere);
  } else {
    // Each of the three job keys: its pubkey run proven by OutLayer's attestation (TDX quote, approved build, binding)
    // and run by the release's own wasm. ok only when all three are; any failure fails the check.
    const jobs = (["sealed_table", "payee", "observer"] as const).map((job) => ({
      job, requestId: release[job].pubkey_task_id, wasmHash: release[job].wasm_hash, factory: a.factory, network: accord.network,
    }));
    const proofs = await Promise.all(jobs.map((j) => opts.releaseProof!(j).catch((e: unknown) => ({
      status: "not_checked" as const, detail: e instanceof Error ? e.message : String(e),
    }))));
    const status: CheckStatus = proofs.some((p) => p.status === "fail") ? "fail"
      : proofs.every((p) => p.status === "ok") ? "ok" : proofs.some((p) => p.status === "ok") ? "partial" : "not_checked";
    const detail = jobs.map((j, i) => `${j.job.replace("_", "-")} run ${j.requestId} ${proofs[i]!.detail}`).join(" · ");
    add("release", status, detail);
  }

  // model: NEAR AI's attestation report, fetched with a fresh nonce chosen here. A local node's outcome says it
  // came from the deterministic local negotiator; no model ran, so there is nothing to attest.
  const parsed = outText ? (JSON.parse(outText) as Record<string, unknown> & { model?: { local?: string; evidence_sha256?: string } }) : null;
  const local = parsed?.model?.local;
  // release 8: the run's own attestation, from its evidence file, checked offline; today's report only without it
  const evidence = parsed?.model?.evidence_sha256 && opts.evidenceProof
    ? await opts.evidenceProof(parsed, a.release).catch((e: unknown) => ({ status: "not_checked" as const, detail: e instanceof Error ? e.message : String(e), signers: [] }))
    : null;
  if (local) add("model", "not_checked", `no model ran: ${local} (local node)`);
  else if (evidence && evidence.status !== "not_checked") add("model", evidence.status, `${a.model} · ${evidence.detail}`);
  else {
    const ran = runSigners(outText);
    const [name, status, detail] = await modelCheck(a.model, opts.nonce ?? bytesToHex(randomBytes(32)), opts.nearAiKey, opts.modelProof, ran.signers, !ran.all);
    add(name, status, evidence ? `${detail} · the run's evidence file not checked: ${evidence.detail}` : detail);
  }

  // payee: the current recipient's chain of approvals, and its proof signed by the release's Payee key.
  const versions = await deal.recipients();
  const active = versions.find((v) => v.status === "Active");
  if (!active) {
    add("payee", "not_checked", "no active recipient");
  } else {
    const proof = active.proof ? (JSON.parse(active.proof) as Record<string, unknown>) : null;
    const proofOk = proof !== null && verifyEd25519(proof, release.payee.signing_pubkey);
    const pq = proof ? pqCheck(proof, a.factory, a.release, "payee", opts.pqPins) : null;
    add("payee", proofOk && pq?.status !== "fail" ? "ok" : "fail",
      `${active.account} · proof ${active.domain} ${proofOk ? "signed by the release's payee key" : "signature bad"}${pq && pq.status !== "absent" ? ` · ${pq.detail}` : ""} · authority approved · buyer accepted · active`);
  }

  // record: the counts the views report, and the money they add up to.
  const [receipts, refusals, exceptions, items] = await Promise.all([
    deal.receipts(), deal.refusals(), deal.exceptions(), deal.items(),
  ]);
  const paidFromReceipts = receipts.reduce((s, r) => s + BigInt(r.amount), 0n);
  const assumed = items.filter((i) => i.status === "AssumedPaid").reduce((s, i) => s + BigInt(i.settled), 0n);
  const ledgerOk = paidFromReceipts + assumed === BigInt(a.paid);
  add("record", ledgerOk ? "ok" : "fail",
    `${pluralCount(receipts.length, "payment")} · ${pluralCount(a.refusals, "refusal")} (${refusals.length} in the log) · ${pluralCount(exceptions.length, "exception")} · ${items.filter((i) => i.status === "Reserved").length} set aside · ${pluralCount(a.observation_conflicts, "observation conflict")} · receipts ${ledgerOk ? "match" : "do not match"} paid`);

  return {
    agreement,
    checks,
    ok: checks.filter((c) => c.status === "ok").length,
    partial: checks.filter((c) => c.status === "partial").length,
    failed: checks.filter((c) => c.status === "fail").length,
    notChecked: checks.filter((c) => c.status === "not_checked").length,
  };
}

/** `1 payment`, `2 payments`, `0 payments`. */
export function pluralCount(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The factories `verify` accepts: this client's factory, the network's known ones, and any the caller adds. */
export function knownFactories(accord: Accord, factories: string[] = []): string[] {
  const known = (KNOWN_FACTORIES[accord.network] ?? []).map((f) => f.factory);
  return [...new Set([accord.factory, ...known, ...factories.filter(Boolean)])];
}

const NEAR_AI = "https://cloud-api.near.ai/v1";

/**
 * The keys that signed the negotiating run's model responses, recovered from each EIP-191 signature over the text
 * NEAR AI signs (`<model>:<request_hash>:<response_hash>`), not read from the recorded `signer` field.
 */
export function runSigners(outText: string | null): { signers: string[]; all: boolean } {
  if (!outText) return { signers: [], all: true };
  const out = JSON.parse(outText) as { model?: { id?: string }; responses?: ResponseRecord[] };
  const model = out.model?.id ?? "";
  const recovered = (out.responses ?? []).map((r) => (typeof r.signature === "string" ? recoverEip191(responseText(model, r), r.signature) : null));
  return { signers: [...new Set(recovered.filter((a): a is string => a !== null))], all: recovered.every((a) => a !== null) };
}

/** A `terms` outcome's hash recomputed from its terms (sha256 over JCS, as the contract does) and the agreement's. */
export function sealedTerms(out: Record<string, unknown>, onChain: string | null): { ok: boolean; detail: string } {
  if (out.outcome !== "terms") return { ok: true, detail: `outcome ${String(out.outcome)}` };
  const computed = jcsSha256(out.terms);
  if (computed !== out.terms_hash) return { ok: false, detail: "terms hash differs from sha256(JCS(terms))" };
  if (onChain !== null && onChain !== computed) return { ok: false, detail: "terms hash differs from the agreement's" };
  return { ok: true, detail: "terms hash recomputed" };
}

/**
 * Release 8 outputs (they carry `protocol_sha256`) name the model they ran, and it must be the agreement's; an
 * outcome reached before any model call (`BAD_INPUT`) may name none. Earlier releases did not check it: no line.
 */
export function sealedModel(out: Record<string, unknown>, agreementModel: string): { ok: boolean; detail: string } {
  if (out.protocol_sha256 === undefined) return { ok: true, detail: "" };
  const id = (out.model as { id?: unknown } | null | undefined)?.id;
  if (id === undefined && out.no_deal_reason === "BAD_INPUT") return { ok: true, detail: "no model called (BAD_INPUT)" };
  return id === agreementModel ? { ok: true, detail: `model ${agreementModel} as agreed` } : { ok: false, detail: `model ${String(id)} is not the agreement's ${agreementModel}` };
}

/**
 * Every model response in the signed outcome: its EIP-191 signature recovers to the signer the enclave recorded, and
 * that signer is a model key whose instances the enclave marked TDX and GPU verified for the run.
 */
export function sealedResponses(out: Record<string, unknown>): { ok: boolean; detail: string } {
  const model = (out.model ?? {}) as { id?: string; local?: string; candidates?: { signing_address?: string; tdx?: unknown; gpu?: unknown }[] };
  const responses = (out.responses as ResponseRecord[] | undefined) ?? [];
  if (model.local) return { ok: true, detail: "no model responses (local node)" };
  if (responses.length === 0) return { ok: out.outcome !== "terms", detail: "no model responses recorded" };
  const good = (x: unknown) => x === "ok" || x === true;
  const verified = new Map<string, boolean>();
  for (const c of model.candidates ?? []) {
    const k = String(c.signing_address ?? "").toLowerCase();
    verified.set(k, (verified.get(k) ?? true) && good(c.tdx) && good(c.gpu));
  }
  for (const [i, r] of responses.entries()) {
    const a = typeof r.signature === "string" ? recoverEip191(responseText(model.id ?? "", r), r.signature) : null;
    if (!a) return { ok: false, detail: `model response ${i + 1}'s signature does not recover` };
    if (a !== String(r.signer).toLowerCase()) return { ok: false, detail: `model response ${i + 1} recovers to ${a}, not its recorded signer` };
    if (!verified.get(a)) return { ok: false, detail: `model response ${i + 1} was signed by ${a}, not a key the enclave verified` };
  }
  return { ok: true, detail: `${pluralCount(responses.length, "model response")} recovered to verified keys` };
}

async function modelCheck(model: string, nonce: string, key?: string, proof?: ModelProof, ran: string[] = [], unrecovered = false): Promise<[string, CheckStatus, string]> {
  const url = `${NEAR_AI}/attestation/report?model=${encodeURIComponent(model)}&provider=near&signing_algo=ecdsa&nonce=${nonce}`;
  try {
    const headers: Record<string, string> = { "x-no-aliasing": "true" };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(url, { headers });
    if (!res.ok) return ["model", "not_checked", `${model} · attestation report HTTP ${res.status}`];
    const text = await res.text();
    const bound = text.toLowerCase().includes(nonce.toLowerCase());
    const head = `${model} · attestation report fetched with fresh nonce ${nonce.slice(0, 8)}…`;
    if (!bound) return ["model", "fail", `${head} · nonce not found in the report`];
    // The report is for the model as served today, not the negotiating run; that run's attestation (its nonce,
    // gateway and candidates) is in the outcome the Sealed Table signed, which the sealed check verifies.
    const asServed = "the model is attested as served now; the run's own attestation is bound in the signed outcome (sealed check)";
    // Without the hardware proof (the browser, or a caller that does not pass it) only the nonce binding is checked.
    if (!proof) return ["model", "partial", `${head} · nonce bound in the report · ${asServed} · hardware quote and GPU evidence not checked here (make probe-ai checks them)`];
    const p = await proof(text, nonce).catch((e: unknown): ModelProofResult => ({ status: "not_checked", detail: e instanceof Error ? e.message : String(e), signers: [] }));
    if (p.status === "fail") return ["model", "fail", `${head} · ${p.detail}`];
    if (p.status === "not_checked") return ["model", "partial", `${head} · nonce bound in the report · ${asServed} · hardware quote and GPU evidence not checked: ${p.detail}`];
    // Tie the run to what was just verified: every key that signed the run's responses is a key verified now.
    const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;
    const unknown = ran.filter((s) => !p.signers.includes(s));
    if (unrecovered) return ["model", "partial", `${head} · ${p.detail} · not every response signature recovers, so the run is not tied to a key verified here (sealed check)`];
    if (ran.length === 0) return ["model", "ok", `${head} · ${p.detail} · no negotiation outcome yet, so no run to tie to it`];
    if (unknown.length) return ["model", "partial", `${head} · ${p.detail} · the run's responses were signed by ${unknown.map(short).join(", ")}, which is not a key in today's report (keys ${p.signers.map(short).join(", ") || "none"}): the hardware behind the run's key is not checked here; the run's own attestation is bound in the signed outcome (sealed check)`];
    return ["model", "ok", `${head} · ${p.detail} · the run's responses were signed by ${ran.map(short).join(", ")} (recovered from their signatures), a key verified here · the report is the model as served now; the run's own attestation is bound in the signed outcome (sealed check)`];
  } catch (e) {
    return ["model", "not_checked", `${model} · ${(e as Error).message}`];
  }
}
