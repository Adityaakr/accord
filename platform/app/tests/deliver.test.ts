// "Deliver item" submits a hash that binds something: in a demo room the demo delivery document the app serves, else
// sha256 of the vendor's own file, with a URI the contract accepts.
import { describe, expect, it } from "vitest";
import { demoDelivery, sha256Hex } from "@accord/sdk";
import { demoEvidence, deliveryPageUrl, fileEvidenceHash, MAX_URI, uriProblem } from "../src/lib/deliver";

const AG = "a106.accord-v2.testnet";
const ORIGIN = "https://accordweb-production.up.railway.app";

describe("deliver evidence", () => {
  it("in a demo room is the served demo document's hash and URL", () => {
    const e = demoEvidence(AG, 2, ORIGIN);
    expect(e.hash).toBe(demoDelivery(AG, 2).hash);
    expect(e.hash).toBe(sha256Hex(demoDelivery(AG, 2).document));
    expect(e.uri).toBe(`${ORIGIN}/app/api/deliveries/${AG}/2`);
  });
  it("for a chosen file is sha256 of its exact bytes", () => {
    const bytes = new TextEncoder().encode("the deliverable\n");
    expect(fileEvidenceHash(bytes)).toBe(sha256Hex("the deliverable\n"));
    expect(fileEvidenceHash(bytes)).toMatch(/^[0-9a-f]{64}$/);
    expect(fileEvidenceHash(new Uint8Array([1]))).not.toBe(fileEvidenceHash(new Uint8Array([2])));
  });
  it("prefills the room's delivery page under the base path", () => {
    expect(deliveryPageUrl(AG, 0, ORIGIN)).toBe(`${ORIGIN}/app/deliveries/${AG}/0`);
  });
  it("accepts an http(s) URL the contract takes and says why it would not", () => {
    expect(uriProblem(deliveryPageUrl(AG, 0, ORIGIN))).toBeNull();
    expect(uriProblem("")).toMatch(/Give the URI/);
    expect(uriProblem("not a url")).toMatch(/not a URL/);
    expect(uriProblem("ftp://x.example/f")).toMatch(/https:\/\//);
    expect(uriProblem(`https://x.example/${"a".repeat(MAX_URI)}`)).toMatch(/longer than 300/);
  });
});
