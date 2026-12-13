"use client";

// Receipts tab: every Accord event of this room as an `accord.receipt.v1` file (one event, the transaction behind it
// and NEAR light-client proofs to a block approved by the block producers the file names), downloaded from
// /api/receipt/<agreement>/<tx>, and a check of any receipt file that runs in this browser with no network
// (`verifyReceipt`, lib/receipts.ts). The events come from the same timeline as the Activity tab.

import { useState } from "react";
import type { ReceiptStatus, ReceiptVerdict } from "@accord/sdk";
import { Empty, Panel, Pill, type Tone } from "@/components/ui";
import { TxLink } from "@/components/TxLink";
import { checkReceiptText, receiptHref, type FileCheck } from "@/lib/receipts";
import { ago, clock, useRoomActivity } from "./useRoomActivity";
import styles from "./receipts.module.css";

const TONE: Record<ReceiptStatus, Tone> = { pass: "teal", fail: "refusal", absent: "muted" };

export function ReceiptsPanel({ agreement, now, version }: { agreement: string; now: number; version?: string | number }) {
  const { data, error } = useRoomActivity(agreement, version);
  const entries = (data?.entries ?? []).flatMap((e) => {
    const href = receiptHref(agreement, e.key);
    return href ? [{ ...e, href }] : [];
  });
  const clockNow = data?.now ?? now;
  return (
    <>
      <Panel title="Event receipts" eyebrow="one file per event, checked anywhere with no network" flush>
        <p className={`small ${styles.intro}`}>
          A receipt is one event of this room with the transaction behind it and NEAR light-client proofs that put it in a
          block approved by the block producers the receipt names. Checking it needs no network; to trust it, compare its
          head block hash with any NEAR node or explorer.
        </p>
        {data === null ? (
          <div className={styles.pad}><Empty>{error ? "The room's transactions could not be read right now; this list fills in when they can." : "Reading the room's transactions…"}</Empty></div>
        ) : entries.length === 0 ? (
          <div className={styles.pad}><Empty>No events read yet.</Empty></div>
        ) : (
          <ul className={styles.list}>
            {entries.map((e) => (
              <li key={e.key} className={styles.row}>
                <div className={styles.main}>
                  <span className={styles.label}>{e.label}</span>
                  <span className={styles.meta}>
                    <span>{e.event}</span>
                    <span title={clock(e.at)}>{ago(e.at, clockNow)}</span>
                    <TxLink hash={e.tx} chars={8} />
                  </span>
                </div>
                <a className={styles.download} href={e.href} download>Download receipt</a>
              </li>
            ))}
          </ul>
        )}
        {data && !data.complete && entries.length > 0 && (
          <p className={`small faint ${styles.pad}`}>The transactions API has not returned this room&apos;s whole history yet; older events appear here once it does.</p>
        )}
      </Panel>
      <CheckReceipt />
    </>
  );
}

/** Reads a receipt file chosen here and checks each receipt in it in this browser. Nothing is uploaded. */
function CheckReceipt() {
  const [name, setName] = useState<string | null>(null);
  const [result, setResult] = useState<FileCheck | null>(null);
  async function choose(file: File | undefined) {
    setResult(null);
    setName(file?.name ?? null);
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { setResult({ ok: false, error: "The file is larger than 20 MB, which no receipt is." }); return; }
    setResult(checkReceiptText(await file.text()));
  }
  return (
    <Panel title="Check a receipt file" eyebrow="runs in this browser · the file is not uploaded">
      <p className="small">
        Choose a <span className="mono">.receipt.json</span> file from this room or any other. Each of the seven domains is
        checked from the file alone. Passing proves the event is in a NEAR block approved by the producers the receipt
        names; pin the head (its block hash) against a NEAR node you trust to trust the receipt.
      </p>
      <input className={styles.file} type="file" accept=".json,application/json" aria-label="Receipt file" onChange={(e) => void choose(e.target.files?.[0])} />
      {result && !result.ok && <p className={`small ${styles.error}`} role="alert">{name}: {result.error}</p>}
      {result?.ok && result.verdicts.map((v, i) => <Verdict key={`${v.binding_hash}:${i}`} v={v} />)}
    </Panel>
  );
}

function Verdict({ v }: { v: ReceiptVerdict }) {
  const count = (s: ReceiptStatus) => v.domains.filter((d) => d.status === s).length;
  return (
    <div className={styles.verdict} role="status">
      <div className={styles.verdictHead}>
        <Pill tone={v.ok ? "teal" : "refusal"}>{v.ok ? "receipt ok" : "receipt not ok"}</Pill>
        <span className="small mono">{v.record.event || "not a receipt"}</span>
        {v.record.ref && <span className="small mono faint">{v.record.ref}</span>}
        <span className="small mono faint">{count("pass")} pass · {count("fail")} fail · {count("absent")} absent</span>
      </div>
      {v.head && (
        <span className="small faint">
          head <span className="mono" title={v.head.hash}>{v.head.hash.slice(0, 12)}…</span> at block <span className="mono">{v.head.height.toLocaleString("en-US")}</span>
          {" · "}producers <span className="mono" title={v.head.producers_hash}>{v.head.producers_hash.slice(0, 12)}…</span>
        </span>
      )}
      <table className={styles.domains}>
        <tbody>
          {v.domains.map((d) => (
            <tr key={d.name}>
              <td className={styles.domainName}>{d.name}</td>
              <td><Pill tone={TONE[d.status]}>{d.status}</Pill></td>
              <td className={styles.domainDetail}>{d.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
