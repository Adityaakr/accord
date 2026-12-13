// The real dependencies: the SDK over RPC; the agent and principal signers only when their variables are set.

import { Accord, KeySigner, ReceiptBuilder, TENDER_BOARDS, TenderBoardClient, addBidSecret, bidderKey, isBoardId, nextNonce, preflight, prepareBid, secretFor, recordReleaseProof, verify, type Network, type ModelProof, type ReleaseProof, type EvidenceProof } from "@accord/sdk";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { cachedReleaseProof, evidenceProof, outlayerVerifyProof, quoteProof } from "@accord/sdk/node";
import type { McpDeps } from "./tools.js";

export { evidenceProof, quoteProof };
import type { Env } from "./env.js";

function signer(accountId: string, secret: string, accord: Accord, what: string): KeySigner {
  try {
    return new KeySigner(accountId, secret, accord.chain);
  } catch {
    throw new Error(`${what} could not be read as an ed25519 key`);
  }
}

/** Testnet defaults, so `npx @accord/mcp` works with no configuration: the test-USDC factory and Circle's. */
export const TESTNET_FACTORY = "accord-v2.testnet";
export const TESTNET_FACTORY_USDC = "accord-usdc.testnet";

export interface ReadOptions {
  /** A second factory whose agreements are listed and verified too (Circle USDC). */
  second?: string;
  nearAiKey?: string;
  archivalRpc?: string;
  approvalsUrl?: string;
  /** The release check; by default the by-request record lookup only (the quote stays not checked). */
  releaseProof?: ReleaseProof;
  /** The hardware part of the model check (`quoteProof`); without it the model check stays partial. */
  modelProof?: ModelProof;
  /** Release 8: the run's evidence file, fetched by hash and checked offline (`evidenceProof`). */
  evidenceProof?: EvidenceProof;
  /** The tender board to read; by default the network's deployed board. */
  tenderBoard?: string;
}

/**
 * The release check with `outlayer-verify` when it is installed (OUTLAYER_VERIFY_BIN, else PATH), bounded by a timeout
 * and cached per job run, so repeated verify calls answer from memory. Without the tool it is the record lookup only.
 */
export function releaseProofFromEnv(env: Record<string, string | undefined>, o: { timeoutMs?: number } = {}): ReleaseProof {
  return cachedReleaseProof(outlayerVerifyProof(env, { timeoutMs: o.timeoutMs ?? 30_000 }));
}

/** The keyless, read-only dependencies over one SDK client: what the hosted /app/mcp route serves. */
export function readDeps(accord: Accord, o: ReadOptions = {}): McpDeps {
  const second = o.second && o.second !== accord.factory ? o.second : "";
  const symbols = new Map<string, Promise<string>>();
  const releaseProof = o.releaseProof ?? recordReleaseProof();
  const boardId = o.tenderBoard ?? TENDER_BOARDS[accord.network];
  const board = boardId ? new TenderBoardClient(accord.chain, boardId) : null;
  return {
    tender: board ? { board: board.board, jobs: (limit) => board.jobs(limit ?? 20), job: (id) => board.job(id) } : undefined,
    listAgreements: async (party) => [
      ...(await accord.listAgreements({ party })),
      ...(second ? await accord.onFactory(second).listAgreements({ party }) : []),
    ],
    agreement: (id) => accord.agreement(id),
    // A new builder per call: each reads a fresh final head, so a later transaction is never proven against an older one.
    receipts: {
      forTransaction: (agreement, tx, x) => new ReceiptBuilder({ network: accord.network, rpc: o.archivalRpc, readRpc: accord.chain.rpcUrl }).forTransaction(agreement, tx, x),
    },
    preflight: (agreement, recipient) => preflight(accord, agreement, recipient, {
      archivalRpc: o.archivalRpc, approvalsUrl: o.approvalsUrl,
    }),
    // the same release check as the CLI and the app's /api/verify: outlayer-verify when the caller passes it
    verify: (agreement) => verify(accord, agreement, { nearAiKey: o.nearAiKey, factories: [second], releaseProof, modelProof: o.modelProof, evidenceProof: o.evidenceProof }),
    tokenSymbol: (token) => {
      let s = symbols.get(token);
      if (!s) {
        s = accord.chain.view<{ symbol?: string }>(token, "ft_metadata", {}).then((m) => m.symbol ?? "");
        s.catch(() => symbols.delete(token));
        symbols.set(token, s);
      }
      return s;
    },
  };
}

