// The testnet try-it path: a faucet for a visitor's own account, a demo counterparty that plays the vendor and its
// authority in rooms opened against Accord's demo vendor, and a demo agent that pays one due item for the visitor.
//
// Every key here is one of Accord's own testnet demo accounts, read from the environment (never committed):
// FAUCET_*, DEMO_VENDOR_*, DEMO_AUTHORITY_*, and DEMO_AGENT_SEED. The visitor's own calls (create, seal, approve,
// fund, accept, install the agent key, revoke) are still signed by the visitor's wallet. The demo agent signs `act`
// as the agreement with the function-call key the buyer installed; it is never relayed.

import "server-only";
import { Account, KeyPair, KeyPairSigner, actions, type KeyPairString } from "near-api-js";
import { deriveAgentKey } from "./demokey";
import {
  KeySigner, demoDelivery, demoDeliveryPath, type AgreementClient, type AgreementView, type ItemView, type Mandate, type RecipientVersion,
} from "@accord/sdk";
import { accord, config } from "./accord";
import { unlessBusy } from "./rpcerror";

const YOCTO = 10n ** 24n;
import { FAUCET_NEAR_TARGET, faucetEmpty, isFaucetEmptyError } from "./faucetgrant";
import { queueReading } from "./tablequeue";
import { roomNoDeal } from "./nodeal";
import { noDealLine } from "@/lib/nodeal";
import { closeMove } from "@/lib/finish";
export { FAUCET_NEAR_TARGET };
/** Test USDC the faucet mints (6 decimals): enough for the suggested 40 tUSDC ceiling twice over. */
export const FAUCET_TUSDC = 100_000_000n;

export interface DemoConfig {
  vendor: string;
  authority: string;
  recipient: string;
  /** An account outside the agreement, for the redirect attempt. */
  stranger: string;
  domain: string;
}

export function demoConfig(): DemoConfig {
  return {
    vendor: process.env.DEMO_VENDOR_ACCOUNT || "halcyon-demo.testnet",
    authority: process.env.DEMO_AUTHORITY_ACCOUNT || "halcyon-auth.testnet",
    recipient: process.env.DEMO_RECIPIENT || "halcyon-mm.testnet",
    stranger: process.env.DEMO_STRANGER || "halcyon-markets.testnet",
    domain: process.env.DEMO_DOMAIN || process.env.DEMO_VENDOR_DOMAIN || "accordweb-production.up.railway.app",
  };
}

/** Which parts of the try-it path this server can run; the page says plainly what is missing. */
export function demoReady(): { faucet: boolean; counterparty: boolean; agent: boolean } {
  return {
    faucet: config().network === "testnet" && !!process.env.FAUCET_ACCOUNT && !!process.env.FAUCET_KEY,
    counterparty: config().network === "testnet" && !!process.env.DEMO_VENDOR_KEY && !!process.env.DEMO_AUTHORITY_KEY,
    agent: config().network === "testnet" && !!agentSecretSource(),
  };
}

// The demo vendor's mandate: the Halcyon procurement preset (fixtures/companies/halcyon/procurement.vendor.json),
// embedded so the standalone server does not need the fixtures folder.
export const DEMO_VENDOR_MANDATE: Mandate = {
  kind: "procurement",
  role: "vendor",
  shared: { capabilities: "Halcyon Markets builds market data pipelines and reporting for token treasuries." },
  limits: {
    min_total: "30000000", target_total: "38000000", min_items: 2, max_items: 4, min_due_offset_secs: 60,
    max_acceptance_window_secs: 604800,
  },
  instructions: "Hold close to target. Concede once if the buyer gives a reason. Never go below the floor.",
};

// The demo vendor's mandate in a Circle USDC room (fixtures/companies/halcyon/usdc-procurement.vendor.json): the same
// vendor, sized so the whole deal fits one drip of Circle's faucet (about 20 USDC per address every 1 to 2 hours).
export const DEMO_VENDOR_MANDATE_USDC: Mandate = {
  kind: "procurement",
  role: "vendor",
  shared: { capabilities: "Halcyon Markets builds market data pipelines and reporting for token treasuries." },
  limits: {
    min_total: "12000000", target_total: "16000000", min_items: 2, max_items: 4, min_due_offset_secs: 60,
    max_acceptance_window_secs: 604800,
  },
  instructions: "Settled in Circle's testnet USDC. Hold close to target. Concede once if the buyer gives a reason. Never go below the floor.",
};

