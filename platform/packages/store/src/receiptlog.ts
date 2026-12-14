// The receipt log's storage (INTERFACES.md section 15a): append-only and hash-chained. In Postgres a trigger refuses
// every UPDATE, DELETE and TRUNCATE on the log and its checkpoints, and appends to one log are serialised by an
// advisory lock so two processes never take the same sequence number. The JSON file used for local development
// cannot refuse an edit, so there the chain is what shows one: `verify()` fails at the first edited entry.
//
// The same trigger function makes the other records of what happened append-only or write-once: `org_audit` (no
// update or delete, and no longer deleted with its org), `agent_actions` (an outcome is written once, after
// `sending`) and `inbox_messages` (a processed message is never changed again).

import {
  LOG_GENESIS, MAX_BLACKBOX_LOG_ENTRIES, OPS_LOG, chainEntry, configChange, logSegment, receiptKey, recordingRole, sealRecord, verifyChain,
  type Actor, type ChainReport, type ChangeKind, type ChangeRecord, type LogCheckpoint, type LogEntry, type LogRecord,
  type LogSegment, type ReceiptKey, type VerifyChainOptions,
} from "@accord/sdk";
import type pg from "pg";

export interface ReceiptLogTables {
  receiptLog?: LogEntry[];
  receiptCheckpoints?: (LogCheckpoint & { at: string })[];
}

export const RECEIPT_LOG_SCHEMA = `
create table if not exists receipt_log (log text not null, seq bigint not null, prev text not null,
  entry_hash text not null unique, binding_hash text not null, record jsonb not null, sig jsonb,
  stored_at timestamptz not null default now(), primary key (log, seq));
create table if not exists receipt_checkpoints (log text not null, seq bigint not null, head text not null,
  contract text not null, tx text not null, block bigint, at timestamptz not null default now(), primary key (log, seq, tx));
create or replace function accord_append_only() returns trigger language plpgsql as $$
begin raise exception 'ERR_APPEND_ONLY: % on % is refused', TG_OP, TG_TABLE_NAME; end $$;
create or replace function accord_write_once() returns trigger language plpgsql as $$
begin
  if TG_OP = 'DELETE' then raise exception 'ERR_APPEND_ONLY: DELETE on % is refused', TG_TABLE_NAME; end if;
  if TG_TABLE_NAME = 'agent_actions' then
    if old.outcome <> 'sending' or new.id <> old.id or new.agreement <> old.agreement or new.at <> old.at
      or new.trigger <> old.trigger or new.instruction <> old.instruction or new.intent <> old.intent then
      raise exception 'ERR_APPEND_ONLY: agent action % already has its outcome', old.id;
    end if;
  elsif TG_TABLE_NAME = 'inbox_messages' then
    if old.processed_at is not null or new.id <> old.id or new.agreement <> old.agreement or new.body <> old.body
      or new.subject <> old.subject or new.sender <> old.sender or new.received_at <> old.received_at then
      raise exception 'ERR_APPEND_ONLY: inbox message % was already processed', old.id;
    end if;
  end if;
  return new;
end $$;
create or replace trigger receipt_log_append_only before update or delete on receipt_log for each row execute function accord_append_only();
create or replace trigger receipt_log_no_truncate before truncate on receipt_log for each statement execute function accord_append_only();
create or replace trigger receipt_checkpoints_append_only before update or delete on receipt_checkpoints for each row execute function accord_append_only();
create or replace trigger receipt_checkpoints_no_truncate before truncate on receipt_checkpoints for each statement execute function accord_append_only();
alter table org_audit drop constraint if exists org_audit_org_id_fkey;
create or replace trigger org_audit_append_only before update or delete on org_audit for each row execute function accord_append_only();
create or replace trigger agent_actions_write_once before update or delete on agent_actions for each row execute function accord_write_once();
create or replace trigger inbox_messages_write_once before update or delete on inbox_messages for each row execute function accord_write_once();
`;

export interface ReceiptLogBackend {
  db(): Promise<pg.Pool | null>;
  read(): ReceiptLogTables;
  mutate(f: (d: ReceiptLogTables) => void): void;
}

const json = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;

