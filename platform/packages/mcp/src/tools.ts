// The MCP tools (INTERFACES.md section 12). Each tool is a name, a description, a zod input shape, what it needs
// from the environment, and a handler over injected dependencies. No input ever carries a key: the agent key and
// the principal key come from the environment only.

import { z } from "zod";
import {
  NOT_AN_AGREEMENT, guardedPay, isAccountId, type ActResult, type AgreementClient, type AgreementRecord, type Mandate, type PreflightResult,
  TENDER_TOKENS, receiptsIn, verifyReceipt, type AccordReceipt, type TenderJob, type TxResult,
  type VerifyReport,
} from "@accord/sdk";

export type Needs = "nothing" | "agent" | "principal" | "bidder";

/** Read access to one agreement; the SDK's `AgreementClient` satisfies it. */
export type AgreementReader = Pick<AgreementClient, "get" | "terms" | "items" | "dueItems" | "refusals" | "receipts">;

export interface McpDeps {
  listAgreements(party?: string): Promise<AgreementRecord[]>;
  agreement(id: string): AgreementReader;
  preflight(agreement: string, recipient: string): Promise<PreflightResult>;
  verify(agreement: string): Promise<VerifyReport>;
  /** The token's `ft_metadata` symbol (`tUSDC` for the test token, `USDC` for Circle's). */
  tokenSymbol?(token: string): Promise<string>;
  /** Present only when ACCORD_AGENT_KEY and AGENT_AGREEMENT are set; signs as the agreement account. */
  agent?: {
    agreement: string;
    publicKey: string;
    pay(p: { item: number; amount: string; recipient: string; memo?: string }): Promise<ActResult>;
    requestException(e: { item: number; amount: string; waiveEvidence: boolean; reason: string }): Promise<ActResult>;
  };
  /** Builds `accord.receipt.v1` receipts from public chain data (an archival RPC); keyless, read only. */
  receipts?: {
    forTransaction(agreement: string, tx: string, o?: { only?: { receiptId: string; logIndex: number } }): Promise<AccordReceipt[]>;
  };
  /** The open tender board (contracts/tender-board): read only. */
  tender?: { board: string; jobs(limit?: number): Promise<TenderJob[]>; job(id: number): Promise<TenderJob | null> };
  /**
   * Present only when ACCORD_BIDDER_SEED is set: bids with that ed25519 key through the app's relay (no NEAR needed).
   * The price and salt of each sealed bid are kept in a 0600 file until the reveal; only the commitment is sent.
   */
  bidder?: {
    id: string;
    bid(job: number, price: string, agent: string): Promise<{ bidder: string; commitment: string; tx: string; kept: string }>;
    reveal(job: number): Promise<{ tx: string; price: string }>;
    award(job: number): Promise<{ tx: string }>;
  };
  /**
   * Present only when ACCORD_RECEIPT_LOG is set: each call to a tool that signs is sealed there (./receipts.ts), with
   * the model ACCORD_AGENT_MODEL names as the one deciding.
   */
  receiptLog?: { append(record: import("@accord/sdk").LogRecord): Promise<unknown>; actor: import("@accord/sdk").Actor; model: string | null };
  /** Present only when ACCORD_PRINCIPAL_KEY and ACCORD_PRINCIPAL_ACCOUNT are set. */
  principal?: {
    account: string;
    sealMandate(agreement: string, mandate: Mandate, role: "buyer" | "vendor"): Promise<{ commitment: string; txHash: string }>;
    approveTerms(agreement: string, termsHash: string): Promise<TxResult>;
    submitDelivery(agreement: string, item: number, evidenceHash: string, uri: string): Promise<TxResult>;
    proposeRecipient(agreement: string, account: string, domain: string): Promise<TxResult>;
  };
}

export interface ToolDef {
  name: string;
  description: string;
  needs: Needs;
  input: z.ZodRawShape;
  run(args: Record<string, unknown>, deps: McpDeps): Promise<unknown>;
}

// The SDK's account id rules, so a malformed id (`bogus..x`) is refused here instead of reaching the RPC.
const account = z.string().refine(isAccountId,
  "not a NEAR account id (2 to 64 lowercase letters, digits, - and _, in parts joined by single dots)");
