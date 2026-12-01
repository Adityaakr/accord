// What the keeper reads each loop, and how often. Every loop used to list every agreement from id 1 and read each
// one's state (about 140 view calls a loop for 136 agreements on 1 Dec 2026, about 3 a second around the clock), when
// all but a handful had ended. That alone was more than the free public RPC endpoints allow one Railway egress: the
// overflow ran on the fallback endpoint all day, and when that one throttled too (29 Nov and 1 Dec 2026), every read
// of the app, the agent and the keeper failed. So:
//
// - the list is read incrementally: only ids after the last one seen;
// - an agreement seen Settled, NoDeal or Cancelled is read again only after `endedRecheckMs` (an hour by default,
//   spread so they do not come due together): the keeper has nothing to do in an ended room, and from release 4 the
//   contract never leaves those states (review_state_tests.rs); the recheck covers releases 1 to 3;
// - when the RPC is busy (every endpoint rate limited or unreachable), the pass stops and the next one waits longer,
//   up to `maxBackoffMs`, instead of sending six attempts for each of the remaining agreements.

import type { AgreementRecord } from "@accord/sdk";

export const ENDED_STATES: readonly string[] = ["Settled", "NoDeal", "Cancelled"];
const PAGE = 100;

export interface ScanOptions {
  /** How long an ended agreement is skipped before it is read again (ms, default one hour). */
  endedRecheckMs?: number;
  /** The loop's normal wait (ms, default 15 s) and the longest wait after busy passes (ms, default 2 min). */
  loopMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  random?: () => number;
}

/** Reads one page of agreement records with ids from `from` (the factory's `agreements` view). */
export type ListPage = (from: number, limit: number) => Promise<AgreementRecord[]>;

export class AgreementScan {
  private readonly known: AgreementRecord[] = [];
  private nextId = 1;
  private readonly endedUntil = new Map<string, number>();
  private busyPasses = 0;
  private readonly opts: Required<ScanOptions>;

  constructor(options: ScanOptions = {}) {
    this.opts = { endedRecheckMs: 3_600_000, loopMs: 15_000, maxBackoffMs: 120_000, now: Date.now, random: Math.random, ...options };
  }

  /** Every agreement record so far: the ones read before, plus any created since (one page read when none are). */
  async records(list: ListPage): Promise<AgreementRecord[]> {
    for (;;) {
      const page = await list(this.nextId, PAGE);
      for (const r of page) {
        if (r.id < this.nextId) continue;
        this.known.push(r);
        this.nextId = r.id + 1;
      }
      if (page.length < PAGE) return this.known;
    }
  }

  /** The records to read this pass: all but the ended ones whose recheck is not due yet. */
  due(records: AgreementRecord[]): AgreementRecord[] {
    const now = this.opts.now();
    return records.filter((r) => (this.endedUntil.get(r.account) ?? 0) <= now);
  }

  /** Notes the state read for an agreement; true when it has ended, so the keeper has nothing to do there. */
  seen(account: string, state: string): boolean {
    if (!ENDED_STATES.includes(state)) {
      this.endedUntil.delete(account);
      return false;
    }
    // between 0.75 and 1.25 of the recheck period, so a restart's first pass does not bring them all due at once
    const spread = this.opts.endedRecheckMs * (0.75 + this.opts.random() / 2);
    this.endedUntil.set(account, this.opts.now() + Math.round(spread));
    return true;
  }

  /** How many agreements are skipped as ended right now. */
  get skipped(): number {
    const now = this.opts.now();
    let n = 0;
    for (const until of this.endedUntil.values()) if (until > now) n++;
    return n;
  }

  /** The wait before the next pass: the loop's own after a pass that finished, longer after each busy one. */
  nextWait(busy: boolean): number {
    if (!busy) {
      this.busyPasses = 0;
      return this.opts.loopMs;
    }
    this.busyPasses = Math.min(this.busyPasses + 1, 16);
    return Math.min(this.opts.maxBackoffMs, this.opts.loopMs * 2 ** this.busyPasses);
  }
}
