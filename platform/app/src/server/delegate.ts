// NEP-366 signed delegate actions: decode the base64 borsh a wallet returns from `signDelegateActions`, and decide
// whether Accord's relayer will pay the gas to submit it. Pure functions (no server-only) so they are testable; the
// broadcast lives in ./relay.ts.
//
// The relayer only carries calls into Accord: `create_agreement` on a configured factory, any call on one of that
// factory's agreement accounts (the contract checks who may call what), and `ft_transfer_call` on a factory's own
// token when it funds one of that factory's agreements (never a token into another factory's agreement). With the
// optional second pair (Circle USDC) there are two factories, each with its own token. Each delegate holds exactly
// one function call. The relayer pays any NEAR a delegate attaches (NEP-366),
// so it carries calls that attach at most 1 yoctoNEAR; calls that attach more are signed and paid by the person's wallet.

import { deserialize } from "borsh";
import { SCHEMA } from "near-api-js";

const TGAS = 1_000_000_000_000n;
/** Gas the relayer will buy for one call: the most any Accord call asks for. */
export const MAX_GAS = 300n * TGAS;
/** How far ahead a delegate may expire, in blocks (about two hours on testnet); wallets ask for a few hundred. */
export const MAX_AHEAD = 7200n;

export interface FunctionCallShape {
  methodName: string;
  args: Uint8Array;
  gas: bigint;
  deposit: bigint;
}

export interface DecodedDelegate {
  delegateAction: {
    senderId: string;
    receiverId: string;
    actions: Array<Record<string, unknown>>;
    nonce: bigint;
    maxBlockHeight: bigint;
    publicKey: unknown;
  };
  signature: unknown;
}

/** Decodes a base64 borsh `SignedDelegate`; throws on anything that is not one. */
export function decodeSignedDelegate(b64: string): DecodedDelegate {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length > 16_384 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error("not a signed delegate action");
  }
  try {
    return deserialize(SCHEMA.SignedDelegate, Buffer.from(b64, "base64")) as DecodedDelegate;
  } catch {
    throw new Error("not a signed delegate action");
  }
}

/** One factory and the token it settles in (its on-chain `config().token`). */
export interface FactoryPair {
  factory: string;
  token: string;
}

export interface RelayPolicy {
  /** The default pair (ACCORD_FACTORY and its token). */
  factory: string;
  token: string;
  /** Further pairs, each kept apart from the others: a token only funds agreements of its own factory. */
  pairs?: FactoryPair[];
  /** The chain's current block height. */
  height: bigint;
  /** The tender board: its buyer's link_agreement (no deposit) is carried, nothing else on it. */
  board?: string;
  /** What is carried on each kind of receiver; RELAY_RULES unless given. */
  rules?: RelayRules;
}

/** One kind of receiver: the methods carried there ("any" but `except`) and the deposit a call may attach, in yoctoNEAR. */
export interface CarryRule {
  methods: readonly string[] | "any";
  except: readonly string[];
  min_deposit: bigint;
  max_deposit: bigint;
}

export interface RelayRules {
  factory: CarryRule;
  agreement: CarryRule;
  board: CarryRule;
  /** A token transfer is carried only into an agreement of the token's own factory. */
  token: CarryRule & { into: "own-factory-agreement" };
}

/**
 * The relayer's carry rules: `rejectDelegate` enforces exactly these and `relayPolicyRecord` seals exactly these. The
 * relayer pays any NEAR a delegate attaches (NEP-366), so no call attaches more than 1 yoctoNEAR, and it never carries
 * act: the contract identifies the agent by the signing key, and a relayer's key would stand in for it.
 */
export const RELAY_RULES: RelayRules = {
  factory: { methods: ["create_agreement"], except: [], min_deposit: 0n, max_deposit: 1n },
  agreement: { methods: "any", except: ["act"], min_deposit: 0n, max_deposit: 1n },
  board: { methods: ["link_agreement"], except: [], min_deposit: 0n, max_deposit: 0n },
  token: { methods: ["ft_transfer_call"], except: [], min_deposit: 1n, max_deposit: 1n, into: "own-factory-agreement" },
};

