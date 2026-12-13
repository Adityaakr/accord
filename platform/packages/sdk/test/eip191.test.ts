import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkResponses, recoverEip191, responseText } from "../src/eip191.js";

describe("eip191", () => {
  it("recovers a106's recorded responses", () => {
    const out = JSON.parse(JSON.parse(readFileSync("/private/tmp/claude-501/s/000829132865/scratchpad/probe/sealed106.json", "utf8")));
    for (const r of out.responses) expect(recoverEip191(responseText(out.model.id, r), r.signature)).toBe(r.signer);
    expect(checkResponses(out.model.id, out.responses, out.model.candidates.map((c: { signing_address: string }) => c.signing_address)).ok).toBe(true);
  });
});
