import { describe, expect, it } from "vitest";
import { checkResponses, recoverEip191, responseText, type ResponseRecord } from "../src/eip191.js";
import { receiptsOf } from "./receiptfixtures.js";

describe("EIP-191 recovery of NEAR AI's response signatures", () => {
  it("recovers every response a6's Sealed Table recorded, and refuses a changed text", async () => {
    const r = (await receiptsOf("a6")).find((x) => x.record.event === "terms_proposed")!;
    const out = JSON.parse(r.evidence.job_output!) as { model: { id: string; candidates: { signing_address: string }[] }; responses: ResponseRecord[] };
    for (const x of out.responses) expect(recoverEip191(responseText(out.model.id, x), x.signature)).toBe(x.signer);
    expect(checkResponses(out.model.id, out.responses, out.model.candidates.map((c) => c.signing_address)).ok).toBe(true);
    expect(checkResponses(out.model.id, out.responses, ["0x0000000000000000000000000000000000000001"]).ok).toBe(false);
    const x = out.responses[0]!;
    expect(recoverEip191(responseText("another/model", x), x.signature)).not.toBe(x.signer);
    expect(recoverEip191("text", "0x1234")).toBeNull();
  });
});
