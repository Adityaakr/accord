// Audit L3 F3 (finding 6): `verify` on an account the factory never created, running the release's exact code (anyone
// can `use_global_contract(hash)`), must fail; so must an agreement whose id, job keys, token, outlayer or keeper do not
// match its factory's release and config. A genuine agreement of either factory still verifies.
import { afterEach, describe, expect, it, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { verify } from "../src/verify.js";

/** A model key that signs like NEAR AI's TEE: EIP-191 over `<model>:<request_hash>:<response_hash>`. */
function modelKey(seed: number) {
  const priv = new Uint8Array(32).fill(seed);
  const address = `0x${bytesToHex(keccak_256(secp256k1.getPublicKey(priv, false).slice(1)).slice(12))}`;
  const sign = (text: string) => {
    const msg = utf8ToBytes(text);
    const digest = keccak_256(new Uint8Array([...utf8ToBytes(`\x19Ethereum Signed Message:\n${msg.length}`), ...msg]));
    const sig = secp256k1.sign(digest, priv);
    return `0x${bytesToHex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}`;
  };
  return { address, response: (n: number) => {
    const request_hash = "11".repeat(31) + n.toString(16).padStart(2, "0");
    const response_hash = "22".repeat(32);
    return { chat_id: `c${n}`, request_hash, response_hash, signer: address, signature: sign(`z-ai/glm-5.3-flash:${request_hash}:${response_hash}`) };
  } };
}

const HASH = "8wMuMRreZfLiVPNjcsPjB2ZkcJJwsKh56BsasVxdpEBN";
const KEY = { sealed_table: "ed25519:sealed", payee: "ed25519:payee", observer: "ed25519:observer" };
const CONFIG: Record<string, { token: string; outlayer: string; keeper: string }> = {
  "accord-v2.testnet": { token: "tusdc.accord-v1.testnet", outlayer: "outlayer.testnet", keeper: "accord-keeper.testnet" },
  "accord-usdc.testnet": { token: "3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af", outlayer: "outlayer.testnet", keeper: "accord-keeper.testnet" },
};
const job = (k: string) => ({ project: "accord-v1.testnet/x", wasm_hash: "7c83", signing_pubkey: k });

function view(id: number, factory: string, over: Record<string, unknown> = {}) {
  return {
    id, factory, release: 3, model: "z-ai/glm-5.3-flash", paid: "0", refusals: 0, observation_conflicts: 0,
    ...CONFIG[factory] ?? { token: "fake-usdc.testnet", outlayer: "rogue.testnet", keeper: "rogue.testnet" },
    jobs: { sealed_table: job(KEY.sealed_table), payee: job(KEY.payee), observer: job(KEY.observer) },
    ...over,
  };
}

function world(agreementView: Record<string, unknown>, registered: (factory: string, account: string) => boolean) {
  const release = {
    version: 3, mode: "Global", code_hash: HASH, mandate_pubkey: "02ab", model: "z-ai/glm-5.3-flash",
    sealed_table: { ...job(KEY.sealed_table), pubkey_task_id: 1 }, payee: job(KEY.payee), observer: job(KEY.observer),
  };
  const chain = {
    account: async () => ({ code_hash: "11111111111111111111111111111111", global_contract_hash: HASH }),
    accessKeys: async () => [],
    view: async (contract: string, method: string, args: { account: string }) => {
      if (method === "is_agreement") return registered(contract, args.account);
      throw new Error(`unexpected view ${contract}.${method}`);
    },
  };
  const deal = {
    get: async () => agreementView,
    sealedOutput: async () => null, commitments: async () => ({}), recipients: async () => [],
    receipts: async () => [], refusals: async () => [], exceptions: async () => [], items: async () => [],
  };
  const on = (factory: string) => ({
    factory, network: "testnet", chain, agreement: () => deal, onFactory: on,
    release: async () => release,
    config: async () => {
      const c = CONFIG[factory];
      if (!c) throw new Error(`${factory} does not exist`);
      return c;
    },
  });
  return on("accord-v2.testnet");
}

const code = async (account: string, w: ReturnType<typeof world>) => {
  const r = await verify(w as never, account);
  return r.checks.find((c) => c.name === "code")!;
};

describe("verify provenance", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a genuine agreement of either factory passes the code check", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const c1 = await code("a6.accord-v2.testnet", world(view(6, "accord-v2.testnet"), () => true));
    expect(c1.status, c1.detail).toBe("ok");
    const c2 = await code("a1.accord-usdc.testnet", world(view(1, "accord-usdc.testnet"), () => true));
    expect(c2.status, c2.detail).toBe("ok");
  });

  it("fails for an account no known factory created, running the release's code", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const r = await verify(world(view(1, "rogue.testnet"), () => false) as never, "scam-a7.testnet");
    expect(r.failed).toBeGreaterThan(0);
    const spoof = await code("scam-a7.testnet", world(view(7, "accord-v2.testnet"), () => false));
    expect(spoof.status).toBe("fail");
  });

  it("fails when the id is not a<n>.<factory>", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const c = await code("a7.accord-v2.testnet", world(view(6, "accord-v2.testnet"), () => true));
    expect(c.status).toBe("fail");
    expect(c.detail).toMatch(/a6\.accord-v2\.testnet/);
  });

  it("fails when a job key, the token, outlayer or keeper differ from the release and the factory's config", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const cases: Record<string, unknown>[] = [
      { jobs: { sealed_table: job("ed25519:attacker"), payee: job(KEY.payee), observer: job(KEY.observer) } },
      { jobs: { sealed_table: job(KEY.sealed_table), payee: job("ed25519:attacker"), observer: job(KEY.observer) } },
      { jobs: { sealed_table: job(KEY.sealed_table), payee: job(KEY.payee), observer: job("ed25519:attacker") } },
      { token: "fake-usdc.testnet" },
      { outlayer: "rogue.testnet" },
      { keeper: "rogue.testnet" },
    ];
    for (const over of cases) {
      const c = await code("a6.accord-v2.testnet", world(view(6, "accord-v2.testnet", over), () => true));
      expect(c.status, JSON.stringify(over)).toBe("fail");
    }
  });

  it("release: ok only when every job's run is proven; any failure fails; no proof leaves it not checked", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const w = () => world(view(6, "accord-v2.testnet"), () => true);
    const release = async (proof?: Parameters<typeof verify>[2]) =>
      (await verify(w() as never, "a6.accord-v2.testnet", proof)).checks.find((c) => c.name === "release")!;
    expect((await release()).status).toBe("not_checked");
    expect((await release({ releaseProof: async () => ({ status: "ok", detail: "proven" }) })).status).toBe("ok");
    expect((await release({ releaseProof: async (j) => ({ status: j.job === "payee" ? "fail" : "ok", detail: "d" }) })).status).toBe("fail");
    expect((await release({ releaseProof: async (j) => ({ status: j.job === "observer" ? "not_checked" : "ok", detail: "d" }) })).status).toBe("partial");
    expect((await release({ releaseProof: async () => { throw new Error("down"); } })).status).toBe("not_checked");
  });
  it("model: ok only when the hardware proof passes and the run's keys are keys it verified; otherwise partial or fail, never ok", async () => {
    const nonce = "ab".repeat(32);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ request_nonce: nonce }), { status: 200 }));
    const keys = [modelKey(1), modelKey(2)];
    const model = async (proof: Parameters<typeof verify>[2] = {}, signers: number[] = [0], forge = false) => {
      const w = world(view(6, "accord-v2.testnet"), () => true);
      const responses = signers.map((k, i) => ({ ...keys[k]!.response(i), ...(forge ? { response_hash: "33".repeat(32) } : {}) }));
      (w.agreement() as { sealedOutput: () => Promise<string | null> }).sealedOutput =
        async () => (signers.length ? JSON.stringify({ model: { id: "z-ai/glm-5.3-flash" }, responses }) : null);
      return (await verify(w as never, "a6.accord-v2.testnet", { nonce, ...proof })).checks.find((c) => c.name === "model")!;
    };
    const ok = async () => ({ status: "ok" as const, detail: "quotes verified", signers: [keys[0]!.address] });
    // no proof passed (a browser build): the nonce binding alone is partial, as before
    expect((await model()).status).toBe("partial");
    expect(await model({ modelProof: ok })).toMatchObject({ status: "ok" });
    expect((await model({ modelProof: ok })).detail).toContain("a key verified here");
    // the run was signed by a key that is not in today's verified set
    const rotated = await model({ modelProof: ok }, [0, 1]);
    expect(rotated.status).toBe("partial");
    expect(rotated.detail).toContain("not a key in today's report");
    // the recorded signer is a verified key, but the signature is over other bytes: it recovers to someone else
    const forged = await model({ modelProof: ok }, [0], true);
    expect(forged.status).toBe("partial");
    // nothing negotiated yet: the hardware is verified, with no run to tie to it
    expect(await model({ modelProof: ok }, [])).toMatchObject({ status: "ok" });
    expect((await model({ modelProof: async () => ({ status: "fail", detail: "model instance 1: TDX debug mode", signers: [] }) })).status).toBe("fail");
    expect((await model({ modelProof: async () => ({ status: "not_checked", detail: "timed out", signers: [] }) })).status).toBe("partial");
    expect((await model({ modelProof: async () => { throw new Error("down"); } })).status).toBe("partial");
    // a report that does not carry the nonce fails before any hardware check
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    expect((await model({ modelProof: ok })).status).toBe("fail");
  });
});