/** True if this room was created by the Circle USDC factory (ACCORD_FACTORY_USDC). */
export function isCircleRoom(a: AgreementView): boolean {
  return config().currencies.find((c) => c.factory === a.factory)?.id === "usdc";
}

const signerFor = (account: string, key: string | undefined) => {
  if (!key) throw new Error(`the demo key for ${account} is not configured`);
  return new KeySigner(account, key, accord().chain);
};

function as(role: "vendor" | "authority", id: string): AgreementClient {
  const d = demoConfig();
  const s = role === "vendor" ? signerFor(d.vendor, process.env.DEMO_VENDOR_KEY) : signerFor(d.authority, process.env.DEMO_AUTHORITY_KEY);
  return accord().withSigner(s).agreement(id);
}

// ---- the demo agent's key ------------------------------------------------------------------------------------

function agentSecretSource(): string | null {
  const s = process.env.DEMO_AGENT_SEED || process.env.ACCORD_SESSION_SECRET;
  return s && s.length >= 32 ? s : null;
}

/** The demo agent's ed25519 key for one agreement, derived from the server's seed; the same every time. */
export function demoAgentKey(agreement: string, generation: number): { publicKey: string; secretKey: string } {
  const src = agentSecretSource();
  if (!src) throw new Error("the demo agent is not configured (DEMO_AGENT_SEED)");
  return deriveAgentKey(src, agreement, generation);
}

/** The agreement as the demo agent: signs as the agreement account with the key the buyer installed. */
export function demoAgent(agreement: string, generation: number): AgreementClient {
  const k = demoAgentKey(agreement, generation);
  return accord().withSigner(new KeySigner(agreement, k.secretKey, accord().chain)).agreement(agreement);
}

// ---- the faucet ------------------------------------------------------------------------------------------------

function faucetAccount(): Account {
  const id = process.env.FAUCET_ACCOUNT, key = process.env.FAUCET_KEY;
  if (!id || !key) throw new Error("the faucet is not configured");
  return new Account(id, accord().chain.provider, new KeyPairSigner(KeyPair.fromString(key as KeyPairString)));
}

export interface Balances { near: string; tusdc: string }

/**
 * The account's NEAR and test USDC as the chain says them. A fresh account that does not exist yet has 0 of each; a
 * read that could not be made (every endpoint busy) throws, because a 0 there would show a visitor funds they have
 * not lost and make the faucet send what the account already holds (1 Dec 2026: `funded 2.35 NEAR · 0.00 tUSDC`
 * after a mint that had landed).
 */
export async function balances(account: string): Promise<Balances> {
  const a = accord();
  const { token } = await a.config();
  const [info, ft] = await Promise.all([
    a.chain.account(account).catch(unlessBusy(null)),
    a.chain.view<string>(token, "ft_balance_of", { account_id: account }).catch(unlessBusy("0")),
  ]);
  // viewAccount returns the amount as a bigint in near-api-js 7
  return { near: String(info?.amount ?? "0"), tusdc: String(ft ?? "0") };
}

/** The faucet's own account and liquid NEAR, for /status; null when no faucet is configured here. */
export async function faucetStatus(): Promise<{ account: string; near: bigint } | null> {
  const id = process.env.FAUCET_ACCOUNT;
  if (!demoReady().faucet || !id) return null;
  const info = await accord().chain.account(id);
  return { account: id, near: BigInt(String(info.amount ?? "0")) };
}

/**
 * Sends `yocto` NEAR from the faucet to each account in order that does not already hold it (a transfer to a fresh
 * implicit account creates it).
 * Used to give a tender winner's three keys just enough NEAR for their own gas. Returns the transaction hashes.
 */
