// /api/evidence: a release 8 Sealed Table run's evidence file is stored only with the job's signature over its
// sha256, by a key of a configured release, in the `accord.evidence.v1` shape; it is served back byte for byte.
import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { RpcUnavailableError, type Release } from "@accord/sdk";
import {
  MAX_EVIDENCE, ReleaseKeys, getEvidence, postEvidence, sealedTableKeys, uploadMessage, type EvidenceBlobStore,
} from "../src/server/evidence";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(b: Uint8Array): string {
  let n = BigInt("0x" + (Buffer.from(b).toString("hex") || "0"));
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = "1" + s; else break; }
  return s;
}

function keypair(): { priv: KeyObject; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x!;
  return { priv: privateKey, pub: `ed25519:${base58(Buffer.from(x, "base64url"))}` };
}

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const hex = (n: number) => n.toString(16).padStart(64, "0");

function evidence(over: Record<string, unknown> = {}): Uint8Array {
  const report = JSON.stringify({ gateway_attestation: { intel_quote: "00".repeat(64) }, model_attestations: [] });
  const file = {
    schema: "accord.evidence.v1", job: "sealed_table", agreement: "a200.accord-v2.testnet", request_nonce: hex(7), release: 8,
    model: "deepseek-ai/DeepSeek-V3.1", nonce: hex(9), fetched_at: 1, report_sha256: sha(report), report, collateral: {}, nras: [], pq_pubkey: "AA==",
    ...over,
  };
  return new TextEncoder().encode(JSON.stringify(file));
}

function upload(bytes: Uint8Array, k: { priv: KeyObject; pub: string }, h: { sha?: string | null; sig?: string } = {}): Request {
  const s = sha(bytes);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-accord-evidence-signer": k.pub,
    "x-accord-evidence-signature": h.sig ?? sign(null, Buffer.from(uploadMessage(s)), k.priv).toString("base64"),
  };
  if (h.sha !== null) headers["x-accord-evidence-sha256"] = h.sha ?? s;
  return new Request("http://app.test/app/api/evidence", { method: "POST", headers, body: Buffer.from(bytes) });
}

function memStore(): EvidenceBlobStore & { rows: Map<string, Uint8Array> } {
  const rows = new Map<string, Uint8Array>();
  return {
    rows,
    async put(f) {
      if (rows.has(f.sha256)) return "existing";
      rows.set(f.sha256, new Uint8Array(f.bytes));
      return "new";
    },
    async get(s) {
      return rows.get(s) ?? null;
    },
  };
}

const job = keypair();
const deps = (store = memStore(), known = [job.pub]) => ({ store, knownSigner: async (s: string) => known.includes(s) });

