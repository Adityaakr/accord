// Checkpoints the receipt log's head on NEAR (contracts/notary): at most once every `everyMs`, and only when the log
// grew since the last checkpoint (the newer of the store's record and the notary's view), so an idle deployment spends
// nothing; a failed pass also waits out the interval. Liveness, like the rest of the keeper: a
// missed checkpoint leaves newer entries `pending`, never wrong, and the next one covers them.

import type { LogCheckpoint } from "@accord/sdk";

export interface CheckpointDeps {
  head(log: string): Promise<{ seq: number; entry_hash: string } | null>;
  /** The newest checkpoint this store recorded. */
  last(log: string): Promise<LogCheckpoint | null>;
  /** The newest checkpoint the notary holds for this account (it may be ahead of the store: a lost record, a new store). */
  onChain(log: string): Promise<LogCheckpoint | null>;
  checkpoint(c: { log: string; seq: number; head: string }): Promise<LogCheckpoint & { tx: string }>;
  record(c: LogCheckpoint & { contract: string; tx: string }): Promise<void>;
  now?(): number;
}

export class LogCheckpointer {
  private lastAt = 0;
  private lastSeq: number | null | undefined;
  constructor(private readonly log: string, private readonly everyMs: number, private readonly d: CheckpointDeps) {}

  /** One pass: a line saying what it did, or null when nothing was due. */
  async step(): Promise<string | null> {
    const now = this.d.now?.() ?? Date.now();
    if (now - this.lastAt < this.everyMs) return null;
    this.lastAt = now;
    if (this.lastSeq === undefined) {
      const [stored, chain] = await Promise.all([this.d.last(this.log), this.d.onChain(this.log)]);
      const seqs = [stored?.seq, chain?.seq].filter((x): x is number => typeof x === "number");
      this.lastSeq = seqs.length ? Math.max(...seqs) : null;
    }
    const head = await this.d.head(this.log);
    if (!head || (this.lastSeq !== null && head.seq <= this.lastSeq)) return null;
    const c = await this.d.checkpoint({ log: this.log, seq: head.seq, head: head.entry_hash });
    this.lastSeq = head.seq;
    await this.d.record({ ...c, contract: c.contract ?? "", tx: c.tx });
    return `checkpoint ${this.log} · seq ${head.seq} · head ${head.entry_hash.slice(0, 12)}… · tx ${c.tx}`;
  }
}