export async function faucetGrants(grants: { account: string; yocto: bigint }[]): Promise<string[]> {
  const f = faucetAccount();
  const own = await accord().chain.account(f.accountId);
  const need = grants.reduce((t, g) => t + g.yocto, 0n);
  if (BigInt(String(own.amount ?? "0")) < need + DRIP_GAS_RESERVE * BigInt(grants.length)) throw faucetEmpty();
  const hashes: string[] = [];
  for (const g of grants) {
    // an account that already holds its grant (an earlier, interrupted send) is not funded twice; one that does not
    // exist yet holds 0, and a busy read stops here rather than counting as 0
    const have = await accord().chain.account(g.account).then((a) => BigInt(String(a.amount ?? "0")), unlessBusy(0n));
    if (have >= g.yocto) continue;
    const r = await f.signAndSendTransaction({ receiverId: g.account, actions: [actions.transfer(g.yocto)], waitUntil: "FINAL" });
    hashes.push((r as { transaction: { hash: string } }).transaction.hash);
  }
  return hashes;
}

/** `balances` is null when the reads after the drip found the network busy: what was sent is still in `sent` and `txs`. */
export interface FaucetResult { sent: { near: string | null; tusdc: string | null }; txs: { label: string; hash: string }[]; balances: Balances | null }

/** The balances after a drip, or null when they could not be read: the drip itself has landed either way. */
const balancesAfter = (account: string): Promise<Balances | null> => balances(account).catch(() => null);

/** Leaves room for the transfer's own gas when checking the faucet's balance. */
const DRIP_GAS_RESERVE = 10n ** 22n;

/**
 * Tops `account` up to 2.35 NEAR and 100 tUSDC, sending only what it lacks. `nearOnly` skips the test USDC: a visitor
 * settling in Circle USDC that already holds enough of it needs only NEAR.
 */
export async function drip(account: string, opts: { nearOnly?: boolean } = {}): Promise<FaucetResult> {
  const f = faucetAccount();
  const { token } = await accord().config();
  const before = await balances(account);
  const txs: { label: string; hash: string }[] = [];
  let near: string | null = null, tusdc: string | null = null;
  const needNear = FAUCET_NEAR_TARGET - BigInt(before.near);
  if (needNear > 0n) {
    const own = await accord().chain.account(f.accountId);
    if (BigInt(String(own.amount ?? "0")) < needNear + DRIP_GAS_RESERVE) throw faucetEmpty();
    try {
      const r = await f.signAndSendTransaction({ receiverId: account, actions: [actions.transfer(needNear)], waitUntil: "FINAL" });
      txs.push({ label: "testnet NEAR", hash: (r as { transaction: { hash: string } }).transaction.hash });
    } catch (e) {
      throw isFaucetEmptyError(e) ? faucetEmpty() : e;
    }
    near = needNear.toString();
  }
  if (opts.nearOnly) return { sent: { near, tusdc }, txs, balances: await balancesAfter(account) };
  const needUsdc = FAUCET_TUSDC - BigInt(before.tusdc);
  if (needUsdc > 0n) {
    const r = await f.signAndSendTransaction({
      receiverId: token,
      actions: [actions.functionCall("mint", { account_id: account, amount: needUsdc.toString() }, 30_000_000_000_000n, 0n)],
      waitUntil: "FINAL",
    });
    txs.push({ label: "test USDC", hash: (r as { transaction: { hash: string } }).transaction.hash });
    tusdc = needUsdc.toString();
  }
  return { sent: { near, tusdc }, txs, balances: await balancesAfter(account) };
}

// ---- the demo counterparty ------------------------------------------------------------------------------------

export interface Step {
  /** What the counterparty did, or null when it waited. */
  did: string | null;
  /** What happens next, in words: whose move it is. */
  next: string;
  tx: string | null;
  /** True when the visitor (the buyer) has the next move. */
  yourMove: boolean;
}

const wait = (next: string, yourMove = false): Step => ({ did: null, next, tx: null, yourMove });
/** The accounts OutLayer's contract lists as waiting on the same worker, for a held step's line: the delay is checkable. */
const waitingToo = (senders: string[]): string =>
  senders.length ? ` Waiting on the same shared worker right now: ${senders.slice(0, 8).join(", ")}${senders.length > 8 ? ` and ${senders.length - 8} more` : ""}.` : "";
const done = (did: string, tx: string, next: string): Step => ({ did, next, tx, yourMove: false });

const live = (v: RecipientVersion) => !["ProofFailed", "Superseded", "Cancelled"].includes(v.status);

/** True if this room was opened against Accord's demo vendor and authority. */
export function isDemoRoom(a: AgreementView): boolean {
  const d = demoConfig();
  return a.vendor === d.vendor && a.vendor_authority === d.authority;
}

