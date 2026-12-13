// Release 8's evidence store (`accord.evidence.v1`, jobs/sealed-table/src/evidence.rs): POST /api/evidence takes the
// file a Sealed Table run posts after it answers, GET /api/evidence/<sha256> serves it back byte for byte. The store
// is not trusted: the run's signed output binds `model.evidence_sha256`, so bytes with another hash are simply not
// that run's evidence. It only has to keep the bytes and refuse anything a Sealed Table build did not make.
//
// POST, in this order:
//   413  a body over MAX_EVIDENCE bytes (never read past that);
//   400  x-accord-evidence-sha256 missing, not 64 lowercase hex, or not the sha256 of the body;
//   401  x-accord-evidence-signature is not an ed25519 signature by x-accord-evidence-signer over
//        `accord-evidence-v1:<sha256>`;
//   403  the signer is not a Sealed Table key of the configured factories' releases (ReleaseKeys);
//   503  the RPC was busy while reading those keys (Retry-After);
//   422  the body is not an `accord.evidence.v1` file of the Sealed Table, or its report is not `report_sha256`;
//   201  {sha256, stored: "new"}, or 200 {sha256, stored: "existing"} when the same bytes are already kept.
// GET: 400 for anything but 64 lowercase hex, 404 when absent, else the exact bytes (immutable, any origin), after
// checking their sha256 again: bytes whose hash differs are never served (500).
// Pure (no server-only) so it is testable; the routes inject the store and the release-key lookup.
import { createHash, createPublicKey, verify } from "node:crypto";
import { isAccountId, isRpcBusy, type Release } from "@accord/sdk";
import { ed25519Bytes } from "./implicit";
import { chainErrorResponse } from "./rpcerror";

/** The job's own cap (evidence.rs MAX_EVIDENCE): 4 MiB. */
export const MAX_EVIDENCE = 4 << 20;
export const EVIDENCE_SCHEMA_ID = "accord.evidence.v1";
/** The first release whose Sealed Table posts evidence. */
export const FIRST_EVIDENCE_RELEASE = 8;

const SHA = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-fA-F]{64}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export interface EvidenceBlobStore {
  put(f: { sha256: string; bytes: Uint8Array; agreement: string; request_nonce: string; signer: string }): Promise<"new" | "existing">;
  get(sha256: string): Promise<Uint8Array | null>;
}

export interface EvidenceDeps {
  store: EvidenceBlobStore;
  /** Whether `signer` is a Sealed Table key of a configured release; throws when the RPC is busy. */
  knownSigner(signer: string): Promise<boolean>;
}

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const fail = (status: number, error: string, headers?: Record<string, string>) => Response.json({ error }, { status, headers });

/** The message the job signs for an upload (evidence.rs `upload_message`). */
export const uploadMessage = (sha256: string) => `accord-evidence-v1:${sha256}`;

/** The body's bytes, or null when it is over `max` (stops reading there). */
export async function cappedBytes(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** An ed25519 signature (64 bytes, standard base64) by `signer` (`ed25519:<base58>`) over `message`. */
export function verifyUploadSignature(signer: string, signatureB64: string, message: string): boolean {
  const raw = ed25519Bytes(signer);
  if (!raw || !signer.startsWith("ed25519:") || !B64.test(signatureB64)) return false;
  const sig = Buffer.from(signatureB64, "base64");
  if (sig.length !== 64) return false;
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw)]);
  try {
    return verify(null, Buffer.from(message, "utf8"), createPublicKey({ key: spki, format: "der", type: "spki" }), sig);
  } catch {
    return false;
  }
}

/** The fields the store keeps, or why the file is not a Sealed Table evidence file. */
export function checkEvidenceFile(bytes: Uint8Array): { agreement: string; request_nonce: string } | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { error: "the body is not UTF-8 JSON" };
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { error: "the body is not a JSON object" };
  const f = v as Record<string, unknown>;
  if (f.schema !== EVIDENCE_SCHEMA_ID) return { error: `schema must be ${EVIDENCE_SCHEMA_ID}` };
  if (f.job !== "sealed_table") return { error: "job must be sealed_table" };
  if (typeof f.agreement !== "string" || !isAccountId(f.agreement)) return { error: "agreement must be a NEAR account id" };
  if (typeof f.request_nonce !== "string" || !SHA.test(f.request_nonce)) return { error: "request_nonce must be 64 lowercase hex" };
  if (typeof f.report_sha256 !== "string" || !HEX64.test(f.report_sha256)) return { error: "report_sha256 must be 64 hex" };
  let report: Uint8Array;
  if (typeof f.report === "string") report = new TextEncoder().encode(f.report);
  else if (typeof f.report_base64 === "string" && B64.test(f.report_base64)) report = new Uint8Array(Buffer.from(f.report_base64, "base64"));
  else return { error: "the file has no report (report or report_base64)" };
  if (sha256Hex(report) !== f.report_sha256.toLowerCase()) return { error: "the report's sha256 is not report_sha256" };
  return { agreement: f.agreement, request_nonce: f.request_nonce };
}

