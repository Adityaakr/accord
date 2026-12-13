// The website's sample receipts (apps/web/public/receipts, offered on /verify) are exactly what the builder makes from
// the recorded fixtures, so they can be rebuilt byte for byte: node scripts/write-sample-receipts.mjs.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyReceipt } from "../src/receipt.js";
import { receiptsOf } from "./receiptfixtures.js";

const SAMPLES = [
  { fixture: "a13-revoke", event: "agent_key_revoked", file: "a13-revoke.receipt.json" },
  { fixture: "a6", event: "terms_proposed", file: "a6-negotiation.receipt.json" },
];

describe("website sample receipts", () => {
  for (const s of SAMPLES) {
    it(`${s.file} matches the receipt built from ${s.fixture}`, async () => {
      const r = (await receiptsOf(s.fixture)).find((x) => x.record.event === s.event)!;
      const onDisk = readFileSync(new URL(`../../../../apps/web/public/receipts/${s.file}`, import.meta.url), "utf8");
      expect(onDisk).toBe(`${JSON.stringify(r, null, 2)}\n`);
      expect(verifyReceipt(JSON.parse(onDisk)).ok).toBe(true);
    });
  }
});
