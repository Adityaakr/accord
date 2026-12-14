import { useEffect, useRef, useState, type DragEvent } from "react"
import { Link, useParams } from "react-router-dom"
import type { BlackboxReport, BlackboxStatus } from "@accord/sdk/blackbox"
import { PageHero } from "../components/PageHero"
import { Arrow } from "../components/Arrow"
import { QuietLink } from "../components/QuietLink"
import { CopyButton } from "../components/CopyButton"
import { LINKS } from "../content/links"
import { BLACKBOX_DOC, BLACKBOX_EXAMPLE } from "../content/blackbox"
import { usePageMeta } from "../lib/meta"
import { accountUrl, blockUrl, clock, countsLine, day, entryDetail, entryLabel, isAccountId, isRed, PLAIN_STATUS, plainCompleteness, plainVerdict, recordingPath, txUrl, verdictTone } from "../lib/blackboxView"
import type { FileResult, LiveProgress, Recording } from "../lib/blackboxCheck"
import { BadgeBlock } from "../components/BlackboxBadge"
import tl from "../styles/Timeline.module.css"
import vs from "./Verify.module.css"
import styles from "./Blackbox.module.css"

/* The recorder and its verifiers (the SDK and its curves) load with the first recording, not with the page */
const checker = () => import("../lib/blackboxCheck")

/* /blackbox/<agreement>: one agreement's recording, replayed in order and checked in this browser. Three sources,
   always named on the page: this site's recording file (the example), a live recording assembled now from the app's
   public routes (any agreement of this app's factories), or a file the visitor drops. Every entry reads pass, fail or
   not checked with its reason, from @accord/sdk's verifiers; "export" downloads exactly the file that was checked. */

type Source = "file" | "live" | "dropped"
type State =
  | { phase: "loading"; note: string }
  | { phase: "error"; error: string; agreement?: string }
  | { phase: "ready" | "recording"; source: Source; recording: Recording; report: BlackboxReport; progress?: { done: number; total: number }; name?: string }

const STATUS_CLASS: Record<BlackboxStatus, string> = { pass: tl.ok, fail: tl.bad, "not checked": tl.weak }