const baseUnits = z.string().regex(/^\d+$/, "a decimal string in the token's base units (USDC: 6 decimals, \"12000000\" is 12.00)");
const hex64 = z.string().regex(/^[0-9a-f]{64}$/, "64 lowercase hex");
const limit = z.number().int().min(1).max(100).optional();
/** accord_list_agreements returns this many agreements when no `limit` is given. */
export const LIST_DEFAULT = 25;

/** Circle's USDC on NEAR (mainnet, testnet); the unit when a token's metadata cannot be read. */
const CIRCLE_USDC = new Set([
  "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
  "3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af",
]);

export function guessUnit(token: string): string {
  if (/^tusdc\./.test(token)) return "tUSDC";
  if (CIRCLE_USDC.has(token)) return "USDC";
  return `units of ${token}`;
}

export interface TokenUnit {
  /** The NEP-141 account the agreement settles in. */
  account: string;
  /** Its `ft_metadata` symbol: `tUSDC` is the test token (no value), `USDC` is Circle's testnet USDC. */
  symbol: string;
  decimals: number;
}

/** The agreement's own token and its unit, so an agent never reports test-token amounts as USDC. */
async function unitOf(d: McpDeps, token: string, decimals = 6): Promise<TokenUnit> {
  let symbol = "";
  if (d.tokenSymbol) {
    try {
      symbol = (await d.tokenSymbol(token)).trim();
    } catch {
      symbol = "";
    }
  }
  return { account: token, symbol: symbol || guessUnit(token), decimals };
}

async function unitFor(d: McpDeps, agreement: string): Promise<TokenUnit | null> {
  try {
    return await unitOf(d, (await d.agreement(agreement).get()).token);
  } catch {
    return null;
  }
}

function txOut(tx: TxResult) {
  return { txHash: tx.txHash, ok: tx.ok, value: tx.value, events: tx.events, failure: tx.failure ?? null };
}

function agentFor(deps: McpDeps, agreement: string) {
  const a = deps.agent;
  if (!a) throw new Error("payment tools need ACCORD_AGENT_KEY and AGENT_AGREEMENT");
  if (a.agreement !== agreement) throw new Error(`the agent key signs only for ${a.agreement}`);
  return a;
}

function principalFor(deps: McpDeps) {
  if (!deps.principal) throw new Error("principal tools need ACCORD_PRINCIPAL_KEY and ACCORD_PRINCIPAL_ACCOUNT");
  return deps.principal;
}

const mandateShape = z.object({
  kind: z.enum(["procurement", "market-making"]),
  role: z.enum(["buyer", "vendor"]),
  shared: z.record(z.string(), z.unknown()),
  limits: z.record(z.string(), z.unknown()),
  instructions: z.string(),
});

const tenderOf = (d: McpDeps) => {
  if (!d.tender) throw new Error("the tender board is not configured on this server");
  return d.tender;
};
const bidderOf = (d: McpDeps) => {
  if (!d.bidder) throw new Error("bidding needs ACCORD_BIDDER_SEED (64 hex) in this server's environment");
  return d.bidder;
};
const jobId = z.number().int().min(1);
/** Each job with its token's symbol and decimals: prices and the budget are base units of THAT token. */
const withToken = (j: TenderJob) => {
  const t = TENDER_TOKENS.find((x) => x.id === j.token);
  return { ...j, token_info: t ? { symbol: t.symbol, decimals: t.decimals } : { symbol: null, decimals: null } };
};

const receiptsOf = (d: McpDeps) => {
  if (!d.receipts) throw new Error("building receipts is not configured on this server");
  return d.receipts;
};
const txHash = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a NEAR transaction hash (base58)");
const receiptObject = z.record(z.string(), z.unknown());

