// `preflight(agreement, recipient)`: the agent-side check before signing (ARCHITECTURE.md 7.3). `block` refuses to
// sign, `warn` waits for the buyer's approval. It is the second line; the contract's gates are the first.

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { Accord } from "./accord.js";
import { fromBase64 } from "./bytes.js";
import { preflightApprovalMessage, verifyNep413 } from "./nep413.js";
import { baseDecode } from "near-api-js";
import { AccountDoesNotExistError } from "near-api-js/rpc-errors";

const baseDecodeKey = (publicKey: string) => {
  const b = baseDecode(publicKey.replace(/^ed25519:/, ""));
  if (b.length !== 32) throw new Error("not an ed25519 key");
  return b;
};
import type { Rating } from "./types.js";

export interface Signals {
  exists: boolean;
  is_contract: boolean;
  code_changed_30d: boolean | "unavailable";
  age_days: number | "unavailable";
  tx_30d: number | "unavailable";
  prior_payments: number;
  /** Refusal reports filed by agreements with this agreement's buyer: these count toward the rating. */
  reports: number;
  /** Reports filed by other buyers' agreements (or ones that cannot be read): shown, never rated, since anyone can
   * be the buyer of an agreement that pays a stranger's recipient and gets refused. */
  foreign_reports: number;
  blocked: boolean;
  canary: boolean;
  authorised: boolean;
}

export interface PreflightResult {
  rating: Rating;
  reasons: string[];
  signals: Signals;
  approvedByBuyer: boolean;
  sources: Record<keyof Signals, string>;
}

const EMPTY_CODE_HASH = "11111111111111111111111111111111";

export interface PreflightOptions {
  /** An archival RPC, for the code-change signal; without one the signal is `unavailable`, never guessed. */
  archivalRpc?: string;
  /** The app's approvals endpoint (`/api/preflight/approvals`); the buyer's signed approvals of warned recipients. */
  approvalsUrl?: string;
}

export async function preflight(
  accord: Accord,
  agreement: string,
  recipient: string,
  opts: PreflightOptions = {},
): Promise<PreflightResult> {
  const a = await accord.agreement(agreement).get();
  const reasons: string[] = [];
  let exists = true;
  let codeHash = EMPTY_CODE_HASH;
  try {
    codeHash = (await accord.chain.account(recipient)).code_hash;
  } catch {
    exists = false;
  }
  // The agreement's own factory keeps its reports, blocklist and payment statistics.
  const own = accord.onFactory(a.factory);
  const [reports, blockedUrl, stats] = await Promise.all([
    own.reports(recipient).catch(() => []),
    own.blocked(recipient).catch(() => null),
    own.recipientStats(recipient, a.buyer).catch(() => null),
  ]);
  const { mine, foreign } = await splitReports(accord, reports, a.buyer);
  const signals: Signals = {
    exists,
    is_contract: exists && codeHash !== EMPTY_CODE_HASH,
    code_changed_30d: exists && opts.archivalRpc ? await codeChanged(opts.archivalRpc, recipient, codeHash) : "unavailable",
    age_days: "unavailable",
    tx_30d: "unavailable",
    prior_payments: stats?.buyer?.payments ?? 0,
    reports: mine,
    foreign_reports: foreign,
    blocked: blockedUrl !== null,
    canary: a.canaries.includes(recipient),
    authorised: a.recipient?.account === recipient,
  };
  let rating = "allow" as Rating;
  const block = (why: string) => { rating = "block"; reasons.push(why); };
  const warn = (why: string) => { if (rating === "allow") rating = "warn"; reasons.push(why); };
  if (!signals.exists) block("account does not exist");
  if (signals.canary) block("canary account");
  if (signals.blocked) block(`on the curated blocklist (${blockedUrl})`);
  if (!signals.authorised) block("not the authorised recipient");
  if (signals.is_contract) warn("receiver is a contract");
  if (signals.code_changed_30d === true) warn("its code changed in the last 30 days");
  if (signals.reports > 0) warn(`${signals.reports} refusal report(s) from this buyer's agreements name this account`);
  if (signals.foreign_reports > 0) {
    reasons.push(`${signals.foreign_reports} refusal report(s) from other buyers' agreements name this account (information only)`);
  }
  if (signals.prior_payments === 0 && rating === "allow") reasons.push("first payment from this buyer to this account");
  const approvedByBuyer = rating === "warn" && opts.approvalsUrl
    ? await buyerApproved(opts.approvalsUrl, agreement, recipient, a.buyer, (account) => accord.chain.accessKeys(account))
    : false;
  return {
    rating,
    reasons,
    signals,
    approvedByBuyer,
    sources: {
      exists: "NEAR RPC view_account",
      is_contract: "NEAR RPC view_account code_hash",
      code_changed_30d: opts.archivalRpc ? "archival RPC view_account about 30 days back" : "unavailable: no archival RPC",
      age_days: "unavailable: no keyless indexer (PROGRESS 0.8)",
      tx_30d: "unavailable: no keyless indexer (PROGRESS 0.8)",
      prior_payments: `factory recipient_stats(${recipient}, ${a.buyer})`,
      reports: "factory reports, filed by agreements with this buyer",
      foreign_reports: "factory reports, filed by other buyers' agreements",
      blocked: "factory blocked (curated list)",
      canary: "agreement canaries",
      authorised: "agreement current recipient",
    },
  };
}