describe("POST /api/evidence", () => {
  it("stores a valid upload, then GET serves it byte for byte with immutable caching", async () => {
    const store = memStore();
    const bytes = evidence();
    const r = await postEvidence(upload(bytes, job), deps(store));
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ sha256: sha(bytes), stored: "new" });
    const g = await getEvidence(sha(bytes), store);
    expect(g.status).toBe(200);
    expect(g.headers.get("content-type")).toBe("application/json");
    expect(g.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await g.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
  });

  it("answers 200 existing for the same bytes and never overwrites", async () => {
    const store = memStore();
    const bytes = evidence();
    expect((await postEvidence(upload(bytes, job), deps(store))).status).toBe(201);
    const again = await postEvidence(upload(bytes, job), deps(store));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ sha256: sha(bytes), stored: "existing" });
    expect(store.rows.size).toBe(1);
  });

  it("accepts a report sent as base64", async () => {
    const report = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    const bytes = evidence({ report: undefined, report_base64: report.toString("base64"), report_sha256: sha(report) });
    expect((await postEvidence(upload(bytes, job), deps())).status).toBe(201);
  });

  it("400s a missing, malformed or wrong sha256 header", async () => {
    const bytes = evidence();
    expect((await postEvidence(upload(bytes, job, { sha: null }), deps())).status).toBe(400);
    expect((await postEvidence(upload(bytes, job, { sha: sha(bytes).toUpperCase() }), deps())).status).toBe(400);
    expect((await postEvidence(upload(bytes, job, { sha: hex(1) }), deps())).status).toBe(400);
  });

  it("401s a signature that does not verify", async () => {
    const bytes = evidence();
    const other = keypair();
    const byOther = sign(null, Buffer.from(uploadMessage(sha(bytes))), other.priv).toString("base64");
    expect((await postEvidence(upload(bytes, job, { sig: byOther }), deps())).status).toBe(401);
    const wrongMessage = sign(null, Buffer.from(sha(bytes)), job.priv).toString("base64");
    expect((await postEvidence(upload(bytes, job, { sig: wrongMessage }), deps())).status).toBe(401);
    expect((await postEvidence(upload(bytes, job, { sig: "not base64!" }), deps())).status).toBe(401);
  });

  it("403s a good signature by a key no release names", async () => {
    const stranger = keypair();
    const store = memStore();
    const r = await postEvidence(upload(evidence(), stranger), deps(store));
    expect(r.status).toBe(403);
    expect(store.rows.size).toBe(0);
  });

  it("503s with Retry-After when the release keys cannot be read", async () => {
    const busy = new RpcUnavailableError("query", true, 6, { url: "https://test.rpc.fastnear.com", error: new Error("HTTP 429") });
    const r = await postEvidence(upload(evidence(), job), { store: memStore(), knownSigner: async () => { throw busy; } });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
  });

  it("422s a file that is not a Sealed Table evidence file", async () => {
    const cases = [
      evidence({ schema: "accord.evidence.v0" }),
      evidence({ job: "payee" }),
      evidence({ agreement: "Not An Account" }),
      evidence({ request_nonce: "ABC" }),
      evidence({ report_sha256: "zz" }),
      evidence({ report_sha256: hex(1) }),
      evidence({ report: undefined }),
      new TextEncoder().encode("[1, 2, 3]"),
      new TextEncoder().encode("not json"),
    ];
    for (const bytes of cases) {
      const store = memStore();
      expect((await postEvidence(upload(bytes, job), deps(store))).status).toBe(422);
      expect(store.rows.size).toBe(0);
    }
  });

  it("413s a body over 4 MiB", async () => {
    const big = new Uint8Array(MAX_EVIDENCE + 1).fill(0x20);
    expect((await postEvidence(upload(big, job), deps())).status).toBe(413);
    // a body with no content-length is cut off while it is read
    const stream = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(1 << 20)); c.close(); },
    });
    const req = new Request("http://app.test/app/api/evidence", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect((await postEvidence(req, deps())).status).toBe(413);
  });
});

describe("GET /api/evidence/<sha256>", () => {
  it("400s anything but 64 lowercase hex and 404s an absent file", async () => {
    for (const s of ["abc", "ab".repeat(32).toUpperCase(), hex(1) + "0", "../etc/passwd"]) expect((await getEvidence(s, memStore())).status).toBe(400);
    expect((await getEvidence(hex(1), memStore())).status).toBe(404);
  });
  it("never serves bytes whose sha256 differs", async () => {
    const store = memStore();
    store.rows.set(hex(1), new Uint8Array([1, 2, 3]));
    expect((await getEvidence(hex(1), store)).status).toBe(500);
  });
});

describe("release keys", () => {
  const rel = (version: number, key: string) => ({ version, sealed_table: { signing_pubkey: key } }) as unknown as Release;
  const k = Array.from({ length: 4 }, () => keypair().pub);

  it("reads the current release and releases 8 and up on each factory, skipping missing ones", async () => {
    const reads: string[] = [];
    const keys = await sealedTableKeys(["f1.testnet", "f2.testnet"], async (f, v) => {
      reads.push(`${f}:${v ?? "current"}`);
      if (f === "f1.testnet") {
        if (v === undefined) return rel(10, k[0]!);
        if (v === 9) throw new Error("no release 9 on f1.testnet");
        return rel(v, k[1]!);
      }
      if (v === undefined) return rel(7, k[2]!);
      throw new Error("not reached");
    });
    expect(reads).toEqual(["f1.testnet:current", "f1.testnet:8", "f1.testnet:9", "f2.testnet:current"]);
    expect(keys.size).toBe(3);
  });

  it("caches the set, shares one read, and re-reads for an unknown key at most once a minute", async () => {
    let t = 0;
    let loads = 0;
    let set = [k[0]!];
    const rk = new ReleaseKeys(async () => { loads++; return sealedTableKeys(["f.testnet"], async () => rel(8, set[0]!)); }, 600_000, 60_000, () => t);
    expect(await Promise.all([rk.has(k[0]!), rk.has(k[0]!)])).toEqual([true, true]);
    expect(loads).toBe(1);
    expect(await rk.has(k[1]!)).toBe(false);
    expect(loads).toBe(1);
    set = [k[1]!];
    t = 61_000;
    expect(await rk.has(k[1]!)).toBe(true);
    expect(loads).toBe(2);
    t = 61_000 + 600_001;
    expect(await rk.has(k[1]!)).toBe(true);
    expect(loads).toBe(3);
  });
});
