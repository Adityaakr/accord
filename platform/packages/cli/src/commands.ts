// Command handlers. Each takes a `Ctx` with injected dependencies (an Accord-like factory client, agreement
// clients, preflight, verify, files) and writes one block of text or one JSON value, so tests run with fakes.

import { FUNDING_SOURCES, NotAnAgreementError, fundingQuotes, guardedPay, isFundingSource, type FundingQuote, type FundingSource, pluralCount, sha256Hex, type AgreementClient, type CreateArgs, type Kind, type Mandate, type Params,
  type PreflightResult, type TxResult, type VerifyReport, formatVerdict, receiptFile, receiptsIn, verifyReceipt,
  type ReceiptBuilder, type LogCheckpoint, type LogEntry, verifyChain, BLACKBOX_SCHEMA, formatRecording, verifyRecording, readNotaryFor, parseNotaryPair, withCheckpoints,
  isRecording, type BlackboxOptions, type LogSegment, type Recording } from "@accord/sdk";
import { tender } from "./tender.js";
import { flagBool, flagInt, flagString, flagStrings, requireFlag, toInt, type ParsedArgs } from "./args.js";
import { DEFAULT_ALLOWANCE, parseAmount, parseNear } from "./amount.js";
import type { Env, Role } from "./env.js";
import {
  actLines, formatCheck, formatReceipts, formatRefusals, formatShow, formatVerify, guessUnit, header, line, time, toJson,
  txJson, txLines, units,
} from "./format.js";

/** The agreement methods the CLI uses: the SDK's own `AgreementClient` satisfies it. */
export type AgreementApi = Pick<AgreementClient,
  | "id" | "get" | "terms" | "items" | "refusals" | "recipients" | "exceptions" | "receipts" | "commitments"
  | "sealMandate" | "startNegotiation" | "approveTerms" | "cancel" | "fund" | "proposeRecipient" | "approveRecipient"
  | "acceptRecipient" | "activateRecipient" | "cancelRecipientChange" | "installAgentKey" | "revokeAgent"
  | "submitDelivery" | "acceptDelivery" | "disputeDelivery" | "requestException" | "approveException"
  | "rejectException" | "resolvePeriod" | "closePeriod" | "claim" | "close" | "mutualClose" | "withdrawNear" | "pay"
  | "agentRequestException">;

