import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkEvidence, evidenceProof, keptGpuVerifier, keptQuoteVerifier } from "../src/evidence-node.js";
import type { Collateral } from "@phala/dcap-qvl";

// A release 8 run replayed by jobs/sealed-table/tests/negotiate.rs from NEAR AI's real attestation (13 Dec 2026):
// the exact evidence file the job posted, and the signed output that binds it. The model responses in that test
// are synthetic (their signatures recover to no key), so the full pass is shown on the output without them.
const dir = new URL("../../../fixtures/jobs/sealed-table/", import.meta.url);
const bytes = new Uint8Array(readFileSync(new URL("evidence.recorded.json", dir)));
const run = JSON.parse(readFileSync(new URL("evidence.run.json", dir), "utf8")) as { output: Record<string, unknown> };
const file = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
  fetched_at: number; nonce: string; report: string; collateral: Record<string, Collateral>; pq_pubkey: string;
  nras: { instance: number; signing_address: string }[];
};
const { responses: _r, sig_pq: _p, ...noResponses } = run.output;
const quoteOf = (part: "gateway_attestation") => Buffer.from(String((JSON.parse(file.report) as Record<string, Record<string, string>>)[part]!.intel_quote).replace(/^0x/, ""), "hex");

describe("the evidence file, checked offline", () => {
  it("re-verifies the run's TDX quotes and NVIDIA verdicts at the run's time", async () => {
    const r = await checkEvidence(bytes, { ...noResponses, responses: [] });
    expect(r.status, r.detail).toBe("ok");
    expect(r.signers).toEqual(["0x3b753b4406613c5e70ae640508632b600424fa0c"]);
    expect(r.detail).toMatch(/TDX quotes for the gateway and 2 model instances/);
    expect(r.detail).toMatch(/x5c chain not walked/);
  }, 60_000);

  it("checks the ML-DSA-65 co-signature before the responses, under the file's key or the reader's pin", async () => {
    // the real output: everything passes up to its synthetic model responses
    const r = await checkEvidence(bytes, run.output);
    expect(r.status).toBe("fail");
    expect(r.detail).toMatch(/not every model response signature recovers/);
    const other = new Uint8Array(Buffer.from(file.pq_pubkey, "base64"));
    other[0]! ^= 1;
    expect((await checkEvidence(bytes, run.output, { pqKey: other })).detail).toMatch(/not the release's pinned key/);
  }, 60_000);

  it("refuses bytes that are not the bound file, or a file for another run", async () => {
    const changed = Uint8Array.from(bytes);
    changed[100]! ^= 1;
    expect((await checkEvidence(changed, run.output)).detail).toMatch(/is not the evidence the signed output names/);
    for (const [k, v] of [["agreement", "a8.accord-v2.testnet"], ["request_nonce", "22".repeat(32)]] as const) {
      const r = await checkEvidence(bytes, { ...run.output, [k]: v });
      expect(r.status).toBe("fail");
      expect(r.detail).toMatch(/names another run/);
    }
    const model = { ...(run.output.model as Record<string, unknown>), id: "some/other-model" };
    expect((await checkEvidence(bytes, { ...run.output, model })).detail).toMatch(/model differ/);
  });

  it("verifies a quote only with collateral Intel signed, inside its validity", async () => {
    const coll = Object.values(file.collateral);
    const quote = quoteOf("gateway_attestation");
    await expect(keptQuoteVerifier(coll, file.fetched_at)(quote)).resolves.toMatchObject({ status: expect.any(String) });
    await expect(keptQuoteVerifier(coll, file.fetched_at + 400 * 86400)(quote)).rejects.toThrow();
    const forged = coll.map((c) => ({ ...c, tcb_info: c.tcb_info.replace(/"UpToDate"/g, '"UpToDate" ') }));
    await expect(keptQuoteVerifier(forged, file.fetched_at)(quote)).rejects.toThrow();
    await expect(keptQuoteVerifier([], file.fetched_at)(quote)).rejects.toThrow(/no collateral/);
  });

  it("accepts NVIDIA's kept token only for its instance, nonce and time, under the key it names", async () => {
    const entry = file.nras.find((n) => n.instance === 0) as unknown as Record<string, unknown>;
    const addr = String(entry.signing_address);
    expect(await keptGpuVerifier(entry, addr, file.nonce, file.fetched_at)({})).toEqual({ accepted: true });
    expect((await keptGpuVerifier(entry, addr, "00".repeat(32), file.fetched_at)({})).why).toMatch(/another nonce/);
    expect((await keptGpuVerifier(entry, addr, file.nonce, file.fetched_at + 30 * 86400)({})).why).toMatch(/not valid at the run's time/);
    expect((await keptGpuVerifier(entry, "0x" + "00".repeat(20), file.nonce, file.fetched_at)({})).why).toMatch(/another signing key/);
    expect((await keptGpuVerifier(undefined, addr, file.nonce, file.fetched_at)({})).why).toMatch(/no NVIDIA answer/);
    // a key with the token's kid but another point (an attacker's) does not verify NVIDIA's signature
    const jwk = entry.jwk as Record<string, string>;
    const forgedKey = { ...jwk, y: jwk.x, x: jwk.y };
    expect((await keptGpuVerifier({ ...entry, jwk: forgedKey }, addr, file.nonce, file.fetched_at)({})).accepted).toBe(false);
  });

  it("fetches by hash and reads a missing file as not checked, never ok", async () => {
    const sha = String((run.output.model as Record<string, unknown>).evidence_sha256);
    const served = (async (url: string | URL | Request) => {
      expect(String(url)).toBe(`https://store.example/${sha}`);
      return new Response(Buffer.from(bytes));
    }) as typeof fetch;
    const ok = await evidenceProof({ store: "https://store.example", fetch: served })({ ...noResponses, responses: [] }, 8);
    expect(ok.status, ok.detail).toBe("ok");
    const missing = (async () => new Response("no", { status: 404 })) as typeof fetch;
    const r = await evidenceProof({ store: "https://store.example", fetch: missing })(run.output, 8);
    expect(r.status).toBe("not_checked");
    expect(r.detail).toMatch(/has no file/);
    const html = (async () => new Response("<!doctype html><title>Accord</title>", { status: 200 })) as typeof fetch;
    const other = await evidenceProof({ store: "https://store.example", fetch: html })(run.output, 8);
    expect(other.status).toBe("not_checked");
    expect(other.detail).toMatch(/not this run's evidence/);
    const down = (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch;
    expect((await evidenceProof({ store: "https://store.example", fetch: down })(run.output, 8)).detail).toMatch(/unreachable/);
  }, 60_000);
});
