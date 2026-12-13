// `make deploy-notary`: the receipt log's anchor (contracts/notary) on testnet, as a sub-account of the factory account
// with no access key (create, fund and deploy in one transaction, no AddKey), so nobody can change its code or the
// checkpoints it holds. It needs no initialisation. Testnet only; a new build ships as a new account (ACCORD_NOTARY).
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Account, JsonRpcProvider, KeyPair, KeyPairSigner, actions, type KeyPairString } from "near-api-js";
import { loadEnv, repoRoot } from "../services/agent/src/config.ts";

loadEnv();
const env = process.env;
const need = (k: string) => env[k] || (() => { throw new Error(`set ${k} in .env`); })();
if ((env.NEAR_NETWORK ?? "testnet") !== "testnet") throw new Error("deploy-notary signs on testnet only");

const RPC = env.NEAR_RPC_URL || "https://test.rpc.fastnear.com";
const FACTORY = need("ACCORD_FACTORY");
const NOTARY = env.ACCORD_NOTARY || `notary.${FACTORY}`;
if (!NOTARY.endsWith(`.${FACTORY}`)) throw new Error(`ACCORD_NOTARY must be a sub-account of ${FACTORY}`);
const provider = new JsonRpcProvider({ url: RPC });
const factory = new Account(FACTORY, provider, new KeyPairSigner(KeyPair.fromString(need("FACTORY_KEY") as KeyPairString)));
const code = readFileSync(`${repoRoot()}/target/wasm/notary.wasm`);

const exists = await provider.viewAccount({ accountId: NOTARY }).then(() => true, () => false);
if (exists) {
  console.log(`deploy-notary: ${NOTARY} already exists; nothing to do (a new build needs a new ACCORD_NOTARY name)`);
} else {
  const r = await factory.signAndSendTransaction({
    receiverId: NOTARY,
    // 2 NEAR: the code's storage stake (about 1.35 NEAR for 134 KB) plus margin; each checkpoint pays its own storage
    actions: [actions.createAccount(), actions.transfer(2_000_000_000_000_000_000_000_000n), actions.deployContract(code)],
    waitUntil: "FINAL",
  });
  console.log(`deploy-notary: ${NOTARY} created with no access key, tx ${(r as { transaction: { hash: string } }).transaction.hash}`);
}
const keys = await provider.viewAccessKeyList({ accountId: NOTARY }).catch(() => ({ keys: [] as unknown[] }));
console.log(`  code sha256 (local build) ${createHash("sha256").update(code).digest("hex")}`);
console.log(`  access keys on ${NOTARY}: ${(keys as { keys: unknown[] }).keys.length}`);
console.log(`  set ACCORD_NOTARY=${NOTARY} for the keeper to checkpoint the receipt log`);