export interface Deps {
  /** The account that signs, when `--as` was given (public information only). */
  signer?: { role: Role | "recipient"; accountId: string; publicKey: string };
  agreement(id: string): AgreementApi;
  createAgreement(args: CreateArgs): Promise<{ agreement: string; tx: TxResult }>;
  preflight(agreement: string, recipient: string): Promise<PreflightResult>;
  verify(agreement: string): Promise<VerifyReport>;
  /** The signer's document key against the other party's sealed mandate. */
  sealedCheck(agreement: string, other: "buyer" | "vendor"): Promise<"ERR_SEALED" | "READABLE">;
  ftBalance(token: string, account: string): Promise<string>;
  /** The token's `ft_metadata` symbol (`tUSDC`, `USDC`); without it the unit is guessed from the token account. */
  tokenSymbol?(token: string): Promise<string>;
  ftTransfer(token: string, receiver: string, amount: string, memo: string): Promise<TxResult>;
  generateKeyPair(): { publicKey: string; secretKey: string };
  writeSecretFile(path: string, content: string): Promise<void>;
  readText(path: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  /** Every head a notary contract holds for `account`'s log, oldest first (`accord log verify --notary`). */
  readCheckpoints?(notary: string, account: string, log: string): Promise<LogCheckpoint[]>;
  /** NEAR Intents 1Click dry quotes (the SDK's fundingQuotes); injected in tests. */
  fundingQuotes?: typeof fundingQuotes;
  /** An `accord.receipt.v1` builder over an archival RPC (the SDK's ReceiptBuilder); `receipt build` only. */
  receiptBuilder?(o: { archivalRpc?: string }): ReceiptSource;
  /** Writes a new file; refuses to overwrite one that exists. */
  writeNewFile?(path: string, content: string): Promise<void>;
  /** GETs a JSON document (`blackbox build` reads the app's log slice); injected in tests. */
  fetchJson?(url: string): Promise<{ status: number; body: unknown }>;
  /** The time now, ISO (a recording's `recorded_at`); injected in tests. */
  now?(): string;
}

/** What `receipt build` uses of the SDK's ReceiptBuilder. */
export type ReceiptSource = Pick<ReceiptBuilder, "forTransaction" | "forAgreement">;

export interface Output {
  /** One result: `lines` in text mode, `json` with `--json`. */
  block(lines: string[], json: unknown): void;
  /** A notice on stderr (text mode only). */
  warn(text: string): void;
  /** A one-line failure: `text` on stderr, or `json` on stdout with `--json`. */
  fail(text: string, json: unknown): void;
}

export interface Ctx {
  deps: Deps;
  args: ParsedArgs;
  /** Positionals after the command words. */
  rest: string[];
  env: Env;
  out: Output;
  role?: Role;
}

export type Handler = (ctx: Ctx) => Promise<number | void>;

// helpers

export function agreementId(ctx: Ctx): string {
  const flag = flagString(ctx.args, "agreement");
  if (ctx.role === "agent") {
    const own = ctx.env.AGENT_AGREEMENT;
    if (flag && own && flag !== own) throw new Error(`the agent key signs only for AGENT_AGREEMENT (${own}), not ${flag}`);
    if (flag ?? own) return (flag ?? own)!;
  }
  if (flag) return flag;
  throw new Error("missing --agreement <account>");
}

function needRole(ctx: Ctx, ...roles: Role[]): Role {
  if (!ctx.role) throw new Error(`this command signs: pass --as ${roles.join("|")}`);
  if (roles.length && !roles.includes(ctx.role)) throw new Error(`this command signs as ${roles.join(" or ")}, not ${ctx.role}`);
  return ctx.role;
}

function pos(ctx: Ctx, i: number, what: string): string {
  const v = ctx.rest[i];
  if (v === undefined) throw new Error(`missing <${what}>`);
  return v;
}

function posInt(ctx: Ctx, i: number, what: string): number {
  return toInt(pos(ctx, i, what), `<${what}>`);
}

function amountArg(ctx: Ctx, i: number): string {
  return parseAmount(pos(ctx, i, "amount"), { raw: flagBool(ctx.args, "raw") });
}

/** The unit amounts are printed in: the symbol of the agreement's own token, so a test-token agreement never reads as
 * USDC. A token that cannot be read falls back to `guessUnit`; a failed read never stops the command. */
async function unitFor(ctx: Ctx, token: string | undefined): Promise<string> {
  if (token && ctx.deps.tokenSymbol) {
    try {
      const s = (await ctx.deps.tokenSymbol(token)).trim();
      if (s) return s;
    } catch {
      // fall through to the guess
    }
  }
  return guessUnit(token);
}

async function agreementUnit(ctx: Ctx, id: string): Promise<string> {
  let token: string | undefined;
  try {
    token = (await ctx.deps.agreement(id).get()).token;
  } catch {
    token = undefined;
  }
  return unitFor(ctx, token);
}

async function txBlock(ctx: Ctx, command: string, id: string, label: string, run: Promise<TxResult>, extra: string[] = []) {
  const tx = await run;
  ctx.out.block([header(command, id), ...extra, ...txLines(label, tx)], { command, agreement: id, ...txJson(tx) });
  return tx.ok ? 0 : 1;
}

// defaults for `create`

export { DEMO_PARAMS, LIVE_PARAMS } from "@accord/sdk";
import { DEMO_PARAMS, LIVE_PARAMS } from "@accord/sdk";

// commands

const create: Handler = async (ctx) => {
  needRole(ctx, "buyer");
  const kind = (flagString(ctx.args, "kind") ?? "procurement") as Kind;
  if (kind !== "procurement" && kind !== "market-making") throw new Error("--kind is procurement or market-making");
  const mode = flagString(ctx.args, "mode") ?? (ctx.env.DEMO_TIMINGS === "on" ? "demo" : "live");
  if (mode !== "demo" && mode !== "live") throw new Error("--mode is demo or live");
  const paramsFile = flagString(ctx.args, "params");
  const params: Params = paramsFile
    ? (JSON.parse(await ctx.deps.readText(paramsFile)) as Params)
    : mode === "demo" ? DEMO_PARAMS : LIVE_PARAMS;
  const canaries = (flagString(ctx.args, "canaries") ?? ctx.env.CANARY_ACCOUNTS ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const args: CreateArgs = {
    kind,
    title: requireFlag(ctx.args, "title"),
    vendor: flagString(ctx.args, "vendor") ?? ctx.env.VENDOR_ACCOUNT ?? requireFlag(ctx.args, "vendor"),
    vendor_authority: flagString(ctx.args, "authority") ?? ctx.env.AUTHORITY_ACCOUNT ?? requireFlag(ctx.args, "authority"),
    canaries,
    params,
  };
  const { agreement, tx } = await ctx.deps.createAgreement(args);
  ctx.out.block([
    header("create", agreement, params.mode === "demo" ? "demo timings" : undefined),
    line("created", `${agreement} · ${kind} · ${args.title}`),
    line("parties", `vendor ${args.vendor} · authority ${args.vendor_authority} · ${canaries.length} canaries`),
    ...txLines("tx", tx),
  ], { command: "create", agreement, args, ...txJson(tx) });
};

function isMandate(v: unknown): v is Mandate {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (m.kind === "procurement" || m.kind === "market-making") && (m.role === "buyer" || m.role === "vendor")
    && typeof m.shared === "object" && typeof m.limits === "object" && typeof m.instructions === "string";
}

const seal: Handler = async (ctx) => {
  const role = needRole(ctx, "buyer", "vendor") as "buyer" | "vendor";
  const id = agreementId(ctx);
  const parsed: unknown = JSON.parse(await ctx.deps.readText(requireFlag(ctx.args, "mandate")));
  if (!isMandate(parsed)) throw new Error("the mandate file is not a mandate (kind, role, shared, limits, instructions)");
  if (parsed.role !== role) throw new Error(`the mandate is for the ${parsed.role}; you are signing as the ${role}`);
  const r = await ctx.deps.agreement(id).sealMandate(parsed, { role });
  // The mandate's contents are never printed: only its commitment.
  ctx.out.block([
    header("seal", id),
    line(role, `commitment ${r.commitment.slice(0, 8)}… · tx ${r.txHash}`),
  ], { command: "seal", agreement: id, role, commitment: r.commitment, txHash: r.txHash });
};

const negotiate: Handler = async (ctx) => {
  needRole(ctx);
  const id = agreementId(ctx);
  return txBlock(ctx, "negotiate", id, "requested", ctx.deps.agreement(id).startNegotiation());
};

const approve: Handler = async (ctx) => {
  const role = needRole(ctx, "buyer", "vendor");
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  const hash = flagString(ctx.args, "terms") ?? (await deal.get()).terms_hash;
  if (!hash) throw new Error("no terms to approve yet (pass --terms <hash> to name them)");
  return txBlock(ctx, "approve", id, "approved", deal.approveTerms(hash), [line(role, `terms ${hash.slice(0, 8)}…`)]);
};

const fund: Handler = async (ctx) => {
  needRole(ctx, "buyer");
  const id = agreementId(ctx);
  const amount = amountArg(ctx, 0);
  const unit = await agreementUnit(ctx, id);
  return txBlock(ctx, "fund", id, "funded", ctx.deps.agreement(id).fund(amount), [line("amount", units(amount, unit))]);
};

const recipient: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "propose|approve|accept|activate|cancel");
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  const cmd = `recipient ${sub}`;
  switch (sub) {
    case "propose": {
      needRole(ctx, "vendor");
      const account = pos(ctx, 1, "account");
      const domain = requireFlag(ctx.args, "domain");
      return txBlock(ctx, cmd, id, "proposed", deal.proposeRecipient(account, domain), [line("recipient", `${account} · ${domain}`)]);
    }
    case "approve":
      needRole(ctx, "authority");
      return txBlock(ctx, cmd, id, "approved", deal.approveRecipient(posInt(ctx, 1, "version")));
    case "accept":
      needRole(ctx, "buyer");
      return txBlock(ctx, cmd, id, "accepted",
        deal.acceptRecipient(posInt(ctx, 1, "version"), { acknowledgeWarnings: flagBool(ctx.args, "acknowledge-warnings") }));
    case "activate":
      needRole(ctx);
      return txBlock(ctx, cmd, id, "activated", deal.activateRecipient(posInt(ctx, 1, "version")));
    case "cancel":
      needRole(ctx, "buyer", "authority");
      return txBlock(ctx, cmd, id, "cancelled", deal.cancelRecipientChange(posInt(ctx, 1, "version")));
    default:
      throw new Error(`unknown: recipient ${sub}`);
  }
};