function entryRow(r: Record<string, unknown>): LogEntry {
  return {
    log: String(r.log), seq: Number(r.seq), prev: String(r.prev), entry_hash: String(r.entry_hash),
    binding_hash: String(r.binding_hash), record: json<LogRecord>(r.record), sig: r.sig == null ? null : json<LogEntry["sig"]>(r.sig),
  };
}
function checkpointRow(r: Record<string, unknown>): LogCheckpoint {
  return { log: String(r.log), seq: Number(r.seq), head: String(r.head), contract: String(r.contract), tx: String(r.tx), ...(r.block == null ? {} : { block: Number(r.block) }) };
}

/**
 * The sealer's key from ACCORD_RECEIPT_KEY (`ed25519:…`); without it entries are chained but unsigned. The process's
 * own key is read once, on first use (after a service has loaded its `.env`): a malformed one is reported then and
 * entries go unsigned, so sealing never fails an action over it.
 */
let envKey: ReceiptKey | null | undefined;
export function receiptKeyFromEnv(env: Record<string, string | undefined> = process.env): ReceiptKey | null {
  if (env !== process.env) return env.ACCORD_RECEIPT_KEY?.trim() ? receiptKey(env.ACCORD_RECEIPT_KEY) : null;
  if (envKey === undefined) {
    try {
      envKey = env.ACCORD_RECEIPT_KEY?.trim() ? receiptKey(env.ACCORD_RECEIPT_KEY) : null;
    } catch {
      envKey = null;
      console.error("receipts: ACCORD_RECEIPT_KEY is not an ed25519 key; entries are chained but unsigned");
    }
  }
  return envKey;
}