export function BlackboxRecording() {
  const params = useParams()
  const agreement = (params.agreement ?? "").trim().toLowerCase()
  const valid = isAccountId(agreement)
  usePageMeta(`Accord Black Box: ${agreement}`, `The records Accord holds about ${agreement}, replayed in order and checked in this browser: each on-chain event as a receipt, each agent record from the sealed log, pass, fail or not checked, and the on-chain events compared with the file so a left-out receipt is caught.`)
  const [state, setState] = useState<State>({ phase: "loading", note: "reading" })
  const abort = useRef<AbortController | null>(null)
  const latest = useRef(0)

  function loadFile() {
    const n = ++latest.current
    abort.current?.abort()
    setState({ phase: "loading", note: "checking the recording this site serves" })
    void Promise.all([fetch(BLACKBOX_EXAMPLE.file), checker()]).then(async ([r, c]) => {
      if (n !== latest.current) return
      if (!r.ok) { setState({ phase: "error", error: "The recording could not be loaded from this site." }); return }
      const res = await c.checkRecordingText(await r.text())
      if (n !== latest.current) return
      setState(res.ok ? { phase: "ready", source: "file", recording: res.recording, report: res.report } : { phase: "error", error: res.error })
    }).catch(() => { if (n === latest.current) setState({ phase: "error", error: "The recording could not be loaded from this site." }) })
  }

  function recordNow() {
    const n = ++latest.current
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setState({ phase: "loading", note: `listing ${agreement}'s transactions` })
    void checker().then((c) => c.recordLive(agreement, LINKS.app, (p: LiveProgress) => {
      if (n !== latest.current) return
      setState({ phase: p.finished ? "ready" : "recording", source: "live", recording: p.recording, report: p.report, progress: { done: p.done, total: p.total } })
    }, ctl.signal)).catch((e: Error) => {
      if (n !== latest.current || e.name === "AbortError") return
      setState({ phase: "error", error: e.message || "The app could not be reached." })
    })
  }

  function dropped(file: File) {
    const n = ++latest.current
    abort.current?.abort()
    setState({ phase: "loading", note: `checking ${file.name}` })
    void checker().then((c) => c.checkRecordingFile(file, agreement)).then((res: FileResult) => {
      if (n !== latest.current) return
      setState(res.ok ? { phase: "ready", source: "dropped", recording: res.recording, report: res.report, name: file.name } : { phase: "error", error: `${file.name}: ${res.error}`, agreement: res.agreement })
    }).catch(() => { if (n === latest.current) setState({ phase: "error", error: `${file.name} could not be checked: the checker did not load.` }) })
  }

  useEffect(() => {
    if (!valid) { setState({ phase: "error", error: "This is not a NEAR account id, so there is nothing to replay." }); return }
    if (agreement === BLACKBOX_EXAMPLE.agreement) loadFile()
    else recordNow()
    return () => abort.current?.abort()
  }, [agreement]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={vs.page}>
      <PageHero centered pill="Black Box" title="Replay the recording." lead="Every step in this deal, in order, each checked in this browser. Green is checked, red failed, grey could not be checked here, and a result is never upgraded. An edited or reordered step fails; a step left out of the file is caught if it happened on chain, by comparing the file with the deal's on-chain steps, or if it is an agent record inside a log slice whose every entry has its record." />
      <section className={`section ${vs.main}`}>
        <div className={tl.column}>
          <div className={tl.head}>
            <span className={tl.headLabel}>Agreement</span>
            <span className={vs.headValue}>
              {valid ? <QuietLink href={accountUrl("testnet", agreement)} className={vs.headLink}>{agreement}</QuietLink> : <span className="mono">{agreement || "none"}</span>}
              {valid ? <CopyButton text={agreement} /> : null}
            </span>
          </div>
          <Header state={state} agreement={agreement} onRecord={recordNow} onFile={loadFile} />
          {state.phase === "ready" || state.phase === "recording" ? <Timeline state={state} /> : null}
          {state.phase === "error" ? <p className={`${tl.note} ${vs.receiptNote} ${tl.bad}`} role="alert">{state.error}{state.agreement && isAccountId(state.agreement) ? <>{" "}<Link to={recordingPath(state.agreement)} className={tl.noteLink}>Open {state.agreement}&apos;s page<Arrow /></Link></> : null}</p> : null}
          {state.phase === "loading" ? <p className={`${tl.note} ${vs.receiptNote}`} aria-live="polite"><span className={tl.shimmer}>{state.note}</span></p> : null}
          <Drop onFile={dropped} />
          {valid ? <BadgeBlock agreement={agreement} /> : null}
          <p className={`${tl.note} ${vs.receiptNote}`}>
            A pass means the entry is consistent with itself and with the chain or log it names. Trust in an on-chain entry starts at its head block: compare the head&apos;s hash with any NEAR node or explorer. Trust in an agent record starts at the notary checkpoint it reaches, read by this browser from <span className="mono">notary.accord-v2.testnet</span> on NEAR when it checks the recording, never taken from the file; when NEAR cannot be read, or a record was sealed after the newest checkpoint, its anchor reads not checked. A signed record passes only from a key Accord publishes, and the hosted services publish none yet.{" "}
            <a href={BLACKBOX_DOC} target="_blank" rel="noreferrer" className={tl.noteLink}>What each check proves</a>
            <Link to="/blackbox/app" className={tl.noteLink}>Open another recording<Arrow /></Link>
            <Link to="/blackbox" className={tl.noteLink}>About Black Box<Arrow /></Link>
          </p>
        </div>
      </section>
    </div>
  )
}