const deliver: Handler = async (ctx) => {
  needRole(ctx, "vendor");
  const id = agreementId(ctx);
  const item = posInt(ctx, 0, "item");
  const file = flagString(ctx.args, "file");
  const evidence = file ? sha256Hex(await ctx.deps.readText(file)) : requireFlag(ctx.args, "evidence");
  if (!/^[0-9a-f]{64}$/.test(evidence)) throw new Error("--evidence must be 64 lowercase hex (sha256)");
  const uri = requireFlag(ctx.args, "uri");
  return txBlock(ctx, "deliver", id, "submitted", ctx.deps.agreement(id).submitDelivery(item, evidence, uri),
    [line(`item ${item}`, `evidence ${evidence.slice(0, 8)}… · ${uri}`)]);
};

const accept: Handler = async (ctx) => {
  needRole(ctx, "buyer");
  const id = agreementId(ctx);
  const item = posInt(ctx, 0, "item");
  return txBlock(ctx, "accept", id, "accepted", ctx.deps.agreement(id).acceptDelivery(item), [line(`item ${item}`, "delivery accepted")]);
};

const dispute: Handler = async (ctx) => {
  needRole(ctx, "buyer");
  const id = agreementId(ctx);
  const item = posInt(ctx, 0, "item");
  const reason = requireFlag(ctx.args, "reason");
  return txBlock(ctx, "dispute", id, "disputed", ctx.deps.agreement(id).disputeDelivery(item, reason), [line(`item ${item}`, reason)]);
};

const agent: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "install|revoke");
  needRole(ctx, "buyer");
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  if (sub === "revoke") return txBlock(ctx, "agent revoke", id, "revoked", deal.revokeAgent());
  if (sub !== "install") throw new Error(`unknown: agent ${sub}`);
  const allowanceText = flagString(ctx.args, "allowance");
  const allowance = allowanceText === undefined ? DEFAULT_ALLOWANCE
    : flagBool(ctx.args, "raw") ? parseAmount(allowanceText, { raw: true }) : parseNear(allowanceText);
  const kp = ctx.deps.generateKeyPair();
  const outPath = flagString(ctx.args, "out");
  // The secret goes to the file before the key is installed, so a failed write never leaves an unusable key.
  if (outPath) await ctx.deps.writeSecretFile(outPath, `${kp.secretKey}\n`);
  else ctx.out.warn("warning: no --out <file> given; the new key's secret is not saved anywhere and cannot be shown again");
  const tx = await deal.installAgentKey(kp.publicKey, allowance);
  ctx.out.block([
    header("agent install", id),
    line("key", `${kp.publicKey} · FunctionCall · receiver ${id} · methods [act] · allowance ${allowanceNear(allowance)} NEAR`),
    line("secret", outPath ? `written to ${outPath} (mode 0600)` : "not saved"),
    ...txLines("installed", tx),
  ], { command: "agent install", agreement: id, publicKey: kp.publicKey, allowance, secretFile: outPath ?? null, ...txJson(tx) });
  return tx.ok ? 0 : 1;
};

function allowanceNear(yocto: string): string {
  const v = BigInt(yocto);
  const whole = v / 10n ** 24n;
  const frac = (v % 10n ** 24n).toString().padStart(24, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

const pay: Handler = async (ctx) => {
  needRole(ctx, "agent");
  const id = agreementId(ctx);
  const item = posInt(ctx, 0, "item");
  const amount = amountArg(ctx, 1);
  const to = requireFlag(ctx.args, "to");
  const memo = flagString(ctx.args, "memo");
  const pf = flagString(ctx.args, "preflight") ?? "on";
  if (pf !== "on" && pf !== "off") throw new Error("--preflight is on or off");
  const deal = ctx.deps.agreement(id);
  const unit = await agreementUnit(ctx, id);
  const r = await guardedPay(
    { preflight: (a, rcpt) => ctx.deps.preflight(a, rcpt), pay: (_a, p) => deal.pay(p) },
    id, { item, amount, recipient: to, memo }, { preflight: pf },
  );
  const lines = [header("pay", id, ctx.deps.signer ? `agent key ${ctx.deps.signer.publicKey}` : undefined),
    line("request", `item ${item} · ${units(amount, unit)} → ${to}`)];
  if (r.preflight) lines.push(line("preflight", `${r.preflight.rating}${r.preflight.reasons.length ? `: ${r.preflight.reasons.join("; ")}` : ""}`));
  else lines.push(line("preflight", "off for this run"));
  if (r.status === "preflight_blocked") lines.push(line("signed", "no · preflight block refuses to sign"));
  else if (r.status === "needs_human") lines.push(line("signed", "no · needs_human: waiting for the buyer's approval in the app"));
  else lines.push(...actLines(r));
  ctx.out.block(lines, { command: "pay", agreement: id, item, amount, recipient: to, ...r });
  return r.status === "sent" ? 0 : 1;
};

const exception: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "request|approve|reject");
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  if (sub === "approve" || sub === "reject") {
    needRole(ctx, "buyer");
    const ex = posInt(ctx, 1, "id");
    return txBlock(ctx, `exception ${sub}`, id, sub === "approve" ? "approved" : "rejected",
      sub === "approve" ? deal.approveException(ex) : deal.rejectException(ex));
  }
  if (sub !== "request") throw new Error(`unknown: exception ${sub}`);
  const role = needRole(ctx, "agent", "vendor");
  const e = {
    item: posInt(ctx, 1, "item"),
    amount: amountArg(ctx, 2),
    waiveEvidence: flagBool(ctx.args, "waive-evidence"),
    reason: requireFlag(ctx.args, "reason"),
  };
  const unit = await agreementUnit(ctx, id);
  const head = [header("exception request", id), line(`item ${e.item}`, `${units(e.amount, unit)}${e.waiveEvidence ? " · waive evidence" : ""} · ${e.reason}`)];
  if (role === "vendor") return txBlock(ctx, "exception request", id, "requested", deal.requestException(e), head.slice(1));
  const r = await deal.agentRequestException(e);
  ctx.out.block([...head, ...actLines(r)], { command: "exception request", agreement: id, ...e, ...r });
  return r.status === "exception_requested" ? 0 : 1;
};

