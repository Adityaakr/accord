// The notary contract (contracts/notary, INTERFACES.md section 15a): where a receipt log's head is checkpointed on
// NEAR. Any account checkpoints its own logs; the contract keeps every one, and a verifier reads them all with view
// calls (`readCheckpoints`) and checks the log reaches each of them (`verifyChain`'s anchor domain).

import type { Chain, Signer, TxResult } from "./chain.js";
import type { LogCheckpoint } from "./receiptlog.js";

/** Attached to every checkpoint: each pays its own storage (about 0.002 NEAR), the rest is refunded. */
export const NOTARY_DEPOSIT = 10_000_000_000_000_000_000_000n;

export interface NotaryCheckpoint { seq: number; head: string; block: number; at: number }

/** The most checkpoints the contract returns per `get_checkpoints` call. */
const PAGE = 100;

const toLog = (c: NotaryCheckpoint, log: string, notary: string): LogCheckpoint => ({ log, seq: c.seq, head: c.head, contract: notary, block: c.block });

/** Every checkpoint `account` made of `log`, oldest first, read page by page. */
export async function readCheckpoints(chain: Chain, notary: string, account: string, log: string): Promise<LogCheckpoint[]> {
  const out: LogCheckpoint[] = [];
  for (let from = 0; ;) {
    const page = await chain.view<NotaryCheckpoint[]>(notary, "get_checkpoints", { account, log, from_seq: from, limit: PAGE });
    out.push(...page.map((c) => toLog(c, log, notary)));
    if (page.length < PAGE) return out;
    from = page[page.length - 1]!.seq + 1;
  }
}

/** The newest checkpoint `account` made of `log`. */
export async function readCheckpoint(chain: Chain, notary: string, account: string, log: string): Promise<LogCheckpoint | null> {
  const c = await chain.view<NotaryCheckpoint | null>(notary, "get_checkpoint", { account, log });
  return c ? toLog(c, log, notary) : null;
}

/** Checkpoints `head` at `seq`; throws with the contract's error when it is refused (ERR_SEQ_NOT_AFTER and the like). */
export async function checkpointLog(signer: Signer, notary: string, c: { log: string; seq: number; head: string }): Promise<LogCheckpoint & { tx: string; result: TxResult }> {
  const r = await signer.call(notary, "checkpoint", { log: c.log, seq: c.seq, head: c.head }, { deposit: NOTARY_DEPOSIT });
  if (!r.ok) throw new Error(`notary refused the checkpoint: ${r.failure ?? "failed"}`);
  const v = r.value as Partial<NotaryCheckpoint> | null;
  if (v?.head && v.head !== c.head) throw new Error(`notary kept head ${v.head} at ${v.seq}: the log forked (log_fork)`);
  return { log: c.log, seq: c.seq, head: c.head, contract: notary, tx: r.txHash, ...(v?.block ? { block: v.block } : {}), result: r };
}