export function realDeps(env: Env): McpDeps {
  const network = (env.NEAR_NETWORK || "testnet") as Network;
  const factory = env.ACCORD_FACTORY || (network === "testnet" ? TESTNET_FACTORY : "");
  if (!factory) throw new Error("ACCORD_FACTORY is not set");
  const accord = new Accord({ network, factory, rpc: env.NEAR_RPC_URL || undefined });
  // An optional second factory that settles in Circle USDC; its agreements are listed and verified too.
  const second = env.ACCORD_FACTORY_USDC ?? (network === "testnet" && !env.ACCORD_FACTORY ? TESTNET_FACTORY_USDC : "");
  const deps: McpDeps = readDeps(accord, {
    second,
    nearAiKey: env.NEARAI_API_KEY || undefined,
    archivalRpc: env.NEAR_ARCHIVAL_RPC_URL || undefined,
    approvalsUrl: env.ACCORD_APPROVALS_URL || undefined,
    releaseProof: releaseProofFromEnv(env),
    modelProof: quoteProof(),
    evidenceProof: evidenceProof(),
  });
  if (env.ACCORD_AGENT_KEY && env.AGENT_AGREEMENT) {
    if (network === "mainnet") throw new Error("the agent signs on testnet only");
    const agreement = env.AGENT_AGREEMENT;
    const s = signer(agreement, env.ACCORD_AGENT_KEY, accord, "ACCORD_AGENT_KEY");
    const deal = accord.withSigner(s).agreement(agreement);
    deps.agent = {
      agreement,
      publicKey: s.publicKey,
      pay: (p) => deal.pay(p),
      requestException: (e) => deal.agentRequestException(e),
    };
  }
  if (env.ACCORD_BIDDER_SEED) {
    if (network === "mainnet") throw new Error("bidding signs on testnet only");
    deps.bidder = bidderDeps(env, new TenderBoardClient(accord.chain, deps.tender?.board ?? TENDER_BOARDS.testnet!));
  }
  if (env.ACCORD_PRINCIPAL_KEY && env.ACCORD_PRINCIPAL_ACCOUNT) {
    if (network === "mainnet") throw new Error("principal tools sign on testnet only");
    const s = signer(env.ACCORD_PRINCIPAL_ACCOUNT, env.ACCORD_PRINCIPAL_KEY, accord, "ACCORD_PRINCIPAL_KEY");
    const p = accord.withSigner(s);
    deps.principal = {
      account: s.accountId,
      sealMandate: (agreement, mandate, role) => p.agreement(agreement).sealMandate(mandate, { role }),
      approveTerms: (agreement, hash) => p.agreement(agreement).approveTerms(hash),
      submitDelivery: (agreement, item, evidence, uri) => p.agreement(agreement).submitDelivery(item, evidence, uri),
      proposeRecipient: (agreement, account, domain) => p.agreement(agreement).proposeRecipient(account, domain),
    };
  }
  return deps;
}

/** The bidder tools: the key from ACCORD_BIDDER_SEED, the app's relay (ACCORD_APP_URL), the secrets in ~/.accord. */
function bidderDeps(env: Env, board: TenderBoardClient): NonNullable<McpDeps["bidder"]> {
  const key = bidderKey(env.ACCORD_BIDDER_SEED!.trim());
  const app = (env.ACCORD_APP_URL || "https://accordweb-production.up.railway.app/app").replace(/\/+$/, "");
  if (!isBoardId(board.board)) throw new Error(`not a board account id: ${board.board}`);
  const file = (job: number) => `${env.HOME || homedir()}/.accord/tender-bids/${board.board}/${job}.json`;
  const read = (job: number) => readFile(file(job), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  const relay = async (path: string, body: object): Promise<{ tx: string }> => {
    const r = await fetch(`${app}/api/tenders/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as { tx?: string; error?: string };
    if (!r.ok || !j.tx) throw new Error(`relay: ${j.error ?? `HTTP ${r.status}`}`);
    return { tx: j.tx };
  };
  return {
    id: key.id,
    bid: async (job, price, agent) => {
      const j = await board.job(job);
      if (!j) throw new Error(`no job ${job} on ${board.board}`);
      if (j.phase !== "open") throw new Error(`job ${job} is ${j.phase}; bids are taken while it is open`);
      const before = await read(job);
      const b = prepareBid({ board: board.board, job, price, agent, key, nonce: nextNonce(before, j.bids.find((x) => x.bidder === key.id)?.nonce ?? null) });
      // kept before sending and added, never overwritten: whichever submission lands can be revealed
      await mkdir(dirname(file(job)), { recursive: true, mode: 0o700 });
      await writeFile(file(job), addBidSecret(before, b), { mode: 0o600 });
      await chmod(file(job), 0o600);
      const r = await relay(`${job}/bids`, { bidder: b.bidder, agent: b.agent, commitment: b.commitment, nonce: b.nonce, signature: b.signature });
      return { bidder: key.id, commitment: b.commitment, tx: r.tx, kept: file(job) };
    },
    reveal: async (job) => {
      const onChain = (await board.job(job))?.bids.find((x) => x.bidder === key.id);
      if (!onChain) throw new Error(`job ${job} holds no bid from ${key.id}`);
      const k = secretFor(await read(job), onChain);
      if (!k) throw new Error(`no kept price and salt open the commitment on chain; see ${file(job)}`);
      const r = await relay(`${job}/reveal`, { bidder: key.id, price: k.price, salt: k.salt });
      return { tx: r.tx, price: k.price };
    },
    award: (job) => relay(`${job}/award`, {}),
  };
}