const period: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "resolve|close");
  const id = agreementId(ctx);
  const n = posInt(ctx, 1, "period");
  const deal = ctx.deps.agreement(id);
  if (sub === "close") {
    needRole(ctx);
    return txBlock(ctx, "period close", id, "closed", deal.closePeriod(n), [line(`period ${n}`, "close")]);
  }
  if (sub !== "resolve") throw new Error(`unknown: period ${sub}`);
  needRole(ctx, "buyer");
  const payFlag = flagBool(ctx.args, "pay");
  const closeFlag = flagBool(ctx.args, "close");
  if (payFlag === closeFlag) throw new Error("pass exactly one of --pay or --close");
  return txBlock(ctx, "period resolve", id, "resolved", deal.resolvePeriod(n, payFlag), [line(`period ${n}`, payFlag ? "pay" : "close")]);
};

const claim: Handler = async (ctx) => {
  needRole(ctx, "vendor");
  const id = agreementId(ctx);
  const item = posInt(ctx, 0, "item");
  const r = await ctx.deps.agreement(id).claim(item);
  ctx.out.block([header("claim", id), line(`item ${item}`, "claim"), ...actLines(r)], { command: "claim", agreement: id, item, ...r });
  return r.status === "sent" ? 0 : 1;
};

const close: Handler = async (ctx) => {
  needRole(ctx);
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  if (flagBool(ctx.args, "mutual")) return txBlock(ctx, "close", id, "mutual", deal.mutualClose());
  return txBlock(ctx, "close", id, "step", deal.close());
};

const withdraw: Handler = async (ctx) => {
  needRole(ctx, "buyer");
  const id = agreementId(ctx);
  return txBlock(ctx, "withdraw", id, "withdrawn", ctx.deps.agreement(id).withdrawNear());
};

const show: Handler = async (ctx) => {
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  const [view, terms, items, recipients, exceptions] = await Promise.all([
    deal.get(), deal.terms(), deal.items(), deal.recipients(), deal.exceptions(),
  ]);
  const unit = await unitFor(ctx, view.token);
  ctx.out.block(formatShow({ view, terms, items, recipients, exceptions, unit }), { view, terms, items, recipients, exceptions, unit });
};

const refusals: Handler = async (ctx) => {
  const id = agreementId(ctx);
  const [list, unit] = await Promise.all([
    ctx.deps.agreement(id).refusals(flagInt(ctx.args, "from"), flagInt(ctx.args, "limit")), agreementUnit(ctx, id),
  ]);
  ctx.out.block(formatRefusals(id, list, unit), { agreement: id, unit, refusals: list });
};

const receipts: Handler = async (ctx) => {
  const id = agreementId(ctx);
  const [list, unit] = await Promise.all([ctx.deps.agreement(id).receipts(), agreementUnit(ctx, id)]);
  ctx.out.block(formatReceipts(id, list, unit), { agreement: id, unit, receipts: list });
};

/** `fund-quote`: what funding the agreement's total from another chain would cost, from NEAR Intents' 1Click. Dry
 *  quotes only: nothing is signed or sent, and 1Click is mainnet-only, so for a testnet agreement it is a price. */
const fundQuote: Handler = async (ctx) => {
  const id = agreementId(ctx);
  const from = flagString(ctx.args, "from");
  if (from !== undefined && !isFundingSource(from)) throw new Error(`--from is one of ${Object.keys(FUNDING_SOURCES).join(", ")}`);
  const [terms, unit] = await Promise.all([ctx.deps.agreement(id).terms(), agreementUnit(ctx, id)]);
  if (!terms) throw new Error(`${id} has no terms yet: a quote needs the agreed total`);
  const quote = ctx.deps.fundingQuotes ?? fundingQuotes;
  const list = await quote({ amount: terms.total, sources: from ? [from as FundingSource] : undefined });
  const lines = [header(`fund-quote · ${id} · total ${units(terms.total, unit, 6)} · NEAR Intents 1Click, dry quote: nothing is signed or sent`)];
  for (const q of list) {
    lines.push("error" in q
      ? line(q.source, `${q.label}: ${q.error}`)
      : line(q.source, `send ${(q as FundingQuote).amountInFormatted} ${q.label} → ${units(q.amountOut, "USDC", 6)} on NEAR${(q as FundingQuote).seconds ? ` · about ${(q as FundingQuote).seconds} s` : ""}`));
  }
  const signed = list.find((q): q is FundingQuote => !("error" in q));
  if (signed) lines.push(line("signed", `by 1Click ${signed.signature.slice(0, 18)}… at ${signed.timestamp}`));
  lines.push(line("scope", "1Click runs on NEAR mainnet only: this prices the same total on mainnet; a testnet agreement cannot receive it"));
  ctx.out.block(lines, { agreement: id, total: terms.total, unit, dry: true, quotes: list });
  return list.every((q) => "error" in q) ? 1 : 0;
};