function Header({ state, agreement, onRecord, onFile }: { state: State; agreement: string; onRecord: () => void; onFile: () => void }) {
  if (state.phase !== "ready" && state.phase !== "recording") return null
  const { report, recording, source } = state
  const sourceText = source === "file"
    ? `the recording this site serves, built from testnet on ${day(recording.recorded_at)}`
    : source === "dropped" ? `your file ${state.name ?? ""}, checked here, not uploaded` : state.phase === "recording" ? `recording live from testnet · ${state.progress?.done ?? 0} of ${state.progress?.total ?? "?"} transactions` : `recorded live from testnet just now · ${state.progress?.total ?? 0} transactions`
  const download = () => {
    void checker().then((c) => {
      const url = URL.createObjectURL(new Blob([c.recordingJson(recording)], { type: "application/json" }))
      const a = document.createElement("a")
      a.href = url
      a.download = `${recording.subject.agreement}.recording.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    })
  }
  const verdictClass = tl[verdictTone(report)]
  return (
    <>
      <div className={tl.head}>
        <span className={tl.headLabel}>Source</span>
        <span className={`${tl.headMeta} ${styles.sourceText}`} aria-live="polite">{sourceText}</span>
      </div>
      <div className={tl.head}>
        <span className={tl.headLabel} title="The tamper check">Edited or reordered?</span>
        <span className={styles.plainVerdict} aria-live="polite">
          <span className={`${styles.plainLine} ${verdictClass}`}>{plainVerdict(report, state.phase === "recording")}</span>
          <span className={`mono ${styles.techLine}`} title="The tamper check, as the CLI prints it">{report.entries.length} entries · {countsLine(report.counts)}{report.unsigned ? ` · ${report.unsigned} unsigned, so partly checked` : ""}{state.phase === "recording" ? " · so far" : ""}</span>
        </span>
      </div>
      <div className={tl.head} data-seo-skip>
        <span className={tl.headLabel} title="The completeness check">Missing steps?</span>
        <span className={styles.plainVerdict} aria-live="polite">
          <span className={`${styles.plainLine} ${report.completeness.status === "pass" ? tl.ok : report.completeness.status === "fail" ? tl.bad : tl.weak}`}>{plainCompleteness(report.completeness.status)}</span>
          <span className={`mono ${styles.techLine}`} title="The completeness check, as the CLI prints it">completeness: {report.completeness.status} · {report.completeness.detail}</span>
        </span>
      </div>
      <div className={styles.actions}>
        <button type="button" className={vs.submit} onClick={download} disabled={state.phase === "recording"}>Export the recording</button>
        <span className={styles.actionLinks}>
          {source !== "live" && agreement !== "" ? <button type="button" className={vs.pick} onClick={onRecord}><span className="mono">Record again from testnet</span></button> : null}
          {source !== "file" && agreement === BLACKBOX_EXAMPLE.agreement ? <button type="button" className={vs.pick} onClick={onFile}><span className="mono">Load the site&apos;s recording</span></button> : null}
          <CopyLink />
          <Link to="/verify#receipt" className={tl.noteLink}>Check the file on /verify<Arrow /></Link>
        </span>
      </div>
      {report.log ? (
        <p className={`${tl.note} ${vs.receiptNote}`}>
          Receipt log <span className="mono">{report.log.name}</span>: entries <span className="mono">{report.log.from}..{report.log.head_seq}</span>, head <span className="mono" title={report.log.head}>{report.log.head.slice(0, 12)}…</span>
          {report.log.anchored ? (
            <> · anchored at entry <span className="mono">{report.log.anchored.seq}</span>
              {report.log.anchored.contract ? <> on <a href={accountUrl(report.network, report.log.anchored.contract)} target="_blank" rel="noreferrer" className={`mono ${tl.noteLink}`}>{report.log.anchored.contract}<Arrow dir="up-right" /></a></> : null}
              {report.log.anchored.block !== undefined ? <> in block <span className="mono">{report.log.anchored.block}</span></> : null}
              {" "}(<span className="mono">{report.log.checkpoints}</span> {report.log.checkpoints === 1 ? "checkpoint" : "checkpoints"} read)</>
          ) : <> · no notary checkpoint reached yet</>}
        </p>
      ) : null}
      {report.problems.map((p) => <p key={p} className={`${tl.note} ${vs.receiptNote} ${tl.bad}`} role="alert">{p}</p>)}
    </>
  )
}

function CopyLink() {
  const [copied, setCopied] = useState(false)
  return (
    <button type="button" className={vs.pick} onClick={() => { void navigator.clipboard.writeText(window.location.href).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) }) }}>
      <span className="mono">{copied ? "Link copied" : "Copy the link"}</span>
    </button>
  )
}

function Timeline({ state }: { state: Extract<State, { phase: "ready" | "recording" }> }) {
  const { report } = state
  const network = report.network
  let lastDay = ""
  return (
    <div className={tl.group}>
      <p className={tl.groupLabel}>
        <span>Timeline · <span className={tl.lower}>every step, on chain and off chain, in order (UTC)</span></span>
        <span className={tl.groupMeta}>{report.counts.pass + report.counts.fail + report.counts.not_checked} steps</span>
      </p>
      <ol className={styles.entries} aria-busy={state.phase === "recording"}>
        {report.entries.map((e, i) => {
          const d = day(e.at)
          const showDay = d && d !== lastDay
          lastDay = d || lastDay
          const red = isRed(e)
          const detail = entryDetail(e)
          return (
            <li key={`${e.source}:${e.binding_hash}:${i}`} className={styles.entry}>
              {showDay ? <p className={styles.day}>{d}</p> : null}
              <details className={styles.fold}>
                <summary className={styles.entryRow}>
                  <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
                  <span className={styles.entryMain}>
                    <span className={`${styles.entryName} ${red ? styles.red : ""}`}>{entryLabel(e)}</span>
                    <span className={`mono ${styles.entryMeta}`}>
                      <span>{clock(e.at)}</span>
                      <span className={styles.source}>{e.source === "chain" ? `block ${e.position ?? "?"}` : `log ${e.position ?? "?"}`}</span>
                      {e.about === "context" ? <span className={styles.source}>context</span> : null}
                      {detail ? <span className={red ? tl.bad : ""}>{detail}</span> : null}
                    </span>
                  </span>
                  <span className={`mono ${tl.status} ${STATUS_CLASS[e.status]}`} title={PLAIN_STATUS[e.status].hint}>{PLAIN_STATUS[e.status].word}</span>
                </summary>
                <div className={styles.entryBody}>
                  {e.reason ? <p className={`${styles.reason} ${e.status === "fail" ? tl.bad : ""}`}>{e.reason}</p> : null}
                  <ol className={tl.rows}>
                    {e.checks.map((c) => (
                      <li key={c.name} className={`${tl.row} ${tl.rowText} ${styles.checkRow}`}>
                        <span />
                        <span className={`mono ${vs.domainName}`}>{c.name}</span>
                        <span className={`${tl.value} ${tl.prose}`}>{c.detail}</span>
                        <span className={`mono ${tl.status} ${STATUS_CLASS[c.status]}`}>{c.status}</span>
                      </li>
                    ))}
                  </ol>
                  <p className={`${tl.note} ${styles.bodyNote}`}>
                    <span className="mono">{e.ref}</span>
                    {e.tx ? <> · <QuietLink href={txUrl(network, e.tx)}>tx {e.tx.slice(0, 8)}…</QuietLink></> : null}
                    {e.head ? <> · head <QuietLink href={blockUrl(network, e.head.hash)}>{e.head.hash.slice(0, 10)}…</QuietLink> at <span className="mono">{e.head.height.toLocaleString("en-US")}</span></> : null}
                    {e.attestation ? <> · model <span className="mono">{e.attestation.model}</span>, attestation report: <span className="mono">{e.attestation.report === "carried" ? "carried and checked" : "sha256 only"}</span></> : null}
                    {e.attestation?.evidence_sha256 ? <> · run evidence file <QuietLink href={`${LINKS.app}/api/evidence/${e.attestation.evidence_sha256}`}>{e.attestation.evidence_sha256.slice(0, 12)}…</QuietLink> bound in the signed output (<span className="mono">make verify</span> re-runs its quote checks offline)</> : null}
                  </p>
                </div>
              </details>
            </li>
          )
        })}
        {report.gaps.map((g, i) => (
          <li key={`gap:${i}`} className={styles.entry}>
            <div className={`${styles.entryRow} ${styles.gapRow}`}>
              <span className={`mono ${tl.num}`}>··</span>
              <span className={styles.entryMain}>
                <span className={styles.entryName}>Not in this recording: {g.what}</span>
                <span className={`${styles.entryMeta} ${styles.gapReason}`}>{g.reason}</span>
              </span>
              <span className={`mono ${tl.status} ${tl.weak}`} title={PLAIN_STATUS["not checked"].hint}>{PLAIN_STATUS["not checked"].word}</span>
            </div>
          </li>
        ))}
      </ol>
      {state.phase === "recording" ? <p className={tl.note}><span className={tl.shimmer}>reading the next receipts from testnet</span></p> : null}
    </div>
  )
}

function Drop({ onFile }: { onFile: (f: File) => void }) {
  const [over, setOver] = useState(false)
  const onDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault()
    setOver(false)
    const f = e.dataTransfer.files[0]
    if (f) onFile(f)
  }
  return (
    <label className={`${vs.drop} ${over ? vs.dropOver : ""}`} onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      <input className={vs.srOnly} type="file" accept=".json,application/json" aria-label="Recording file" onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = "" }} />
      <span className={vs.dropTitle}>Check a recording file</span>
      <span className={vs.dropNote}>
        Drop an <span className="mono">accord.blackbox.v1</span> file, from this page&apos;s export or <span className="mono">accord blackbox build</span>. It is checked here and not sent anywhere. Change one byte and the matching entry fails.
      </span>
    </label>
  )
}