/** Why `rule` refuses a call of `method` attaching `deposit` on the receiver it covers (`where`), or null. */
function carryRefusal(rule: CarryRule, method: string, deposit: bigint, where: string): string | null {
  if (rule.except.includes(method)) return `the relayer never carries ${method}; the agent signs it with its own key`;
  if (rule.methods !== "any" && !rule.methods.includes(method)) return `the relayer carries ${rule.methods.join(", ")} only on ${where}`;
  if (deposit >= rule.min_deposit && deposit <= rule.max_deposit) return null;
  if (rule.max_deposit === 0n) return `${method} attaches no NEAR`;
  if (rule.min_deposit === rule.max_deposit) return `${method} takes exactly ${rule.max_deposit} yoctoNEAR`;
  if (deposit > rule.max_deposit) return `the relayer attaches at most ${rule.max_deposit} yoctoNEAR; sign a call that attaches NEAR in your wallet`;
  return `${method} takes at least ${rule.min_deposit} yoctoNEAR`;
}

/** Every pair the policy allows, the default first. */
export function policyPairs(p: RelayPolicy): FactoryPair[] {
  return [{ factory: p.factory, token: p.token }, ...(p.pairs ?? [])].filter((x) => x.factory && x.token);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const agreementPattern = (factory: string) => new RegExp(`^a[0-9]+\\.${escape(factory)}$`);

function jsonArgs(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Why the relayer will not submit this delegate, or null when it will. */
export function rejectDelegate(d: DecodedDelegate, p: RelayPolicy): string | null {
  const da = d.delegateAction;
  if (da.maxBlockHeight <= p.height) return "this signed request has expired; sign it again";
  if (da.maxBlockHeight > p.height + MAX_AHEAD) return "this signed request expires too far ahead";
  if (da.senderId === da.receiverId) return "a delegate must call a contract, not the sender";
  if (da.actions.length !== 1) return "the relayer carries exactly one call";
  const call = da.actions[0]?.functionCall as FunctionCallShape | undefined;
  if (!call || Object.keys(da.actions[0] ?? {}).length !== 1) return "the relayer carries function calls only";
  if (call.gas <= 0n || call.gas > MAX_GAS) return "the call asks for more gas than the relayer pays";

  const rules = p.rules ?? RELAY_RULES;
  const pairs = policyPairs(p);
  if (pairs.some((x) => x.factory === da.receiverId)) return carryRefusal(rules.factory, call.methodName, call.deposit, "the factory");
  if (pairs.some((x) => agreementPattern(x.factory).test(da.receiverId))) return carryRefusal(rules.agreement, call.methodName, call.deposit, "an agreement");
  if (p.board && da.receiverId === p.board) return carryRefusal(rules.board, call.methodName, call.deposit, "the tender board");
  const own = pairs.filter((x) => x.token === da.receiverId);
  if (own.length) {
    const why = carryRefusal(rules.token, call.methodName, call.deposit, "the token");
    if (why) return why;
    const args = jsonArgs(call.args);
    const into = typeof args?.receiver_id === "string" ? args.receiver_id : null;
    if (!into || !own.some((x) => agreementPattern(x.factory).test(into))) {
      if (into && pairs.some((x) => agreementPattern(x.factory).test(into))) {
        return "this token does not settle that agreement; each factory's agreements take only its own token";
      }
      return "the relayer only carries token transfers into an Accord agreement";
    }
    return null;
  }
  return "the relayer only carries calls into Accord";
}

/**
 * What the relayer will carry, as data: sealed into the receipt log as `service:relayer#policy` whenever it changes
 * (./relay.ts), so a change to who the relayer pays gas for is on the record. `carries` is the rules table
 * `rejectDelegate` enforces, written out as JSON.
 */
export function relayPolicyRecord(p: Omit<RelayPolicy, "height">, relayer: { account: string; public_key: string }) {
  const rules = p.rules ?? RELAY_RULES;
  const rule = (r: CarryRule) => ({ methods: r.methods, except: r.except, min_deposit_yocto: r.min_deposit.toString(), max_deposit_yocto: r.max_deposit.toString() });
  return {
    relayer,
    pairs: policyPairs({ ...p, height: 0n }),
    board: p.board ?? null,
    max_gas: MAX_GAS.toString(),
    max_ahead_blocks: MAX_AHEAD.toString(),
    one_call_per_delegate: true,
    carries: { factory: rule(rules.factory), agreement: rule(rules.agreement), board: rule(rules.board), token: { ...rule(rules.token), into: rules.token.into } },
  };
}

export type Status = { SuccessValue?: string; SuccessReceiptId?: string; Failure?: unknown };
interface RawOutcome { id: string; outcome: { executor_id: string; receipt_ids: string[]; status: Status } }
export interface RawTx { status: Status; transaction: { hash: string }; transaction_outcome: RawOutcome; receipts_outcome: RawOutcome[] }

/**
 * The outer transaction's status only says the relayer's receipt ran. The user's call is the receipt the delegate
 * spawned on its receiver; follow its result (through any promise chain) and report that as the status, so the app
 * reads the call's own success, value and failure.
 */
export function innerStatus(tx: RawTx, receiverId: string): Status {
  const byId = new Map(tx.receipts_outcome.map((o) => [o.id, o]));
  const delegateReceipt = byId.get(tx.transaction_outcome.outcome.receipt_ids[0] ?? "");
  if (!delegateReceipt) return tx.status;
  if (delegateReceipt.outcome.status.Failure !== undefined) return delegateReceipt.outcome.status;
  let o = delegateReceipt.outcome.receipt_ids.map((id) => byId.get(id)).find((x) => x?.outcome.executor_id === receiverId);
  if (!o) return tx.status;
  for (let i = 0; i < 16 && o.outcome.status.SuccessReceiptId; i++) {
    const next = byId.get(o.outcome.status.SuccessReceiptId);
    if (!next) break;
    o = next;
  }
  return o.outcome.status;
}

// ---- reading a relayed transaction back (GET /api/relay/status) ----

/** The `tx` RPC answer for a relayed transaction, as far as the status route reads it. */
export interface RelayedTx extends RawTx {
  final_execution_status?: string;
  transaction: { hash: string; signer_id?: string; receiver_id?: string; actions?: unknown[] };
}

/** The receiver of the delegate inside a relayed transaction (the contract the user called), or null. */
export function delegateReceiver(tx: RelayedTx): string | null {
  for (const a of tx.transaction.actions ?? []) {
    const r = (a as { Delegate?: { delegate_action?: { receiver_id?: unknown } } })?.Delegate?.delegate_action?.receiver_id;
    if (typeof r === "string") return r;
  }
  return null;
}

/**
 * The words for a failure of the relayer's own transaction (the delegate itself did not run: its key is gone, its
 * nonce is used, it expired). Names the nearcore error kind as it is, such as `DelegateActionAccessKeyError` with
 * `AccessKeyNotFound`, so the caller can tell a revoked or deleted key from anything else.
 */
export function outerFailureMessage(failure: unknown): string {
  const f = failure as { ActionError?: { kind?: unknown }; InvalidTxError?: unknown };
  const kind = f?.ActionError?.kind ?? f?.InvalidTxError ?? failure;
  if (typeof kind === "string") return kind;
  const name = kind && typeof kind === "object" ? Object.keys(kind)[0] : undefined;
  const detail = name ? JSON.stringify((kind as Record<string, unknown>)[name]) : JSON.stringify(kind);
  return `${name ?? "the relayed transaction failed"}${detail && detail !== "{}" && detail !== "null" ? ` ${detail.slice(0, 300)}` : ""}`;
}

export type RelayRead = { final: false; status: string } | { final: true; outcome: RawTx };

/**
 * What the status route answers for one `tx` read. Not final yet: keep polling. Final: the outcome with the user's own
 * call as its status (innerStatus), as the old waiting route returned it. The relayer's own transaction failed: throws
 * with nearcore's error kind, as near-api-js did when the route waited. Throws (404) for a transaction that is not
 * this relayer's for this sender, so the route reports only relayed calls.
 */
export function readRelayed(tx: RelayedTx, o: { relayer: string; sender: string }): RelayRead {
  const t = tx.transaction;
  if ((t.signer_id && t.signer_id !== o.relayer) || (t.receiver_id && t.receiver_id !== o.sender)) {
    throw Object.assign(new Error("not a relayed transaction of this sender"), { status: 404 });
  }
  const s = tx.final_execution_status ?? "FINAL";
  if (s !== "FINAL" || !tx.transaction_outcome || !tx.receipts_outcome) return { final: false, status: s };
  if (tx.status && typeof tx.status === "object" && tx.status.Failure !== undefined) {
    throw Object.assign(new Error(outerFailureMessage(tx.status.Failure)), { status: 502 });
  }
  const receiver = delegateReceiver(tx);
  return { final: true, outcome: { ...tx, status: receiver ? innerStatus(tx, receiver) : tx.status } };
}

/** nearcore's answer for a hash it has not seen (yet): a relayed call still on its way, not an error. */
export const isUnknownTx = (e: unknown): boolean =>
  (e as Error)?.name === "UnknownTransactionError" || /UNKNOWN_TRANSACTION|^Unknown transaction/i.test(String((e as Error)?.message ?? e));
