// Checkpoints the receipt log's head on NEAR (contracts/notary): at most once every `everyMs`, and only when the log
// grew since the last checkpoint, so an idle deployment spends nothing. Liveness, like the rest of the keeper: a
// missed checkpoint leaves newer entries `pending`, never wrong, and the next one covers them.

import type { LogCheckpoint } from "@accord/sdk";

export interface CheckpointDeps {
  head(log: string): Promise<{ seq: number; entry_hash: string } | null>;
  /** The newest checkpoint already made (this store's record of them, or the notary's view). */
  last(log: string): Promise<LogCheckpoint | null>;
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
    if (this.lastSeq === undefined) this.lastSeq = (await this.d.last(this.log))?.seq ?? null;
    const head = await this.d.head(this.log);
    if (!head || (this.lastSeq !== null && head.seq <= this.lastSeq)) return null;
    const c = await this.d.checkpoint({ log: this.log, seq: head.seq, head: head.entry_hash });
    await this.d.record({ ...c, contract: c.contract ?? "", tx: c.tx });
    this.lastAt = now;
    this.lastSeq = head.seq;
    return `checkpoint ${this.log} · seq ${head.seq} · head ${head.entry_hash.slice(0, 12)}… · tx ${c.tx}`;
  }
}
