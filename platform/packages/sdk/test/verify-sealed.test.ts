// The tightened `sealed` check on a recorded outcome (a6, release 3): terms_hash recomputed from the terms, and every
// model response's EIP-191 signature recovered to a key the enclave verified. Then one change at a time must fail it.
import { describe, expect, it } from "vitest";
import { runSigners, sealedResponses, sealedTerms } from "../src/verify.js";
import { receiptsOf } from "./receiptfixtures.js";

async function a6Outcome(): Promise<Record<string, unknown> & { terms: { total: string }; responses: { response_hash: string; signer: string }[]; model: { candidates: { gpu: string }[] } }> {
  const r = (await receiptsOf("a6")).find((x) => x.record.event === "terms_proposed")!;
  return JSON.parse(r.evidence.job_output!);
}

describe("sealed check on a6's signed outcome", () => {
  it("recomputes the terms hash and recovers all four responses", async () => {
    const out = await a6Outcome();
    expect(sealedTerms(out, out.terms_hash as string)).toEqual({ ok: true, detail: "terms hash recomputed" });
    expect(sealedResponses(out)).toEqual({ ok: true, detail: "4 model responses recovered to verified keys" });
    expect(runSigners(JSON.stringify(out))).toEqual({ signers: ["0x3b753b4406613c5e70ae640508632b600424fa0c"], all: true });
  });

  it("fails on changed terms, a terms hash the agreement does not hold, a forged response or an unverified key", async () => {
    const out = await a6Outcome();
    expect(sealedTerms({ ...out, terms: { ...out.terms, total: "1" } }, null).ok).toBe(false);
    expect(sealedTerms(out, "00".repeat(32)).detail).toBe("terms hash differs from the agreement's");
    const forged = structuredClone(out);
    forged.responses[2]!.response_hash = "00".repeat(32);
    expect(sealedResponses(forged)).toMatchObject({ ok: false, detail: expect.stringMatching(/^model response 3 recovers to 0x/) });
    const noGpu = structuredClone(out);
    noGpu.model.candidates[0]!.gpu = "failed";
    expect(sealedResponses(noGpu).detail).toMatch(/not a key the enclave verified/);
    expect(sealedResponses({ ...out, responses: [] }).ok).toBe(false);
    expect(sealedResponses({ outcome: "no_deal", model: {}, responses: [] }).ok).toBe(true);
  });

  it("names a run where one response signature does not recover, though the others do", async () => {
    const out = await a6Outcome() as Record<string, unknown> & { responses: { signature?: string }[] };
    out.responses[1]!.signature = "0x" + "00".repeat(65);
    const r = runSigners(JSON.stringify(out));
    expect(r.signers).toEqual(["0x3b753b4406613c5e70ae640508632b600424fa0c"]);
    expect(r.all).toBe(false);
    delete out.responses[1]!.signature;
    expect(runSigners(JSON.stringify(out)).all).toBe(false);
  });
});

describe("release 8 lines of the sealed check", () => {
  it("requires the agreement's model once the output names its protocol, and only then", async () => {
    const { sealedModel } = await import("../src/verify.js");
    const out = await a6Outcome();
    expect(sealedModel(out, "z-ai/glm-5.3-flash")).toEqual({ ok: true, detail: "" });
    const r8 = { ...out, protocol_sha256: "ab".repeat(32), model: { id: "z-ai/glm-5.3-flash" } };
    expect(sealedModel(r8, "z-ai/glm-5.3-flash")).toEqual({ ok: true, detail: "model z-ai/glm-5.3-flash as agreed" });
    expect(sealedModel({ ...r8, model: { id: "other/model" } }, "z-ai/glm-5.3-flash").ok).toBe(false);
    expect(sealedModel({ ...r8, model: null }, "z-ai/glm-5.3-flash").ok).toBe(false);
    expect(sealedModel({ ...r8, model: null, no_deal_reason: "BAD_INPUT" }, "z-ai/glm-5.3-flash").ok).toBe(true);
  });
});
