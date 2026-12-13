// The relayer's policy as data (server/delegate.ts relayPolicyRecord), sealed into the receipt log when it changes.
import { describe, expect, it } from "vitest";
import { commitValue } from "@accord/sdk";
import { relayPolicyRecord } from "../src/server/delegate";

const relayer = { account: "relay.accord-v2.testnet", public_key: "ed25519:x" };

describe("relayer policy record", () => {
  it("states the pairs, the board and that act is never carried", () => {
    const r = relayPolicyRecord({ factory: "accord-v2.testnet", token: "tusdc.accord-v1.testnet", board: "tender-v2.accord-v2.testnet" }, relayer);
    expect(r.pairs).toEqual([{ factory: "accord-v2.testnet", token: "tusdc.accord-v1.testnet" }]);
    expect(r.carries.agreement.methods).toBe("any except act");
    expect(r.board).toBe("tender-v2.accord-v2.testnet");
  });

  it("hashes differently when a factory pair is added, so the change is sealed", () => {
    const a = relayPolicyRecord({ factory: "accord-v2.testnet", token: "t" }, relayer);
    const b = relayPolicyRecord({ factory: "accord-v2.testnet", token: "t", pairs: [{ factory: "accord-usdc.testnet", token: "u" }] }, relayer);
    expect(commitValue(a)).not.toBe(commitValue(b));
    expect(commitValue(a)).toBe(commitValue(relayPolicyRecord({ factory: "accord-v2.testnet", token: "t" }, relayer)));
  });
});