const check: Handler = async (ctx) => {
  const account = pos(ctx, 0, "account");
  const id = agreementId(ctx);
  const p = await ctx.deps.preflight(id, account);
  ctx.out.block(formatCheck(account, id, p), { agreement: id, account, ...p });
  return p.rating === "block" ? 1 : 0;
};

/** `<id> is not an Accord agreement`, naming the a<n>.<factory> shape when the id does not have it. */
export function notAnAgreementText(id: string): string {
  return /^a\d+\./.test(id) ? `${id} is not an Accord agreement`
    : `${id} is not an Accord agreement (Accord agreements are named a<n>.<factory>)`;
}

const verifyCmd: Handler = async (ctx) => {
  const id = agreementId(ctx);
  let r: VerifyReport;
  try {
    r = await ctx.deps.verify(id);
  } catch (e) {
    if (!(e instanceof NotAnAgreementError)) throw e;
    const error = notAnAgreementText(id);
    ctx.out.fail(`verify: ${error}`, { agreement: id, error });
    return 1;
  }
  ctx.out.block(formatVerify(r), r);
  return r.failed > 0 ? 1 : 0;
};

/**
 * `accord log verify <file>`: a receipt log (INTERFACES.md 15a) checked offline, as JSON lines or one JSON array of
 * entries; with `--notary <id> --account <a>` also against every head that account checkpointed on NEAR.
 */
const logCmd: Handler = async (ctx) => {
  const [sub, file] = ctx.rest;
  if (sub !== "verify" || !file) throw new Error("usage: accord log verify <file> [--log <name>] [--trust-key ed25519:…] [--require-signatures] [--notary <id> --account <a>]");
  const text = (await ctx.deps.readText(file)).trim();
  const all = (text.startsWith("[") ? JSON.parse(text) : text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))) as LogEntry[];
  const name = flagString(ctx.args, "log") ?? all[0]?.log ?? "";
  const entries = all.filter((e) => e.log === name);
  const notary = flagString(ctx.args, "notary");
  let checkpoints: LogCheckpoint[] = [];
  if (notary) {
    const account = requireFlag(ctx.args, "account");
    if (!ctx.deps.readCheckpoints) throw new Error("reading the notary needs the network");
    checkpoints = await ctx.deps.readCheckpoints(notary, account, name);
  }
  const trust = flagString(ctx.args, "trust-key");
  const r = verifyChain(entries, { checkpoints, trustedKeys: trust ? trust.split(",") : [], requireSignatures: flagBool(ctx.args, "require-signatures") });
  const out = [header("log verify", file, name)];
  out.push(line("binding", r.domains.binding));
  out.push(line("signature", r.domains.signature));
  out.push(line("chain", r.domains.chain));
  out.push(line("anchor", r.anchored ? `${r.domains.anchor} · checkpoint at ${r.anchored.seq}${notary ? ` on ${notary}` : ""}` : notary ? `${r.domains.anchor} · no checkpoint reached` : `${r.domains.anchor} · no checkpoint given (--notary)`));
  for (const p of r.problems.slice(0, 10)) out.push(`    ${p.domain} ${p.seq}: ${p.detail}`);
  out.push(`log: ${r.ok ? "ok" : "failed"} · ${r.entries} ${r.entries === 1 ? "entry" : "entries"}${r.head ? ` · head ${r.head.slice(0, 16)}…` : ""}`);
  ctx.out.block(out, r);
  return r.ok ? 0 : 1;
};

const sealedCheck: Handler = async (ctx) => {
  const role = needRole(ctx, "buyer", "vendor") as "buyer" | "vendor";
  const id = agreementId(ctx);
  const other = role === "buyer" ? "vendor" : "buyer";
  const r = await ctx.deps.sealedCheck(id, other);
  ctx.out.block([
    header("sealed-check", id),
    line("sealed", `sanity check: ${role} → ${other} mandate ${r}`),
    "  note      a sanity check, not the proof; the proof is the encryption to the enclave key, the seed gating and the attestations",
  ], { agreement: id, from: role, mandate: other, result: r });
  return r === "ERR_SEALED" ? 0 : 1;
};

const watch: Handler = async (ctx) => {
  const id = agreementId(ctx);
  const deal = ctx.deps.agreement(id);
  const intervalMs = (flagInt(ctx.args, "interval") ?? 5) * 1000;
  const count = flagInt(ctx.args, "count");
  const unit = await agreementUnit(ctx, id);
  const usdc = (amount: string) => units(amount, unit);
  let last: { state: string; refusals: number; receipts: number; funded: string; agentKey: string | null; recipient: string | null } | undefined;
  for (let i = 0; count === undefined || i < count; i++) {
    if (i > 0) await ctx.deps.sleep(intervalMs);
    const [v, rec] = await Promise.all([deal.get(), deal.receipts()]);
    const now = { state: v.state, refusals: v.refusals, receipts: rec.length, funded: v.funded, agentKey: v.agent_key, recipient: v.recipient?.account ?? null };
    const changes: string[] = [];
    if (!last) changes.push(line("watching", `${now.state} · ${pluralCount(now.refusals, "refusal")} · ${pluralCount(now.receipts, "payment")} · funded ${usdc(now.funded)}`));
    else {
      if (now.state !== last.state) changes.push(line("state", `${last.state} → ${now.state}`));
      if (now.funded !== last.funded) changes.push(line("funded", usdc(now.funded)));
      if (now.agentKey !== last.agentKey) changes.push(line("agent key", now.agentKey ?? "deleted"));
      if (now.recipient !== last.recipient) changes.push(line("recipient", now.recipient ?? "none"));
      if (now.refusals > last.refusals) {
        const fresh = await deal.refusals(undefined, undefined);
        for (const r of fresh.slice(-(now.refusals - last.refusals))) changes.push(line("refused", `${r.code} · seq ${r.seq} · item ${r.item} · ${usdc(r.amount)} → ${r.recipient} · block ${r.block}`));
      }
      for (const r of rec.slice(last.receipts)) changes.push(line("paid", `item ${r.item} · ${usdc(r.amount)} → ${r.recipient} · via ${r.via} · block ${r.block}`));
    }
    if (changes.length) ctx.out.block(i === 0 ? [header("watch", id), ...changes] : changes, { agreement: id, at: time(v.now), ...now });
    last = now;
  }
};

