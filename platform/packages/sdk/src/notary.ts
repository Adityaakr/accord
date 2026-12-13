// The notary contract (contracts/notary, INTERFACES.md section 15a): where a receipt log's head is checkpointed on
// NEAR. Any account checkpoints its own logs; a verifier reads the newest head with a view call and checks the log
// reaches it (`verifyChain`'s anchor domain).

import type { Chain, Signer, TxResult } from "./chain.js";
import type { LogCheckpoint } from "./receiptlog.js";

/** Attached to every checkpoint: the first of a log pays its storage (about 0.002 NEAR), the rest is refunded. */
export const NOTARY_DEPOSIT = 10_000_000_000_000_000_000_000n;

export interface NotaryCheckpoint { seq: number; head: string; block: number; at: number }

export async function readCheckpoint(chain: Chain, notary: string, account: string, log: string): Promise<LogCheckpoint | null> {
  const c = await chain.view<NotaryCheckpoint | null>(notary, "get_checkpoint", { account, log });
  return c ? { log, seq: c.seq, head: c.head, contract: notary, block: c.block } : null;
}

/** Checkpoints `head` at `seq`; throws with the contract's error when it is refused (ERR_SEQ_NOT_AFTER and the like). */
export async function checkpointLog(signer: Signer, notary: string, c: { log: string; seq: number; head: string }): Promise<LogCheckpoint & { tx: string; result: TxResult }> {
  const r = await signer.call(notary, "checkpoint", { log: c.log, seq: c.seq, head: c.head }, { deposit: NOTARY_DEPOSIT });
  if (!r.ok) throw new Error(`notary refused the checkpoint: ${r.failure ?? "failed"}`);
  const v = r.value as Partial<NotaryCheckpoint> | null;
  if (v?.head && v.head !== c.head) throw new Error(`notary kept head ${v.head} at ${v.seq}: the log forked (log_fork)`);
  return { log: c.log, seq: c.seq, head: c.head, contract: notary, tx: r.txHash, ...(v?.block ? { block: v.block } : {}), result: r };
}