/** Reads the room and makes the vendor's (or its authority's) next valid move, if there is one. */
export async function counterpartyStep(id: string): Promise<Step> {
  const d = demoConfig();
  const reader = accord().agreement(id);
  const a = await reader.get();
  if (!isDemoRoom(a)) throw Object.assign(new Error("this room's vendor is not Accord's demo vendor"), { status: 403 });

  const circle = isCircleRoom(a);
  if (a.state === "NoDeal") {
    // the cause the chain recorded: the Sealed Table's signed reason, or OutLayer's own log in each attempt
    return wait(noDealLine(await roomNoDeal(id, a.outlayer).catch(() => null), a.release, circle ? "USDC" : "tUSDC"));
  }
  if (a.state === "Cancelled") return wait("This room was cancelled. Its spare NEAR (the creation deposit) goes back to the buyer with withdraw_near: Finish on Try it does it.");
  if (a.state === "Settled") return wait("This room is settled. Nothing left to do.");

  if (a.state === "Sealed") {
    const c = await reader.commitments();
    if (!c.vendor) {
      const r = await as("vendor", id).sealMandate(circle ? DEMO_VENDOR_MANDATE_USDC : DEMO_VENDOR_MANDATE, { role: "vendor" });
      return done(circle ? "Sealed the vendor's mandate (Halcyon procurement preset, Circle USDC)" : "Sealed the vendor's mandate (Halcyon procurement preset)", r.txHash,
        c.buyer ? "Both mandates are sealed. Start the negotiation next." : "Your move: seal your mandate.");
    }
    if (!c.buyer) return wait("Your move: seal your mandate. The vendor's is sealed.", true);
    if (typeof a.negotiation === "object" && "Ready" in a.negotiation) {
      // three attempts, each answered inside one yield: hold while OutLayer's worker is behind
      const q = (await queueReading(a.outlayer))?.queue ?? null;
      if (q?.slow) return wait(`Both mandates are sealed. OutLayer's enclave worker is answering late (none of its newest ${q.unanswered} requests is answered, the oldest made ${q.sinceSecs} s ago), so the negotiation is held: the keeper starts it when the queue clears, within 15 minutes at most, so an attempt is not wasted.${waitingToo(q.senders)}`);
      const tx = await as("vendor", id).startNegotiation();
      return done("Started the negotiation in the Sealed Table", tx.txHash, "The Sealed Table is negotiating. It usually takes about a minute.");
    }
    return wait("The Sealed Table is negotiating inside the enclave. It usually takes about a minute.");
  }

  if (a.state === "Attested") {
    if (!a.approvals.vendor && a.terms_hash) {
      const tx = await as("vendor", id).approveTerms(a.terms_hash);
      return done("Approved the terms as the vendor", tx.txHash, a.approvals.buyer ? "Both sides approved." : "Your move: read the terms and approve them.");
    }
    return wait("Your move: read the terms and approve them.", true);
  }

  // Executing.
  const versions = await reader.recipients();
  const current = versions.filter(live).at(-1) ?? null;
  if (!a.recipient && !current) {
    // The Payee job runs on OutLayer too: a proposal made while its worker is behind would end `ProofFailed`.
    const q = (await queueReading(a.outlayer))?.queue ?? null;
    if (q?.slow) return wait(`OutLayer's enclave worker is answering late (none of its newest ${q.unanswered} requests is answered, the oldest made ${q.sinceSecs} s ago), so the vendor proposes its recipient when the queue clears: the Payee job's proof would otherwise be lost to a late answer.${waitingToo(q.senders)}`);
    const tx = await as("vendor", id).proposeRecipient(d.recipient, d.domain);
    return done(`Proposed ${d.recipient} as the recipient on ${d.domain}`, tx.txHash, "The Payee job is checking the domain. It takes about a minute.");
  }
  if (current && current.status !== "Active") {
    if (current.status === "Proposed") return wait("The Payee job is checking the recipient on the vendor's domain.");
    if (current.status === "Proven") {
      const tx = await as("authority", id).approveRecipient(current.version);
      return done(`Approved recipient ${current.account} as the vendor's authority`, tx.txHash, "Your move: accept the recipient.");
    }
    if (current.status === "AuthorityApproved") return wait("Your move: accept the recipient.", true);
    if (current.status === "Accepted") {
      if (current.active_at && current.active_at > a.now) {
        return wait(`The recipient change is in its timelock until ${new Date(current.active_at * 1000).toISOString().slice(11, 19)} UTC.`);
      }
      const tx = await as("vendor", id).activateRecipient(current.version);
      return done(`Activated recipient ${current.account} after its timelock`, tx.txHash, "The recipient is active.");
    }
  }

  if (BigInt(a.funded) < BigInt(a.total)) {
    return wait(circle ? "Your move: fund the escrow with Circle testnet USDC (faucet.circle.com, network NEAR Testnet)." : "Your move: fund the escrow with test USDC.", true);
  }

  const items = await reader.items();
  // One item at a time, in order: the vendor delivers the next one once the last is accepted and paid. A payment
  // waits for the buyer's acceptance (or the acceptance window), not for the item's due date, so a test room does
  // not have to wait days.
  const waiting = items.find((it) => it.status === "Delivered");
  if (waiting) return wait(`Your move: accept delivery ${waiting.id}.`, true);
  const eligible = items.find((it) => it.status === "Eligible");
  if (eligible) {
    if (!a.agent_key && a.revoked_keys > 0) {
      return wait("The agent's key is revoked: anything it signs is rejected by the network. Finish on Try it closes the room and returns the test funds, or start the demo agent again with a new key.", true);
    }
    // with the demo agent's own key installed, the agent pays on its own (server/demoagent.ts agentTick)
    if (a.agent_key && a.agent_key === demoAgentKey(id, a.revoked_keys).publicKey) return wait(`Item ${eligible.id} is eligible: the agent is paying it.`);
    return wait(a.agent_key
      ? `Item ${eligible.id} is eligible, but the installed key is not the demo agent's, so it cannot pay. Your move: revoke that key, then start the demo agent.`
      : "Your move: start the demo agent; it pays the accepted item on its own.", true);
  }
  const next = items
    .filter((it: ItemView) => it.status === "Open" && !it.delivery && it.evidence === "DeliveryAccepted")
    .sort((x, y) => x.id - y.id)[0];
  if (next) {
    const evidence = demoDelivery(id, next.id);
    const tx = await as("vendor", id).submitDelivery(next.id, evidence.hash, `https://${d.domain}${demoDeliveryPath(id, next.id)}`);
    return done(`Submitted delivery for item ${next.id}`, tx.txHash, `Your move: accept delivery ${next.id}, then let the agent pay it.`);
  }
  return wait("The vendor has delivered every item. Nothing left for it to do.");
}