const recycle: Handler = async (ctx) => {
  const signer = ctx.deps.signer;
  if (!signer || signer.role !== "recipient") throw new Error("recycle signs as the recipient (RECIPIENT_ACCOUNT, RECIPIENT_KEY)");
  const agreementFlag = flagString(ctx.args, "agreement");
  // The agreement's own token comes before ACCORD_TOKEN: each factory settles in its own token.
  const token = flagString(ctx.args, "token")
    ?? (agreementFlag ? (await ctx.deps.agreement(agreementFlag).get()).token : undefined) ?? ctx.env.ACCORD_TOKEN;
  if (!token) throw new Error("missing --token (or ACCORD_TOKEN, or --agreement to read it from)");
  const to = flagString(ctx.args, "to") ?? ctx.env.BUYER_ACCOUNT;
  if (!to) throw new Error("missing --to (or BUYER_ACCOUNT)");
  const balance = await ctx.deps.ftBalance(token, signer.accountId);
  const unit = await unitFor(ctx, token);
  const usdc = (amount: string) => units(amount, unit);
  const amountText = flagString(ctx.args, "amount");
  const amount = amountText ? parseAmount(amountText, { raw: flagBool(ctx.args, "raw") }) : balance;
  if (BigInt(amount) === 0n) {
    ctx.out.block([header("recycle", signer.accountId), line("balance", `${usdc(balance)} · nothing to return`)],
      { recipient: signer.accountId, token, balance, sent: "0" });
    return;
  }
  if (BigInt(amount) > BigInt(balance)) throw new Error(`the recipient holds ${usdc(balance)}, less than ${usdc(amount)}`);
  const tx = await ctx.deps.ftTransfer(token, to, amount, "accord recycle: test funds back to the buyer");
  ctx.out.block([
    header("recycle", signer.accountId),
    line("returned", `${usdc(amount)} → ${to} · token ${token}`),
    ...txLines("tx", tx),
  ], { recipient: signer.accountId, token, to, amount, ...txJson(tx) });
  return tx.ok ? 0 : 1;
};

/** `receipt build`: receipts from public chain data (archival RPC). `receipt verify`: checks a file with no network. */
const receipt: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "build|verify");
  if (sub === "verify") {
    const file = pos(ctx, 1, "file");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await ctx.deps.readText(file));
    } catch (e) {
      if (e instanceof SyntaxError) throw new Error(`${file} is not JSON`);
      throw e;
    }
    const list = receiptsIn(parsed);
    if (!list.length) throw new Error(`${file} holds no receipts`);
    const opts = { trustHeads: flagStrings(ctx.args, "trust-head"), trustProducers: flagStrings(ctx.args, "trust-producers") };
    const verdicts = list.map((r) => verifyReceipt(r, opts));
    const ok = verdicts.every((v) => v.ok);
    const lines = verdicts.flatMap((v, i) => (i > 0 ? ["", ...formatVerdict(v)] : formatVerdict(v)));
    if (verdicts.length > 1) lines.push("", `receipts: ${verdicts.filter((v) => v.ok).length} of ${verdicts.length} ok`);
    ctx.out.block(lines, { file, ok, verdicts });
    return ok ? 0 : 1;
  }
  if (sub !== "build") throw new Error(`unknown: receipt ${sub}`);
  const id = requireFlag(ctx.args, "agreement");
  const tx = flagString(ctx.args, "tx");
  const all = flagBool(ctx.args, "all");
  if (Boolean(tx) === all) throw new Error("pass exactly one of --tx <hash> or --all");
  const receiptId = flagString(ctx.args, "receipt");
  const logIndex = flagInt(ctx.args, "log");
  if ((receiptId === undefined) !== (logIndex === undefined)) throw new Error("--receipt <id> and --log <n> go together");
  if (receiptId !== undefined && !tx) throw new Error("--receipt and --log pick one event of --tx <hash>");
  const limit = flagInt(ctx.args, "limit");
  if (limit !== undefined && !all) throw new Error("--limit goes with --all");
  const outPath = flagString(ctx.args, "out");
  if (outPath !== undefined && !ctx.deps.writeNewFile) throw new Error("writing files is not available here");
  if (!ctx.deps.receiptBuilder) throw new Error("receipt build is not available here");
  const archivalRpc = flagString(ctx.args, "archival-rpc") ?? (ctx.env.NEAR_ARCHIVAL_RPC_URL || undefined);
  const builder = ctx.deps.receiptBuilder({ archivalRpc });
  const list = tx
    ? await builder.forTransaction(id, tx, receiptId !== undefined ? { only: { receiptId, logIndex: logIndex! } } : {})
    : await builder.forAgreement(id, { limit });
  if (!list.length) {
    const error = tx ? `${id} emitted no Accord event${receiptId !== undefined ? ` at log ${logIndex} of receipt ${receiptId}` : ""} in transaction ${tx}`
      : `no Accord events found for ${id}`;
    ctx.out.fail(`receipt build: ${error}`, { agreement: id, error });
    return 1;
  }
  const file = receiptFile(list);
  if (outPath === undefined) {
    ctx.out.block([toJson(file)], file);
    return 0;
  }
  await ctx.deps.writeNewFile!(outPath, `${toJson(file)}\n`);
  const summary = list.map((r) => ({ event: r.record.event, ref: r.record.ref, tx: r.record.chain.tx_hash }));
  ctx.out.block([
    header("receipt build", id),
    line("wrote", `${outPath} · ${list.length === 1 ? "1 receipt" : `${list.length} receipts (accord.receipts.v1)`}`),
    ...summary.map((s) => line("receipt", `${s.event} · ${s.ref} · tx ${s.tx}`)),
  ], { agreement: id, out: outPath, receipts: summary });
  return 0;
};

