// Release 8's evidence files (`accord.evidence.v1`, jobs/sealed-table/src/evidence.rs): the raw attestation evidence
// of one Sealed Table run, kept by its sha256 so `model.evidence_sha256` in the run's signed output can be checked
// against the bytes later. Content-addressed and write-once: a second upload of the same bytes changes nothing, and
// a row is never overwritten. The app's route (app/src/server/evidence.ts) checks the job's signature and the file's
// shape before it calls `put`. Postgres keeps the bytes as bytea; the local JSON file keeps them as base64.

import type pg from "pg";

export interface EvidenceFileRow {
  sha256: string; bytes_base64: string; agreement: string; request_nonce: string; signer: string; size: number; created_at: string;
}
export interface EvidenceTables { evidenceFiles?: EvidenceFileRow[] }

export interface EvidenceFileIn {
  sha256: string; bytes: Uint8Array; agreement: string; request_nonce: string; signer: string;
}

export const EVIDENCE_SCHEMA = `
create table if not exists evidence_files (sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'), bytes bytea not null,
  agreement text not null check (length(agreement) <= 64), request_nonce text not null check (request_nonce ~ '^[0-9a-f]{64}$'),
  signer text not null check (length(signer) <= 80), size integer not null, created_at timestamptz not null default now());
create index if not exists evidence_files_agreement on evidence_files (agreement);
`;

interface Backend {
  db(): Promise<pg.Pool | null>;
  read(): EvidenceTables;
  mutate(f: (d: EvidenceTables) => void): void;
}

export function evidenceStore(b: Backend) {
  const rows = (d: EvidenceTables) => (d.evidenceFiles ??= []);
  return {
    /** Stores the file under its sha256 unless that sha256 is already there; never overwrites. */
    async put(f: EvidenceFileIn): Promise<"new" | "existing"> {
      const p = await b.db();
      if (p) {
        const r = await p.query(
          `insert into evidence_files (sha256, bytes, agreement, request_nonce, signer, size) values ($1, $2, $3, $4, $5, $6)
           on conflict (sha256) do nothing`,
          [f.sha256, Buffer.from(f.bytes), f.agreement, f.request_nonce, f.signer, f.bytes.byteLength],
        );
        return r.rowCount === 1 ? "new" : "existing";
      }
      let out: "new" | "existing" = "existing";
      b.mutate((d) => {
        const all = rows(d);
        if (all.some((x) => x.sha256 === f.sha256)) return;
        all.push({
          sha256: f.sha256, bytes_base64: Buffer.from(f.bytes).toString("base64"), agreement: f.agreement,
          request_nonce: f.request_nonce, signer: f.signer, size: f.bytes.byteLength, created_at: new Date().toISOString(),
        });
        out = "new";
      });
      return out;
    },
    /** The stored bytes for a sha256, or null. The caller checks the hash again before serving them. */
    async get(sha256: string): Promise<Uint8Array | null> {
      const p = await b.db();
      if (p) {
        const r = await p.query("select bytes from evidence_files where sha256 = $1", [sha256]);
        const row = r.rows[0] as { bytes: Buffer } | undefined;
        return row ? new Uint8Array(row.bytes) : null;
      }
      const row = rows(b.read()).find((x) => x.sha256 === sha256);
      return row ? new Uint8Array(Buffer.from(row.bytes_base64, "base64")) : null;
    },
  };
}

export type EvidenceStore = ReturnType<typeof evidenceStore>;