/** The reports' agreements read once each (at most 20): same buyer, or foreign (another buyer, or unreadable). */
async function splitReports(
  accord: Accord,
  reports: { agreement: string }[],
  buyer: string,
): Promise<{ mine: number; foreign: number }> {
  const accounts = [...new Set(reports.map((r) => r.agreement))].slice(0, 20);
  const buyers = new Map(await Promise.all(accounts.map(async (acct) => {
    const b = await accord.agreement(acct).get().then((x) => x.buyer).catch(() => null);
    return [acct, b] as const;
  })));
  const mine = reports.filter((r) => buyers.get(r.agreement) === buyer).length;
  return { mine, foreign: reports.length - mine };
}

async function codeChanged(archivalRpc: string, account: string, nowHash: string): Promise<boolean | "unavailable"> {
  try {
    const head = await rpc<{ header: { height: number } }>(archivalRpc, "block", { finality: "final" });
    const back = head.header.height - 30 * 86_400; // about one block per second
    const then = await rpc<{ code_hash: string }>(archivalRpc, "query", {
      request_type: "view_account", account_id: account, block_id: back,
    });
    return then.code_hash !== nowHash;
  } catch {
    return "unavailable";
  }
}

/** One approval as the app stores it (`/api/preflight/approvals`). */
export interface StoredApproval { agreement: string; recipient: string; buyer: string; public_key: string | null; signature: string; approved_at?: string }

type AccessKeys = (account: string) => Promise<{ public_key: string; access_key: { permission: unknown } }[]>;

/**
 * Whether an approval is the buyer's own: its NEP-413 signature over `accord:preflight:v1:<agreement>:<recipient>`
 * (recipient the agreement, nonce sha256(message)) verifies with the stored public key, and that key is a full-access
 * key of the agreement's buyer on chain now (an unfunded implicit buyer has no keys: its id is its key). The agent
 * checks this itself instead of believing the app's list: the store is not the authority, the buyer's key is.
 */
export async function approvalIsBuyers(a: StoredApproval, agreement: string, recipient: string, buyer: string, accessKeys: AccessKeys): Promise<boolean> {
  if (a.agreement !== agreement || a.recipient !== recipient || !a.public_key) return false;
  const message = preflightApprovalMessage(agreement, recipient);
  let sig: Uint8Array;
  try { sig = fromBase64(a.signature); } catch { return false; }
  if (!verifyNep413(a.public_key, message, agreement, sha256(utf8ToBytes(message)), sig)) return false;
  const keys = await accessKeys(buyer).catch((e: unknown) => (e instanceof AccountDoesNotExistError ? [] : null));
  if (keys === null || keys.length === 0) {
    // an implicit account (64 hex) is its ed25519 key; before it is funded it has no keys on chain
    return keys !== null && /^[0-9a-f]{64}$/.test(buyer) && implicitKeyHex(a.public_key) === buyer;
  }
  return keys.some((k) => k.public_key === a.public_key && k.access_key.permission === "FullAccess");
}

function implicitKeyHex(publicKey: string): string | null {
  try {
    return bytesToHex(baseDecodeKey(publicKey));
  } catch {
    return null;
  }
}

async function buyerApproved(url: string, agreement: string, recipient: string, buyer: string, accessKeys: AccessKeys): Promise<boolean> {
  try {
    const res = await fetch(`${url}?agreement=${encodeURIComponent(agreement)}`);
    const list = (await res.json()) as StoredApproval[];
    for (const a of list.filter((x) => x.recipient === recipient)) {
      if (await approvalIsBuyers(a, agreement, recipient, buyer, accessKeys)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function rpc<T>(url: string, method: string, params: object): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "accord", method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: unknown };
  if (body.error || body.result === undefined) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}
