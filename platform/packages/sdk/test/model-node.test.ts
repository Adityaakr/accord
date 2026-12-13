import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { judgeInstances, nrasVerdict, verifyNrasJwt, type InstanceCheck } from "../src/model-node.js";

const inst = (label: string, o: Partial<InstanceCheck> = {}): InstanceCheck =>
  ({ label, signingAddress: "0xaa", tdx: true, tcb: "UpToDate", gpu: label === "gateway" ? "absent" : "ok", failures: [], ...o });

describe("judgeInstances", () => {
  it("is ok when the gateway and every model instance verified, and names each signing key once", () => {
    const r = judgeInstances(inst("gateway", { signingAddress: "0xgw" }), [inst("model instance 1"), inst("model instance 2"), inst("model instance 3", { signingAddress: "0xbb" })]);
    expect(r.status).toBe("ok");
    expect(r.signers).toEqual(["0xaa", "0xbb"]); // the gateway's key is not a model key
    expect(r.detail).toContain("3 model instances");
  });
  it("fails, with no verified key, when one instance of a shared key did not verify", () => {
    const r = judgeInstances(inst("gateway"), [inst("model instance 1"), inst("model instance 2", { tdx: false, failures: ["TDX debug mode"] })]);
    expect(r).toMatchObject({ status: "fail", signers: [] });
    expect(r.detail).toContain("model instance 2: TDX debug mode");
  });
  it("fails when a model instance has no GPU evidence, and when NVIDIA rejects it", () => {
    expect(judgeInstances(inst("gateway"), [inst("model instance 1", { gpu: "absent" })]).status).toBe("fail");
    expect(judgeInstances(inst("gateway"), [inst("model instance 1", { gpu: "failed", failures: ["NRAS did not accept the GPU evidence (HTTP 200)"] })]).status).toBe("fail");
  });
  it("fails when the gateway's quote did not verify", () => {
    expect(judgeInstances(inst("gateway", { tdx: false, failures: ["TCB status OutOfDate"] }), [inst("model instance 1")]).status).toBe("fail");
  });
  it("is not checked, never ok, when the checks could not run (a service unreachable)", () => {
    const r = judgeInstances(inst("gateway"), [inst("model instance 1", { gpu: "failed", failures: ["NRAS error: fetch failed"] })]);
    expect(r).toMatchObject({ status: "not_checked", signers: [] });
  });
  it("is not checked when the report lists no model instance", () => {
    expect(judgeInstances(inst("gateway"), []).status).toBe("not_checked");
  });
});

describe("NRAS token signature", () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "nv-test-1" };
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const token = (claims: object, kid = "nv-test-1", key = pair.privateKey) => {
    const head = `${b64({ alg: "ES384", kid })}.${b64(claims)}`;
    return `${head}.${sign("sha384", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  };
  const jwks = (async () => new Response(JSON.stringify({ keys: [jwk] }))) as unknown as typeof fetch;
  const url = (n: number) => `https://jwks.test/${n}`;

  it("accepts a token signed by a published key whose overall result is true", async () => {
    expect(await nrasVerdict([["JWT", token({ "x-nvidia-overall-att-result": true })]], jwks, url(1))).toEqual({ accepted: true });
  });
  it("refuses a forged, unknown-key or negative token, and says when the keys cannot be read", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey;
    expect((await nrasVerdict([["JWT", token({ "x-nvidia-overall-att-result": true }, "nv-test-1", other)]], jwks, url(2))).why).toMatch(/does not verify/);
    expect((await nrasVerdict([["JWT", token({ "x-nvidia-overall-att-result": true }, "nv-gone")]], jwks, url(3))).why).toMatch(/not one NVIDIA publishes/);
    expect((await nrasVerdict([["JWT", token({ "x-nvidia-overall-att-result": false })]], jwks, url(4))).accepted).toBe(false);
    const forged = token({ "x-nvidia-overall-att-result": false }).split(".");
    forged[1] = b64({ "x-nvidia-overall-att-result": true });
    expect((await nrasVerdict([["JWT", forged.join(".")]], jwks, url(5))).why).toMatch(/does not verify/);
    const down = (async () => { throw new Error("fetch failed"); }) as unknown as typeof fetch;
    expect((await verifyNrasJwt(token({}), down, url(6)))).toMatchObject({ ok: false, unreachable: true, why: expect.stringMatching(/^NRAS keys error:/) });
  });
});
