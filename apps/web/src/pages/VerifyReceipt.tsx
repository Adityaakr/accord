import { useRef, useState, type DragEvent } from "react"
import type { ReceiptStatus } from "@accord/sdk/receipt"
import { Link } from "react-router-dom"
import { Arrow } from "../components/Arrow"
import { QuietLink } from "../components/QuietLink"
import { CopyButton } from "../components/CopyButton"
import { LINKS } from "../content/links"
import { SAMPLE_RECEIPTS, blockUrl, verdictSummary, type CheckedReceipt, type FileCheck } from "../lib/receiptView"

/* The verifier (the SDK and its curves, about 35 KB gzipped) loads on the first check, not with the page */
const verifier = () => import("../lib/receiptCheck")
import tl from "../styles/Timeline.module.css"
import styles from "./Verify.module.css"

/* /verify#receipt: drop an `accord.receipt.v1` file (one event of an agreement, docs/receipts.md) and it is checked in
   this browser by @accord/sdk's verifier, the same code as `accord receipt verify`, in the seven domains. The file is
   never sent anywhere; a sample is the only thing this section loads, from this site. */

const STATUS_CLASS: Record<ReceiptStatus, string> = { pass: tl.ok, fail: tl.bad, absent: tl.weak }
const RECEIPTS_DOC = `${LINKS.repo}/blob/main/docs/receipts.md`

export function VerifyReceipt() {
  const [name, setName] = useState<string | null>(null)
  const [result, setResult] = useState<FileCheck | null>(null)
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  /* Only the latest file's answer is shown, even when an earlier one finishes later */
  const latest = useRef(0)

  async function check(label: string, read: () => Promise<FileCheck>, failed: string) {
    const n = ++latest.current
    setName(label)
    setResult(null)
    setBusy(true)
    let next: FileCheck
    try {
      next = await read()
    } catch {
      next = { ok: false, error: failed }
    }
    if (n !== latest.current) return
    setResult(next)
    setBusy(false)
  }

  function choose(file: File | undefined) {
    if (file) void check(file.name, async () => (await verifier()).checkReceiptFile(file), "The file could not be read.")
  }

  function sample(file: string) {
    const label = file.split("/").pop() ?? file
    void check(label, async () => {
      const [r, v] = await Promise.all([fetch(file), verifier()])
      if (!r.ok) return { ok: false, error: "The sample could not be loaded from this site." }
      return v.checkReceiptText(await r.text())
    }, "The sample could not be loaded from this site.")
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault()
    setOver(false)
    choose(e.dataTransfer.files[0])
  }

  return (
    <div id="receipt" className={tl.column}>
      <div className={tl.head}>
        <span className={tl.headLabel}>Receipt</span>
        <span className={tl.headMeta}>checked in this browser · the file is not sent</span>
      </div>

      <label
        className={`${styles.drop} ${over ? styles.dropOver : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true) }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <input
          className={styles.srOnly}
          type="file"
          accept=".json,application/json"
          aria-label="Receipt file"
          onChange={(e) => { choose(e.target.files?.[0]); e.target.value = "" }}
        />
        <span className={styles.dropTitle}>Drop a receipt file, or choose one</span>
        <span className={styles.dropNote}>
          One event of an agreement as an <span className="mono">accord.receipt.v1</span> file, from <span className="mono">accord receipt build</span> or a deal room&apos;s Receipts tab, or a whole Black Box recording.
        </span>
      </label>
      <p className={`${styles.picks} ${styles.receiptPicks}`}>
        <span>Samples</span>
        {SAMPLE_RECEIPTS.map((s) => (
          <button key={s.file} type="button" className={styles.pick} onClick={() => sample(s.file)}>
            <span className="mono">{s.label}</span> <span className={styles.pickNote}>{s.note}</span>
          </button>
        ))}
      </p>

      {busy ? <p className={`${tl.note} ${styles.receiptNote}`} aria-live="polite"><span className={tl.shimmer}>checking</span> <span className="mono">{name}</span></p> : null}
      {result && !result.ok ? (
        <p className={`${tl.note} ${styles.receiptNote} ${tl.bad}`} role="alert"><span className="mono">{name}</span>: {result.error}</p>
      ) : null}
      {result?.ok && result.recording ? (
        <p className={`${tl.note} ${styles.receiptNote}`} role="status">
          A Black Box recording of <span className="mono">{result.recording.agreement}</span>: its <span className="mono">{result.receipts.length}</span> on-chain receipts are checked below.
          {result.recording.logRecords ? <> Its <span className="mono">{result.recording.logRecords}</span> agent records are not checked here: drop this file on its replay page to check them.</> : null}{" "}
          <Link to={`/blackbox/${result.recording.agreement}`} className={tl.noteLink}>Open its replay page<Arrow /></Link>
        </p>
      ) : null}
      {result?.ok ? result.receipts.map((r, i) => <ReceiptVerdictRows key={`${r.verdict.binding_hash}:${i}`} r={r} />) : null}

      <p className={`${tl.note} ${styles.receiptNote}`}>
        A pass means the file is consistent with itself: the event, its transaction and the proofs up to a head block approved by the block producers the file names. Whether that head is NEAR&apos;s own is what you trust: compare its hash with any NEAR node or explorer.{" "}
        <a href={RECEIPTS_DOC} target="_blank" rel="noreferrer" className={tl.noteLink}>What each check proves</a>
      </p>
    </div>
  )
}

function ReceiptVerdictRows({ r }: { r: CheckedReceipt }) {
  const v = r.verdict
  return (
    <div className={tl.group} role="status">
      <p className={tl.groupLabel}>
        <span className={tl.lower}>{v.record.ref || "not a receipt"}{v.record.event ? ` · ${v.record.event}` : ""}</span>
        <span className={`${tl.groupMeta} ${v.ok ? tl.ok : tl.bad}`}>receipt: {verdictSummary(v)}</span>
      </p>
      <ol className={tl.rows}>
        {v.domains.map((d, i) => (
          <li key={d.name} className={`${tl.row} ${tl.rowText}`}>
            <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
            <span className={`mono ${tl.name} ${styles.domainName}`}>{d.name}</span>
            <span className={`${tl.value} ${tl.prose}`}>{d.detail}</span>
            <span className={`mono ${tl.status} ${STATUS_CLASS[d.status]}`}>{d.status}</span>
          </li>
        ))}
      </ol>
      {v.head ? (
        <p className={tl.note}>
          Head <QuietLink href={blockUrl(r.network, v.head.hash)}>{v.head.hash.slice(0, 12)}…</QuietLink>
          <CopyButton text={v.head.hash} label="the head block hash" /> at height <span className="mono">{v.head.height.toLocaleString("en-US")}</span>
          {" · "}producers <span className="mono" title={v.head.producers_hash}>{v.head.producers_hash.slice(0, 12)}…</span>
        </p>
      ) : null}
    </div>
  )
}