/** Where `blackbox build` reads an agreement's receipt-log slice when `--app` and ACCORD_APP_URL are unset. */
export const DEFAULT_APP = "https://accordweb-production.up.railway.app/app";

/** The slice's notary read on chain now (never its copied checkpoints) when the pair is pinned (the hosted one, or
 *  `--trust-notary <contract>:<account>`), or why its anchor cannot be checked. */
const notaryRead = (ctx: Ctx, network: Recording["subject"]["network"], seg: LogSegment) =>
  readNotaryFor(seg, network, async (contract, account, log) => {
    if (!ctx.deps.readCheckpoints) throw new Error("reading the notary needs the network");
    return ctx.deps.readCheckpoints(contract, account, log);
  }, flagStrings(ctx.args, "trust-notary").flatMap((v) => v.split(",")).map(parseNotaryPair));

/** The agreement's on-chain Accord events (transaction and event) from the app's timeline, for the completeness check. */
async function chainEvents(ctx: Ctx, id: string): Promise<Pick<BlackboxOptions, "events" | "eventsUnread">> {
  const app = (flagString(ctx.args, "app") ?? ctx.env.ACCORD_APP_URL ?? DEFAULT_APP).replace(/\/+$/, "");
  const url = `${app}/api/agreements/${encodeURIComponent(id)}/activity`;
  try {
    if (!ctx.deps.fetchJson) return { eventsUnread: "reading the app is not available here" };
    const { status, body } = await ctx.deps.fetchJson(url);
    const b = body as { entries?: unknown; complete?: unknown; error?: string } | null;
    if (status !== 200) return { eventsUnread: `${url} answered ${status}${b?.error ? `: ${b.error}` : ""}` };
    if (!Array.isArray(b?.entries)) return { eventsUnread: `${url} did not list the agreement's events` };
    if (b.complete !== true) return { eventsUnread: `${url} could not read every transaction of the agreement` };
    const list = b.entries as { tx?: unknown; event?: unknown }[];
    if (!list.every((e) => typeof e?.tx === "string" && typeof e?.event === "string")) return { eventsUnread: `${url} did not name each event's transaction and event` };
    return { events: list.map((e) => ({ tx: e.tx as string, event: e.event as string })) };
  } catch (e) {
    return { eventsUnread: `${url} could not be read: ${(e as Error).message}` };
  }
}

/**
 * `blackbox build`: a Black Box recording (`accord.blackbox.v1`, INTERFACES.md 16a): every on-chain event of the
 * agreement as an `accord.receipt.v1` (archival RPC, no key) and the receipt log's slice about it from the app
 * (`GET <app>/api/blackbox/<agreement>/log`). `blackbox verify`: checks a recording, each entry `pass`, `fail` or `not
 * checked`, the log's anchor against the checkpoints read from the notary on chain (`not checked` when it cannot be
 * read) and its signatures against `--trust-key`; exits 1 when any entry fails.
 */
const blackbox: Handler = async (ctx) => {
  const sub = pos(ctx, 0, "build|verify");
  const trust = flagString(ctx.args, "trust-key");
  const trustedKeys = trust ? trust.split(",") : undefined;
  if (sub === "verify") {
    const file = pos(ctx, 1, "file");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await ctx.deps.readText(file));
    } catch (e) {
      if (e instanceof SyntaxError) throw new Error(`${file} is not JSON`);
      throw e;
    }
    const opts: BlackboxOptions = { trustHeads: flagStrings(ctx.args, "trust-head"), trustProducers: flagStrings(ctx.args, "trust-producers"), trustedKeys };
    let notaryNote: string | null = null;
    const rec = isRecording(parsed) ? parsed : null;
    if (rec && typeof rec.log?.log === "string" && typeof rec.subject?.network === "string") {
      const read = await notaryRead(ctx, rec.subject.network, rec.log!);
      if ("unread" in read) {
        opts.unread = read.unread;
        notaryNote = `the log's anchor is not checked: ${read.unread}`;
      } else opts.notary = read.notary;
    }
    if (rec && typeof rec.subject?.agreement === "string") Object.assign(opts, await chainEvents(ctx, rec.subject.agreement));
    const r = verifyRecording(parsed, opts);
    if (notaryNote) r.unchecked.push(notaryNote);
    ctx.out.block(formatRecording(r), { file, ...r });
    return r.ok ? 0 : 1;
  }
  if (sub !== "build") throw new Error(`unknown: blackbox ${sub}`);
  const id = requireFlag(ctx.args, "agreement");
  const outPath = flagString(ctx.args, "out");
  if (outPath !== undefined && !ctx.deps.writeNewFile) throw new Error("writing files is not available here");
  if (!ctx.deps.receiptBuilder) throw new Error("blackbox build is not available here");
  const network = (flagString(ctx.args, "network") ?? ctx.env.NEAR_NETWORK ?? "testnet") as Recording["subject"]["network"];
  const archivalRpc = flagString(ctx.args, "archival-rpc") ?? (ctx.env.NEAR_ARCHIVAL_RPC_URL || undefined);
  const receipts = await ctx.deps.receiptBuilder({ archivalRpc }).forAgreement(id, { limit: flagInt(ctx.args, "limit") });
  const gaps: Recording["gaps"] = [];
  let log: LogSegment | null = null;
  let notaryOpts: Pick<BlackboxOptions, "notary" | "unread"> = {};
  {
    const app = (flagString(ctx.args, "app") ?? ctx.env.ACCORD_APP_URL ?? DEFAULT_APP).replace(/\/+$/, "");
    const url = `${app}/api/blackbox/${encodeURIComponent(id)}/log`;
    try {
      if (!ctx.deps.fetchJson) throw new Error("reading the app is not available here");
      const { status, body } = await ctx.deps.fetchJson(url);
      const b = body as { segment?: LogSegment | null; gap?: string | null; error?: string } | null;
      if (status !== 200) gaps.push({ what: "receipt log", reason: `${url} answered ${status}${b?.error ? `: ${b.error}` : ""}` });
      else {
        log = b?.segment ?? null;
        if (b?.gap) gaps.push({ what: "receipt log", reason: b.gap });
      }
    } catch (e) {
      gaps.push({ what: "receipt log", reason: `${url} could not be read: ${(e as Error).message}` });
    }
    // the checkpoints come from the notary on chain, never from the app's answer
    if (log) {
      const read = await notaryRead(ctx, network, log);
      if ("unread" in read) {
        gaps.push({ what: "notary checkpoints", reason: `not read: ${read.unread}; the checkpoints in the file are the app's and no check takes them` });
        notaryOpts = { unread: read.unread };
      } else {
        log = withCheckpoints(log, read.notary, read.notary.checkpoints);
        notaryOpts = { notary: read.notary };
      }
    }
  }
  const recording: Recording = {
    schema: BLACKBOX_SCHEMA, subject: { agreement: id, network }, recorded_at: ctx.deps.now?.() ?? new Date().toISOString(),
    receipts, log, gaps,
  };
  const r = verifyRecording(recording, { ...notaryOpts, trustedKeys });
  if (!receipts.length && !log) {
    ctx.out.fail(`blackbox build: nothing recorded for ${id}: no Accord event and no log record`, { agreement: id, error: "nothing recorded", gaps });
    return 1;
  }
  if (outPath === undefined) {
    ctx.out.block([toJson(recording)], recording);
    return 0;
  }
  await ctx.deps.writeNewFile!(outPath, `${toJson(recording)}\n`);
  ctx.out.block([
    header("blackbox build", id),
    line("wrote", `${outPath} · ${receipts.length} on-chain ${receipts.length === 1 ? "receipt" : "receipts"} · ${log ? `${log.entries.length} log ${log.entries.length === 1 ? "record" : "records"} (entries ${log.from}..${log.from + log.links.length - 1})` : "no log records"}`),
    ...gaps.map((g) => line("gap", `${g.what}: ${g.reason}`)),
    line("check", `${r.counts.pass} pass · ${r.counts.fail} fail · ${r.counts.not_checked} not checked (accord blackbox verify ${outPath})`),
  ], { agreement: id, out: outPath, receipts: receipts.length, log: log ? log.entries.length : 0, gaps, counts: r.counts });
  return 0;
};

