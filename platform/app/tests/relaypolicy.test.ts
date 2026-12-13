// The relayer's policy as data (server/delegate.ts): RELAY_RULES is the one table rejectDelegate enforces and
// relayPolicyRecord seals, so a change to what the relayer carries changes the sealed record.
import { describe, expect, it } from "vitest";
import { KeyPair, KeyPairSigner, actions, buildDelegateAction, encodeSignedDelegate } from "near-api-js";
import { commitValue } from "@accord/sdk";
import { RELAY_RULES, decodeSignedDelegate, rejectDelegate, relayPolicyRecord, type RelayRules } from "../src/server/delegate";

const relayer = { account: "relay.accord-v2.testnet", public_key: "ed25519:x" };
const FACTORY = "accord-v2.testnet";
const TOKEN = "tusdc.accord-v1.testnet";
const HEIGHT = 1_000_000n;
const TGAS = 1_000_000_000_000n;

async function signed(receiverId: string, method: string, deposit = 0n) {
  const kp = KeyPair.fromRandom("ed25519");
  const da = buildDelegateAction({
    senderId: "visitor.testnet", receiverId, actions: [actions.functionCall(method, {}, 100n * TGAS, deposit)],
    nonce: 1n, maxBlockHeight: HEIGHT + 100n, publicKey: kp.getPublicKey(),
  });
  const { signedDelegate } = await new KeyPairSigner(kp).signDelegateAction(da);
  return decodeSignedDelegate(Buffer.from(encodeSignedDelegate(signedDelegate)).toString("base64"));
}

const noClose: RelayRules = { ...RELAY_RULES, agreement: { ...RELAY_RULES.agreement, except: ["act", "close"] } };

describe("relayer policy record", () => {
  it("states the pairs, the board and that act is never carried", () => {
    const r = relayPolicyRecord({ factory: FACTORY, token: TOKEN, board: "tender-v2.accord-v2.testnet" }, relayer);
    expect(r.pairs).toEqual([{ factory: FACTORY, token: TOKEN }]);
    expect(r.carries.agreement).toEqual({ methods: "any", except: ["act"], min_deposit_yocto: "0", max_deposit_yocto: "1" });
    expect(r.carries.token).toMatchObject({ methods: ["ft_transfer_call"], min_deposit_yocto: "1", max_deposit_yocto: "1", into: "own-factory-agreement" });
    expect(r.board).toBe("tender-v2.accord-v2.testnet");
  });

  it("hashes differently when a factory pair is added, so the change is sealed", () => {
    const a = relayPolicyRecord({ factory: FACTORY, token: "t" }, relayer);
    const b = relayPolicyRecord({ factory: FACTORY, token: "t", pairs: [{ factory: "accord-usdc.testnet", token: "u" }] }, relayer);
    expect(commitValue(a)).not.toBe(commitValue(b));
    expect(commitValue(a)).toBe(commitValue(relayPolicyRecord({ factory: FACTORY, token: "t" }, relayer)));
  });

  it("enforces the table it seals: a method the table forbids is refused, and the sealed record changes with it", async () => {
    const close = await signed(`a4.${FACTORY}`, "close");
    expect(rejectDelegate(close, { factory: FACTORY, token: TOKEN, height: HEIGHT })).toBeNull();
    expect(rejectDelegate(close, { factory: FACTORY, token: TOKEN, height: HEIGHT, rules: noClose })).toMatch(/never carries close/);
    expect(rejectDelegate(await signed(`a4.${FACTORY}`, "act"), { factory: FACTORY, token: TOKEN, height: HEIGHT })).toMatch(/never carries act/);
    const before = relayPolicyRecord({ factory: FACTORY, token: TOKEN }, relayer);
    const after = relayPolicyRecord({ factory: FACTORY, token: TOKEN, rules: noClose }, relayer);
    expect(after.carries.agreement.except).toEqual(["act", "close"]);
    expect(commitValue(after)).not.toBe(commitValue(before));
  });

  it("refuses a deposit above the table's cap on the board", async () => {
    const link = await signed("tender-v2.accord-v2.testnet", "link_agreement", 1n);
    const p = { factory: FACTORY, token: TOKEN, height: HEIGHT, board: "tender-v2.accord-v2.testnet" };
    expect(rejectDelegate(link, p)).toMatch(/attaches no NEAR/);
    expect(rejectDelegate(link, { ...p, rules: { ...RELAY_RULES, board: { ...RELAY_RULES.board, max_deposit: 1n } } })).toBeNull();
  });
});