export async function postEvidence(req: Request, deps: EvidenceDeps): Promise<Response> {
  const bytes = await cappedBytes(req, MAX_EVIDENCE);
  if (!bytes) return fail(413, `an evidence file is at most ${MAX_EVIDENCE} bytes`);
  const sha = sha256Hex(bytes);
  const claimed = req.headers.get("x-accord-evidence-sha256");
  if (!claimed || !SHA.test(claimed)) return fail(400, "x-accord-evidence-sha256 must be the body's sha256 in 64 lowercase hex");
  if (claimed !== sha) return fail(400, "x-accord-evidence-sha256 is not the sha256 of the body");
  const signer = (req.headers.get("x-accord-evidence-signer") ?? "").trim();
  const signature = (req.headers.get("x-accord-evidence-signature") ?? "").trim();
  if (!verifyUploadSignature(signer, signature, uploadMessage(sha))) {
    return fail(401, "x-accord-evidence-signature is not an ed25519 signature by x-accord-evidence-signer over accord-evidence-v1:<sha256>");
  }
  let known: boolean;
  try {
    known = await deps.knownSigner(signer);
  } catch (e) {
    return chainErrorResponse(e);
  }
  if (!known) return fail(403, "the signer is not a Sealed Table key of any release this app serves");
  const file = checkEvidenceFile(bytes);
  if ("error" in file) return fail(422, file.error);
  const stored = await deps.store.put({ sha256: sha, bytes, agreement: file.agreement, request_nonce: file.request_nonce, signer });
  return Response.json({ sha256: sha, stored }, { status: stored === "new" ? 201 : 200 });
}

export async function getEvidence(sha256: string, store: Pick<EvidenceBlobStore, "get">): Promise<Response> {
  if (!SHA.test(sha256)) return fail(400, "an evidence file is named by its sha256: 64 lowercase hex");
  const bytes = await store.get(sha256);
  if (!bytes) return fail(404, `no evidence file ${sha256}`, { "cache-control": "no-store" });
  if (sha256Hex(bytes) !== sha256) return fail(500, "the stored bytes do not match their sha256; not served", { "cache-control": "no-store" });
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=31536000, immutable", "content-length": String(bytes.byteLength) },
  });
}

/** One factory's release, `current` when `version` is undefined (Accord#release). */
export type ReadRelease = (factory: string, version?: number) => Promise<Release>;

const NO_RELEASE = /^no release /;

/**
 * The Sealed Table keys that may sign an upload, as raw-key hex: on each factory, the current release's key and
 * every release's from FIRST_EVIDENCE_RELEASE up to the current one. A release the factory does not have is skipped;
 * a busy RPC is thrown, so nothing partial is cached.
 */
export async function sealedTableKeys(factories: string[], read: ReadRelease): Promise<Set<string>> {
  const keys = new Set<string>();
  const add = (k: string) => {
    const raw = ed25519Bytes(k);
    if (raw) keys.add(Buffer.from(raw).toString("hex"));
  };
  for (const f of factories) {
    let current: Release;
    try {
      current = await read(f);
    } catch (e) {
      if (!isRpcBusy(e) && e instanceof Error && NO_RELEASE.test(e.message)) continue;
      throw e;
    }
    add(current.sealed_table.signing_pubkey);
    for (let v = FIRST_EVIDENCE_RELEASE; v < current.version; v++) {
      try {
        add((await read(f, v)).sealed_table.signing_pubkey);
      } catch (e) {
        if (!isRpcBusy(e) && e instanceof Error && NO_RELEASE.test(e.message)) continue;
        throw e;
      }
    }
  }
  return keys;
}

/**
 * The key set, read once and kept for `ttlMs` (10 minutes), with concurrent lookups sharing one read. A key not in
 * the set re-reads it only if the set is older than `recheckMs` (a minute), so a release published since is seen
 * soon, and unknown keys cannot drive more than one read a minute.
 */
export class ReleaseKeys {
  private keys: Set<string> | null = null;
  private at = 0;
  private inflight: Promise<Set<string>> | null = null;

  constructor(
    private readonly load: () => Promise<Set<string>>,
    private readonly ttlMs = 10 * 60_000,
    private readonly recheckMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private refresh(): Promise<Set<string>> {
    this.inflight ??= this.load()
      .then((k) => {
        this.keys = k;
        this.at = this.now();
        return k;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async has(signer: string): Promise<boolean> {
    const raw = ed25519Bytes(signer);
    if (!raw) return false;
    const hex = Buffer.from(raw).toString("hex");
    const age = this.now() - this.at;
    let keys = this.keys && age < this.ttlMs ? this.keys : await this.refresh();
    if (!keys.has(hex) && this.now() - this.at >= this.recheckMs) keys = await this.refresh();
    return keys.has(hex);
  }
}