export const COMMANDS: Record<string, Handler> = {
  create, seal, negotiate, approve, fund, recipient, deliver, accept, dispute, agent, pay, exception, period, claim,
  close, withdraw, show, refusals, receipts, receipt, check, "fund-quote": fundQuote, verify: verifyCmd, "sealed-check": sealedCheck, watch, recycle, tender, log: logCmd, blackbox,
};

/** Commands that read only; they run without `--as`. */
export const READ_ONLY = new Set(["show", "refusals", "receipts", "receipt", "check", "fund-quote", "verify", "watch", "log", "blackbox"]);

export const USAGE = `accord <command> [--network testnet] [--factory <id>] [--as buyer|vendor|authority|agent|keeper] [--json] [--rpc <url>]

  create --title <t> [--vendor <a>] [--authority <a>] [--kind procurement|market-making] [--mode demo|live] [--canaries a,b] [--params <file>]
  seal --agreement <a> --mandate <file>                       (--as buyer|vendor)
  negotiate --agreement <a>
  approve --agreement <a> [--terms <hash>]                    (--as buyer|vendor)
  fund <amount> --agreement <a> [--raw]                       (--as buyer)
  recipient propose <account> --domain <d> | approve <v> | accept <v> [--acknowledge-warnings] | activate <v> | cancel <v>
  deliver <item> (--evidence <sha256> | --file <path>) --uri <uri>   (--as vendor)
  accept <item> | dispute <item> --reason <r>                 (--as buyer)
  agent install [--allowance <NEAR>] [--out <file>] | agent revoke   (--as buyer)
  pay <item> <amount> --to <recipient> [--memo <m>] [--preflight on|off]   (--as agent)
  exception request <item> <amount> --reason <r> [--waive-evidence] | approve <id> | reject <id>
  period resolve <n> --pay|--close | period close <n>
  claim <item> | close [--mutual] | withdraw
  show | refusals [--from n] [--limit n] | receipts | check <account> | verify   --agreement <a>
  fund-quote --agreement <a> [--from base|eth|arb|sol]        (NEAR Intents 1Click, dry quote)
  receipt build --agreement <a> (--tx <hash> [--receipt <id> --log <n>] | --all [--limit <n>]) [--out <file>] [--archival-rpc <url>]
  receipt verify <file> [--trust-head <block hash>]... [--trust-producers <hash>]...   (offline: no RPC, no factory)
  blackbox build --agreement <a> [--out <file>] [--limit <n>] [--app <url>] [--trust-key <k>] [--trust-notary <c>:<a>] [--archival-rpc <url>]
  blackbox verify <file> [--trust-key <k>] [--trust-notary <contract>:<account>] [--trust-head <block hash>]... [--trust-producers <hash>]...
                                                              (a Black Box recording; its log anchored against the notary read on chain)
  sealed-check --agreement <a>                                (--as buyer|vendor)
  watch --agreement <a> [--interval <s>] [--count <n>]
  log verify <file> [--log <name>] [--trust-key <k>] [--require-signatures] [--notary <id> --account <a>]
                                                              (a receipt log, offline; anchored against the notary's checkpoints)
  recycle [--token <id>] [--to <account>] [--amount <x>]      (signs as RECIPIENT_ACCOUNT)
  tender list | show <job> | key | link <account> | bid <job> --price <USDC> --agent <label> [--account <you.testnet>] [--wait] [--deliver <cmd>]
         | reveal <job> | award <job> | work <job> --deliver <cmd>
                                                              (open tenders: your own bidder key, no NEAR; the relay pays the gas;
                                                               --account shows the agent on your dashboard to approve; a winner's
                                                               work: seal, approve, prove its payee, deliver the output of --deliver,
                                                               get paid)

Amounts are in the agreement's token (\`12.5\`: tUSDC on the test-token factory, USDC on Circle's); --raw takes base units. Keys come from .env; only public keys are printed.`;