export const TOOLS: ToolDef[] = [
  {
    name: "accord_tender_jobs",
    description: "Open tenders on the board, newest first: a buyer's job, its public budget (base units of the job's token; token_info gives its symbol and decimals: 6 for tUSDC and USDC, 24 for NEAR), its phase (open, revealing, closed, awarded, no_valid_bid, linked, cancelled), the sealed bids (price null until revealed), the winner and the linked Accord agreement.",
    needs: "nothing",
    input: { limit: z.number().int().min(1).max(50).optional() },
    run: async (a, d) => {
      const t = tenderOf(d);
      return { board: t.board, jobs: (await t.jobs((a.limit as number | undefined) ?? 20)).map(withToken) };
    },
  },
  {
    name: "accord_tender_job",
    description: "One tender job with its bids. While the job is open every price is hidden; the winner's key becomes the vendor of an ordinary Accord agreement, linked here once the buyer opens it.",
    needs: "nothing",
    input: { job: jobId },
    run: async (a, d) => {
      const t = tenderOf(d);
      const j = await t.job(a.job as number);
      if (!j) throw new Error(`no job ${a.job as number} on ${t.board}`);
      return { board: t.board, job: withToken(j) };
    },
  },
  {
    name: "accord_tender_bid",
    description: "Submit a sealed bid on an open job, signed with this server's bidder key (ACCORD_BIDDER_SEED). `price` is base units of the job's token: read token_info.decimals from accord_tender_job first (tUSDC and USDC: 6, so \"34500000\" is 34.50; NEAR: 24, so \"2500000000000000000000000\" is 2.5). A 6-decimal price on a NEAR job is a near-zero bid. Only a hash of the price leaves this machine until the reveal; the relay pays the gas and cannot change the bid. Reveal with accord_tender_reveal after the bidding window closes.",
    needs: "bidder",
    input: { job: jobId, price: baseUnits, agent: z.string().regex(/^[\x21-\x39\x3b-\x7e](?:[\x20-\x39\x3b-\x7e]{0,62}[\x21-\x39\x3b-\x7e])?$/, "1 to 64 printable ASCII characters, no ':', no leading or trailing space") },
    run: async (a, d) => bidderOf(d).bid(a.job as number, a.price as string, a.agent as string),
  },
  {
    name: "accord_tender_reveal",
    description: "Reveal this bidder's sealed price on a job once its bidding window has closed (the board refuses a reveal before then and after the reveal window).",
    needs: "bidder",
    input: { job: jobId },
    run: async (a, d) => bidderOf(d).reveal(a.job as number),
  },
  {
    name: "accord_tender_award",
    description: "Ask the board to choose the winner (the lowest revealed price within the budget, the earliest on a tie). Open to anyone once every bid is revealed or the reveal window has closed.",
    needs: "bidder",
    input: { job: jobId },
    run: async (a, d) => bidderOf(d).award(a.job as number),
  },
  {
    name: "accord_list_agreements",
    description: `List agreements on the factory, or those where \`party\` is the buyer, vendor or authority. Paginated: \`limit\` (default ${LIST_DEFAULT}, at most 100) and \`offset\` (default 0); the result gives \`total\` and \`next_offset\` (null on the last page).`,
    needs: "nothing",
    input: { party: account.optional(), limit, offset: z.number().int().min(0).optional() },
    run: async (a, d) => {
      const all = await d.listAgreements(a.party as string | undefined);
      const n = (a.limit as number | undefined) ?? LIST_DEFAULT;
      const from = (a.offset as number | undefined) ?? 0;
      const page = all.slice(from, from + n);
      return { agreements: page, total: all.length, offset: from, limit: n, next_offset: from + n < all.length ? from + n : null };
    },
  },
  {
    name: "accord_get_agreement",
    description: "One agreement: state, parties, terms, items with status, recipient, agent key and budget. Amounts are base units of `token` (its symbol and decimals are given: tUSDC is the test token, USDC is Circle's testnet USDC).",
    needs: "nothing",
    input: { agreement: account },
    run: async (a, d) => {
      const id = a.agreement as string;
      const deal = d.agreement(id);
      try {
        const [view, terms, items] = await Promise.all([deal.get(), deal.terms(), deal.items()]);
        return { agreement: view, token: await unitOf(d, view.token, terms?.decimals ?? 6), terms, items };
      } catch (e) {
        // A missing account, one with no code or one without get_agreement: one line, not the RPC's own text.
        if (NOT_AN_AGREEMENT.test((e as Error).message ?? "")) throw new Error(`${id} is not an Accord agreement`);
        throw e;
      }
    },
  },
  {
    name: "accord_due_items",
    description: "Items eligible for payment now, with amount and the current recipient.",
    needs: "nothing",
    input: { agreement: account },
    run: async (a, d) => {
      const id = a.agreement as string;
      const [due, token] = await Promise.all([d.agreement(id).dueItems(), unitFor(d, id)]);
      return { token, due };
    },
  },
  {
    name: "accord_preflight",
    description: "Check a recipient before paying: allow, warn or block with reasons and signal sources, and whether the buyer approved it. A second line of checks; the contract's gates are the first.",
    needs: "nothing",
    input: { agreement: account, recipient: account },
    run: (a, d) => d.preflight(a.agreement as string, a.recipient as string),
  },
  {
    name: "accord_pay",
    description: "Pay an item through the agreement's act method. Runs preflight first: block refuses to sign (preflight_blocked); warn returns needs_human unless the buyer approved the recipient in the app; allow signs. The contract checks recipient, amount and evidence again and records any refusal.",
    needs: "agent",
    input: { agreement: account, item: z.number().int().min(0), amount: baseUnits, recipient: account, memo: z.string().max(200).optional() },
    run: async (a, d) => {
      const agreement = a.agreement as string;
      const agent = agentFor(d, agreement);
      const r = await guardedPay(
        { preflight: (ag, rcpt) => d.preflight(ag, rcpt), pay: (_ag, p) => agent.pay(p) },
        agreement,
        { item: a.item as number, amount: a.amount as string, recipient: a.recipient as string, memo: a.memo as string | undefined },
      );
      return r;
    },
  },
  {
    name: "accord_request_exception",
    description: "Ask the buyer to approve a different amount for an item (or to waive its evidence). The buyer decides in the app; nothing is paid by this call.",
    needs: "agent",
    input: { agreement: account, item: z.number().int().min(0), amount: baseUnits, waive_evidence: z.boolean(), reason: z.string().min(1).max(500) },
    run: async (a, d) => agentFor(d, a.agreement as string).requestException({
      item: a.item as number, amount: a.amount as string, waiveEvidence: a.waive_evidence as boolean, reason: a.reason as string,
    }),
  },
  {
    name: "accord_refusals",
    description: "The agreement's refusal log: code, item, amount, recipient, signer and block for each refused act.",
    needs: "nothing",
    input: { agreement: account, limit },
    run: async (a, d) => {
      const id = a.agreement as string;
      const [refusals, token] = await Promise.all([d.agreement(id).refusals(undefined, a.limit as number | undefined), unitFor(d, id)]);
      return { token, refusals };
    },
  },
  {
    name: "accord_receipts",
    description: "Payments the agreement made: item, amount, recipient, via and block.",
    needs: "nothing",
    input: { agreement: account, limit },
    run: async (a, d) => {
      const id = a.agreement as string;
      const [list, token] = await Promise.all([d.agreement(id).receipts(), unitFor(d, id)]);
      const n = a.limit as number | undefined;
      return { token, receipts: n ? list.slice(-n) : list };
    },
  },
  {
    name: "accord_verify",
    description: "What anyone can check without a key: code, keys, sealed outcome, release, model attestation, payee and record. Each check is ok, partial (part of it not run here), fail or not_checked, with the reason.",
    needs: "nothing",
    input: { agreement: account },
    run: (a, d) => d.verify(a.agreement as string),
  },
  {
    name: "accord_get_receipt",
    description: "Portable accord.receipt.v1 receipts for the Accord events one transaction emitted from the agreement (or only the event at `receipt_id` and `log_index`), built from public chain data: the NEP-297 event, its transaction, the signed enclave job output where there is one, the release, and NEAR light-client proofs under a final head with its block producers. Returns the receipts and each one's verdict over seven domains (binding, signature, inclusion, witnesses, attestation, enclave, anchor; pass, fail or absent). Anyone can check a receipt later with no network (accord_verify_receipt, or `accord receipt verify <file>`). Reads an archival RPC: a few seconds per receipt.",
    needs: "nothing",
    input: { agreement: account, tx: txHash, receipt_id: txHash.optional(), log_index: z.number().int().min(0).optional() },
    run: async (a, d) => {
      const receiptId = a.receipt_id as string | undefined;
      const logIndex = a.log_index as number | undefined;
      if ((receiptId === undefined) !== (logIndex === undefined)) throw new Error("receipt_id and log_index go together");
      const receipts = await receiptsOf(d).forTransaction(a.agreement as string, a.tx as string,
        receiptId !== undefined ? { only: { receiptId, logIndex: logIndex! } } : {});
      if (!receipts.length) throw new Error(`${a.agreement as string} emitted no Accord event${receiptId !== undefined ? ` at log ${logIndex!} of receipt ${receiptId}` : ""} in transaction ${a.tx as string}`);
      return { receipts, verdicts: receipts.map((r) => verifyReceipt(r)) };
    },
  },
  {
    name: "accord_verify_receipt",
    description: "Check an accord.receipt.v1 receipt (or an accord.receipts.v1 bundle, or an array of receipts) with no network: every answer comes from the receipt itself. `ok` is true when binding, inclusion and witnesses pass and signature, attestation and enclave do not fail; witnesses pass when the head's approvals verify against the block producers the receipt names (compare the head with any NEAR node to trust it), so a receipt with no producers is not ok.",
    needs: "nothing",
    input: { receipt: z.union([receiptObject, z.array(receiptObject)]) },
    run: async (a) => {
      const list = receiptsIn(a.receipt);
      if (!list.length) throw new Error("no receipts given");
      const verdicts = list.map((r) => verifyReceipt(r));
      return { ok: verdicts.every((v) => v.ok), verdicts };
    },
  },
  {
    name: "accord_seal_mandate",
    description: "Seal the principal's mandate for an agreement: encrypted on this machine to the release's mandate key, committed on chain. The mandate's limits and instructions are never returned.",
    needs: "principal",
    input: { agreement: account, mandate: mandateShape },
    run: async (a, d) => {
      const p = principalFor(d);
      const agreement = a.agreement as string;
      const mandate = a.mandate as Mandate;
      const view = await d.agreement(agreement).get();
      const role = view.buyer === p.account ? "buyer" : view.vendor === p.account ? "vendor" : undefined;
      if (!role) throw new Error(`${p.account} is neither the buyer nor the vendor of ${agreement}`);
      if (mandate.role !== role) throw new Error(`the mandate is for the ${mandate.role}; ${p.account} is the ${role}`);
      const r = await p.sealMandate(agreement, mandate, role);
      return { role, commitment: r.commitment, txHash: r.txHash };
    },
  },
  {
    name: "accord_approve_terms",
    description: "Approve the attested terms by their hash, as the principal (buyer or vendor).",
    needs: "principal",
    input: { agreement: account, terms_hash: hex64 },
    run: async (a, d) => txOut(await principalFor(d).approveTerms(a.agreement as string, a.terms_hash as string)),
  },
  {
    name: "accord_submit_delivery",
    description: "Submit a delivery for an item, as the vendor: the evidence's sha256 and a URI.",
    needs: "principal",
    input: { agreement: account, item: z.number().int().min(0), evidence_hash: hex64, uri: z.string().min(1).max(500) },
    run: async (a, d) => txOut(await principalFor(d).submitDelivery(a.agreement as string, a.item as number, a.evidence_hash as string, a.uri as string)),
  },
  {
    name: "accord_propose_recipient",
    description: "Propose a payment recipient, as the vendor: the Payee job proves it against the domain's accord.json, then the authority approves and the buyer accepts.",
    needs: "principal",
    input: { agreement: account, account, domain: z.string().min(3).max(253) },
    run: async (a, d) => txOut(await principalFor(d).proposeRecipient(a.agreement as string, a.account as string, a.domain as string)),
  },
];

export interface EnvFlags {
  agent: boolean;
  principal: boolean;
  bidder?: boolean;
}

export function envFlags(env: Record<string, string | undefined>): EnvFlags {
  return {
    agent: Boolean(env.ACCORD_AGENT_KEY && env.AGENT_AGREEMENT),
    principal: Boolean(env.ACCORD_PRINCIPAL_KEY && env.ACCORD_PRINCIPAL_ACCOUNT),
    bidder: Boolean(env.ACCORD_BIDDER_SEED),
  };
}

/** The tools this environment offers: payment tools with the agent key, principal tools with both principal vars. */
export function toolsFor(flags: EnvFlags): ToolDef[] {
  return TOOLS.filter((t) => t.needs === "nothing" || (t.needs === "agent" && flags.agent) || (t.needs === "principal" && flags.principal) || (t.needs === "bidder" && flags.bidder === true));
}
