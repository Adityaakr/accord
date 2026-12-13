// The agent re-checks the buyer's approval of a warned recipient itself: the NEP-413 signature must verify with the
// stored key, and that key must be a full-access key of the agreement's buyer. A row the store holds is not enough.
// Approvals are signed by near-api-js's NEP-413 signer (what a wallet does), not by the SDK's own digest.
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { Account, baseEncode, type KeyPairString } from "near-api-js";
import { signMessage } from "near-api-js/nep413";
import { describe, expect, it } from "vitest";
import { approvalIsBuyers, fromBase64, preflightApprovalMessage, toBase64, verifyNep413, type StoredApproval } from "../src/index.js";

const A = "a7.accord-v2.testnet", R = "halcyon-mm.testnet", BUYER = "northwind.testnet";
const priv = new Uint8Array(32).fill(7);
const pub = `ed25519:${baseEncode(ed25519.getPublicKey(priv))}`;
const secret = `ed25519:${baseEncode(new Uint8Array([...priv, ...ed25519.getPublicKey(priv)]))}` as KeyPairString;
const message = preflightApprovalMessage(A, R);

/** A wallet's NEP-413 signature (nonce sha256(message)), base64 as the app stores it. */
async function signed(m = message, recipient = A): Promise<string> {
  const account = new Account(BUYER, "http://127.0.0.1:9", secret);
  const s = await signMessage({ signerAccount: account, payload: { message: m, recipient, nonce: sha256(utf8ToBytes(m)) } });
  expect(s.publicKey.toString()).toBe(pub);
  return toBase64(s.signature);
}
const approval = async (o: Partial<StoredApproval> = {}): Promise<StoredApproval> => ({ agreement: A, recipient: R, buyer: BUYER, public_key: pub, signature: await signed(), ...o });
const keys = (permission: unknown = "FullAccess", key = pub) => async () => [{ public_key: key, access_key: { permission } }];

describe("buyer approvals the agent believes", () => {
  it("accepts the buyer's own full-access key signing this agreement and recipient", async () => {
    expect(await approvalIsBuyers(await approval(), A, R, BUYER, keys())).toBe(true);
    expect(verifyNep413(pub, message, A, sha256(utf8ToBytes(message)), fromBase64(await signed()))).toBe(true);
  });

  it("refuses a missing key, a bad signature, another message, a function-call key or a key the buyer does not hold", async () => {
    expect(await approvalIsBuyers(await approval({ public_key: null }), A, R, BUYER, keys())).toBe(false);
    expect(await approvalIsBuyers(await approval({ signature: await signed(preflightApprovalMessage(A, "attacker.testnet")) }), A, R, BUYER, keys())).toBe(false);
    expect(await approvalIsBuyers(await approval({ signature: await signed(message, "other.testnet") }), A, R, BUYER, keys())).toBe(false);
    expect(await approvalIsBuyers(await approval(), A, "attacker.testnet", BUYER, keys())).toBe(false);
    expect(await approvalIsBuyers(await approval(), A, R, BUYER, keys({ FunctionCall: { receiver_id: A, method_names: [] } }))).toBe(false);
    expect(await approvalIsBuyers(await approval(), A, R, BUYER, keys("FullAccess", "ed25519:11111111111111111111111111111111"))).toBe(false);
    expect(await approvalIsBuyers(await approval(), A, R, BUYER, async () => { throw new Error("rpc down"); })).toBe(false);
  });

  it("an unfunded implicit buyer (no keys yet) is its own key", async () => {
    const implicit = bytesToHex(ed25519.getPublicKey(priv));
    expect(await approvalIsBuyers(await approval({ buyer: implicit }), A, R, implicit, async () => [])).toBe(true);
    expect(await approvalIsBuyers(await approval(), A, R, "f".repeat(64), async () => [])).toBe(false);
  });
});
