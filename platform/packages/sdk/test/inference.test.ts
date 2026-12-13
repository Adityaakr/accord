// NEAR AI completions captured for the receipt log (src/inference.ts), over a stubbed fetch: hashes of the exact bytes,
// and the provider's signature kept only when it covers exactly them.
import { describe, expect, it } from "vitest";
import { inferenceRecord, nearAiCompletion } from "../src/inference.js";
import { sha256Hex } from "../src/hash.js";

const MODEL = "z-ai/glm-5.3-flash";
const answer = JSON.stringify({ id: "chat-1", choices: [{ message: { content: "draft" } }] });

function stub(sig: (expected: string) => unknown, sigStatus = 200) {
  const calls: string[] = [];
  let sent = "";
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push(String(url));
    if (String(url).endsWith("/chat/completions")) {
      sent = String(init?.body);
      return new Response(answer, { status: 200 });
    }
    const expected = `${MODEL}:${sha256Hex(sent)}:${sha256Hex(answer)}`;
    return new Response(JSON.stringify(sig(expected)), { status: sigStatus });
  }) as typeof fetch;
  return { f, calls, sent: () => sent };
}

const opts = (f: typeof fetch) => ({ apiKey: "k", model: MODEL, body: { messages: [{ role: "user", content: "hi" }] }, fetch: f, sleep: async () => undefined });

describe("NEAR AI completion capture", () => {
  it("hashes the exact request and response and keeps a matching signature", async () => {
    const s = stub((text) => ({ text, signature: "0xabc", signing_address: "0xABCD", signing_algo: "ecdsa" }));
    const c = await nearAiCompletion(opts(s.f));
    expect(c.request_hash).toBe(sha256Hex(s.sent()));
    expect(c.response_hash).toBe(sha256Hex(answer));
    expect(c.chat_id).toBe("chat-1");
    expect(c.provider_signature).toMatchObject({ signature: "0xabc", signing_address: "0xabcd" });
    expect(s.calls[1]).toContain("/signature/chat-1?model=z-ai%2Fglm-5.3-flash&signing_algo=ecdsa");
    const r = inferenceRecord(c, { ref: "tender:1#item:1", model: MODEL, systemPrompt: "be brief", actor: { service: "app" } });
    expect(r).toMatchObject({ schema: "accord.inference.v1", prompt_hash: sha256Hex("be brief"), request_hash: c.request_hash });
    expect(JSON.stringify(r)).not.toContain("hi");
  });

  it("drops a signature over other bytes", async () => {
    const s = stub(() => ({ text: `${MODEL}:${"0".repeat(64)}:${"0".repeat(64)}`, signature: "0xabc", signing_address: "0x1" }));
    expect((await nearAiCompletion(opts(s.f))).provider_signature).toBeNull();
  });

  it("records no signature when NEAR AI has none", async () => {
    const s = stub(() => ({}), 404);
    const c = await nearAiCompletion(opts(s.f));
    expect(c.provider_signature).toBeNull();
    expect(s.calls.filter((u) => u.includes("/signature/"))).toHaveLength(3);
  });
});