// ---- closing a test room early --------------------------------------------------------------------------------

/**
 * The demo vendor's side of an early close the buyer asked for (`mutual_close`): it joins, which closes the room, then
 * steps `close` until the room is settled (one eligible item per call, then the refund). Only rooms opened against
 * the demo vendor, and only after the buyer asked on chain, so nobody can end someone else's room through it.
 */
export async function vendorClose(id: string, opts: { maxSteps?: number; pause?: (ms: number) => Promise<void> } = {}): Promise<{ state: string; txs: string[] }> {
  const reader = accord().agreement(id);
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const txs: string[] = [];
  for (let step = 0; step < (opts.maxSteps ?? 8); step++) {
    const a = await reader.get();
    if (step === 0 && !isDemoRoom(a)) throw Object.assign(new Error("this room's vendor is not Accord's demo vendor"), { status: 403 });
    const move = closeMove(a);
    if (move === "done") return { state: a.state, txs };
    if (typeof move === "object") throw Object.assign(new Error(move.refuse), { status: 409 });
    if (move === "wait") { await pause(2000); continue; }
    // the vendor pays the gas; mutual_close carries enough for the close it triggers
    const tx = move === "join" ? await as("vendor", id).mutualClose() : await as("vendor", id).close();
    txs.push(tx.txHash);
    await pause(1500);
  }
  return { state: (await reader.get()).state, txs };
}

/** `cancel` as Accord's demo vendor, for the stale room sweep (server/sweep.ts); the contract allows it only before
 * `Executing`, and only rooms opened against the demo vendor are ever passed here. */
export async function vendorCancel(id: string): Promise<string> {
  return (await as("vendor", id).cancel()).txHash;
}