export function receiptLogStore(b: ReceiptLogBackend) {
  const store = {
    /** Seals `record` with the env key (or the one given) and appends it at the head of `log`. */
    async append(record: LogRecord, o: { log?: string; key?: ReceiptKey | null } = {}): Promise<LogEntry> {
      const log = o.log ?? OPS_LOG;
      const sealed = sealRecord(record, o.key === undefined ? receiptKeyFromEnv() : o.key);
      const p = await b.db();
      if (p) {
        const c = await p.connect();
        try {
          await c.query("begin");
          await c.query("select pg_advisory_xact_lock(hashtext($1))", [`receipt_log|${log}`]);
          const h = await c.query("select seq, entry_hash from receipt_log where log = $1 order by seq desc limit 1", [log]);
          const head = h.rows[0] ? { seq: Number(h.rows[0].seq), entry_hash: String(h.rows[0].entry_hash) } : null;
          const e = chainEntry(log, head, sealed);
          await c.query(
            "insert into receipt_log (log, seq, prev, entry_hash, binding_hash, record, sig) values ($1, $2, $3, $4, $5, $6, $7)",
            [e.log, e.seq, e.prev, e.entry_hash, e.binding_hash, JSON.stringify(e.record), e.sig ? JSON.stringify(e.sig) : null],
          );
          await c.query("commit");
          return e;
        } catch (err) {
          await c.query("rollback").catch(() => undefined);
          throw err;
        } finally {
          c.release();
        }
      }
      let out: LogEntry | undefined;
      b.mutate((d) => {
        const list = (d.receiptLog ??= []);
        const mine = list.filter((x) => x.log === log);
        out = chainEntry(log, mine.at(-1) ?? null, sealed);
        list.push(out);
      });
      return out!;
    },

    /**
     * Appends like `append` for a record of something already done: a failure is logged and gives null, so sealing
     * never fails or undoes the action it records.
     */
    async seal(record: LogRecord, o: { log?: string; key?: ReceiptKey | null } = {}): Promise<LogEntry | null> {
      try {
        return await store.append(record, o);
      } catch (e) {
        console.error(`receipts: ${record.ref} not sealed: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    },

    /** Entries of `log` in order, from `from`, at most `limit`. */
    async list(log = OPS_LOG, o: { from?: number; limit?: number } = {}): Promise<LogEntry[]> {
      const from = o.from ?? 0, limit = o.limit ?? 10_000;
      const p = await b.db();
      if (p) {
        const r = await p.query("select * from receipt_log where log = $1 and seq >= $2 order by seq asc limit $3", [log, from, limit]);
        return r.rows.map(entryRow);
      }
      return (b.read().receiptLog ?? []).filter((x) => x.log === log && x.seq >= from).slice(0, limit);
    },

    async head(log = OPS_LOG): Promise<Pick<LogEntry, "log" | "seq" | "entry_hash"> | null> {
      const p = await b.db();
      if (p) {
        const r = await p.query("select log, seq, entry_hash from receipt_log where log = $1 order by seq desc limit 1", [log]);
        const row = r.rows[0] as Record<string, unknown> | undefined;
        return row ? { log, seq: Number(row.seq), entry_hash: String(row.entry_hash) } : null;
      }
      const e = (b.read().receiptLog ?? []).filter((x) => x.log === log).at(-1);
      return e ? { log, seq: e.seq, entry_hash: e.entry_hash } : null;
    },

    /** The newest configuration change sealed for `ref`. */
    async lastChange(ref: string, log = OPS_LOG): Promise<ChangeRecord | null> {
      const p = await b.db();
      if (p) {
        const r = await p.query(
          "select record from receipt_log where log = $1 and record->>'schema' = 'accord.change.v1' and record->>'ref' = $2 order by seq desc limit 1",
          [log, ref],
        );
        return r.rows[0] ? json<ChangeRecord>(r.rows[0].record) : null;
      }
      const e = (b.read().receiptLog ?? []).filter((x) => x.log === log && x.record.schema === "accord.change.v1" && x.record.ref === ref).at(-1);
      return (e?.record as ChangeRecord | undefined) ?? null;
    },

    /** Seals `config` for `ref` when it differs from the last one sealed (a service calls this at boot). */
    async sealConfig(ref: string, kind: ChangeKind, config: unknown, actor: Actor, log = OPS_LOG): Promise<LogEntry | null> {
      const rec = configChange(ref, kind, config, await store.lastChange(ref, log), actor);
      return rec ? store.append(rec, { log }) : null;
    },

    /** Records a checkpoint transaction the notary contract accepted. */
    async recordCheckpoint(c: LogCheckpoint & { contract: string; tx: string }): Promise<void> {
      const p = await b.db();
      if (p) {
        await p.query(
          "insert into receipt_checkpoints (log, seq, head, contract, tx, block) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
          [c.log, c.seq, c.head, c.contract, c.tx, c.block ?? null],
        );
        return;
      }
      b.mutate((d) => { (d.receiptCheckpoints ??= []).push({ ...c, at: new Date().toISOString() }); });
    },

    async checkpoints(log = OPS_LOG): Promise<LogCheckpoint[]> {
      const p = await b.db();
      if (p) return (await p.query("select * from receipt_checkpoints where log = $1 order by seq asc", [log])).rows.map(checkpointRow);
      return (b.read().receiptCheckpoints ?? []).filter((c) => c.log === log).map(({ at: _at, ...c }) => c);
    },

    /**
     * The slice of `log` a Black Box recording of `agreement` carries (`accord.blackbox.v1`, sdk blackbox.ts): every
     * record about the agreement (`data.agreement` or the actor's account), each service's configuration in force when
     * the first of them was sealed and every change after it, the links of every entry from the first included one to
     * the first checkpoint at or after the agreement's last record (the log's head when no checkpoint reaches that
     * far yet), and the checkpoints. Every other entry in that range is carried in full as `rest` (records hold
     * hashes, account ids and outcomes, never a secret: INTERFACES.md 15a), so a checker sees that no record about the
     * agreement was left out of the range; past `MAX_BLACKBOX_LOG_ENTRIES` entries they are carried as links only and
     * `gap` says log completeness cannot be checked. Null when the log holds nothing about the agreement. When the
     * configuration in force reaches further back than `maxLinks` entries, the slice starts at the agreement's first
     * record instead and `gap` says so.
     */
    async segmentFor(agreement: string, o: { log?: string; maxLinks?: number } = {}): Promise<{ segment: LogSegment | null; gap: string | null }> {
      const log = o.log ?? OPS_LOG, maxLinks = o.maxLinks ?? 50_000;
      const p = await b.db();
      let first: number, last: number, contextFrom: number | null, head: number;
      if (p) {
        const r = await p.query(
          `select
             (select min(seq) from receipt_log where log = $1 and (record->'data'->>'agreement' = $2 or record->'actor'->>'account' = $2)) as first,
             (select max(seq) from receipt_log where log = $1 and (record->'data'->>'agreement' = $2 or record->'actor'->>'account' = $2)) as last,
             (select max(seq) from receipt_log where log = $1) as head`,
          [log, agreement],
        );
        if (r.rows[0]?.first == null || r.rows[0]?.head == null) return { segment: null, gap: null };
        first = Number(r.rows[0].first);
        last = Number(r.rows[0].last);
        head = Number(r.rows[0].head);
        const c = await p.query(
          `select min(seq) as seq from (select distinct on (record->>'ref') seq from receipt_log where log = $1 and seq <= $2
             and record->>'schema' = 'accord.change.v1' and record->>'ref' like 'service:%' order by record->>'ref', seq desc) s`,
          [log, first],
        );
        contextFrom = c.rows[0]?.seq == null ? null : Number(c.rows[0].seq);
      } else {
        const all = (b.read().receiptLog ?? []).filter((x) => x.log === log);
        const mine = all.filter((e) => recordingRole(e, agreement) === "agreement");
        if (!mine.length) return { segment: null, gap: null };
        first = mine[0]!.seq;
        last = mine.at(-1)!.seq;
        head = all.at(-1)!.seq;
        const latest = new Map<string, number>();
        for (const e of all) if (e.seq <= first && recordingRole(e, agreement) === "context") latest.set(e.record.ref, e.seq);
        contextFrom = latest.size ? Math.min(...latest.values()) : null;
      }
      const cps = await store.checkpoints(log);
      const end = Math.min(head, ...cps.filter((c) => c.seq >= last).map((c) => c.seq));
      let from = Math.min(first, contextFrom ?? first);
      let gap: string | null = null;
      if (end - from + 1 > maxLinks) {
        if (from < first) gap = `the services' configuration in force at entry ${first} was sealed more than ${maxLinks} entries before the slice's end at ${end}; the recording starts at entry ${first}`;
        from = first;
      }
      if (end - from + 1 > maxLinks) return { segment: null, gap: `the agreement's records span more than ${maxLinks} entries` };
      const [entries, before] = await Promise.all([
        store.list(log, { from, limit: end - from + 1 }),
        from === 0 ? Promise.resolve([] as LogEntry[]) : store.list(log, { from: from - 1, limit: 1 }),
      ]);
      // the newest configuration per service at the start, and every configuration change after it
      const keep = new Set<number>();
      const atStart = new Map<string, number>();
      for (const e of entries) {
        const role = recordingRole(e, agreement);
        if (role === "agreement") keep.add(e.seq);
        else if (role === "context") {
          if (e.seq <= first) atStart.set(e.record.ref, e.seq);
          else keep.add(e.seq);
        }
      }
      for (const s of atStart.values()) keep.add(s);
      const prev = from === 0 ? LOG_GENESIS : before[0]?.entry_hash;
      const whole = entries.length <= MAX_BLACKBOX_LOG_ENTRIES;
      if (!whole) {
        const why = `the slice spans ${entries.length} entries, more than the ${MAX_BLACKBOX_LOG_ENTRIES} a recording carries in full: those about neither the agreement nor the configuration in force are carried as links only, so log completeness cannot be checked`;
        gap = gap ? `${gap}; ${why}` : why;
      }
      return { segment: logSegment(entries, (e) => keep.has(e.seq), cps, prev, { rest: whole }), gap };
    },

    /** The whole log checked against its checkpoints (and any heads the caller read from chain). */
    async verify(log = OPS_LOG, o: VerifyChainOptions = {}): Promise<ChainReport> {
      const [entries, cps] = await Promise.all([store.list(log, { limit: 1_000_000 }), store.checkpoints(log)]);
      return verifyChain(entries, { ...o, checkpoints: [...cps, ...(o.checkpoints ?? [])] });
    },
  };
  return store;
}

export type ReceiptLog = ReturnType<typeof receiptLogStore>;
