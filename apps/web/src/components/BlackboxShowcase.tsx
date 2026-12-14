import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import type { BlackboxReport, BlackboxStatus } from "@accord/sdk/blackbox"
import { Arrow } from "./Arrow"
import { BLACKBOX_EXAMPLE, EXAMPLE_ROWS } from "../content/blackbox"
import { acct, tx } from "../content/testnet"
import { countsLine, PLAIN_STATUS, plainCompleteness, plainVerdict, recordingPath } from "../lib/blackboxView"
import styles from "./BlackboxShowcase.module.css"

/* The /blackbox landing page's product showcase: a live embed of a real recording, not a picture of one. When it
   scrolls into view it loads the recording this site serves (a153.accord-v2.testnet, 13 Dec 2026) and checks the whole
   file in this browser with @accord/sdk's verifier, as the replay page does. It then shows the verdict in plain words
   (with the technical counts under it), seven of the 33 steps with their own results, and the refused payment opened
   to its checks, down to the anchor: the NEAR block it is final in. Before the check, or without JavaScript, each row
   reads "not yet checked" and no result is shown that this browser has not produced. */

type Check =
  | { state: "idle" | "checking" }
  | { state: "done"; report: BlackboxReport }
  | { state: "failed" }

/* The checks shown under the refused payment, each with what it means in plain words */
const SHOWN_CHECKS: { name: string; plain: string }[] = [
  { name: "binding", plain: "The record matches its fingerprint" },
  { name: "inclusion", plain: "The transaction is in the block it names" },
  { name: "witnesses", plain: "NEAR's block producers approved that block" },
  { name: "anchor", plain: "The block is final on NEAR" },
]

const TONE: Record<BlackboxStatus, string> = { pass: styles.ok, fail: styles.bad, "not checked": styles.weak }

function Status({ s }: { s: BlackboxStatus | "pending" | "checking" }) {
  if (s === "pending" || s === "checking") return <span className={`mono ${styles.status} ${styles.weak}`}>{s === "checking" ? "checking" : "not yet checked"}</span>
  return (
    <span className={`mono ${styles.status} ${TONE[s]}`} title={PLAIN_STATUS[s].hint}>
      <span className={styles.dot} aria-hidden="true" />{PLAIN_STATUS[s].word}
    </span>
  )
}

export function BlackboxShowcase() {
  const [check, setCheck] = useState<Check>({ state: "idle" })
  const ref = useRef<HTMLDivElement>(null)
  const started = useRef(false)

  function run() {
    started.current = true
    setCheck({ state: "checking" })
    void Promise.all([fetch(BLACKBOX_EXAMPLE.file), import("../lib/blackboxCheck")])
      .then(async ([r, c]) => {
        if (!r.ok) throw new Error("not served")
        const res = await c.checkRecordingText(await r.text())
        if (!res.ok) throw new Error(res.error)
        setCheck({ state: "done", report: res.report })
      })
      .catch(() => setCheck({ state: "failed" }))
  }

  useEffect(() => {
    const el = ref.current
    if (!el || started.current) return
    if (typeof IntersectionObserver === "undefined") { run(); return }
    const io = new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting) && !started.current) { io.disconnect(); run() } }, { rootMargin: "200px" })
    io.observe(el)
    return () => io.disconnect()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const report = check.state === "done" ? check.report : null
  const entryFor = (event: string, t: string) => report?.entries.find((e) => e.what === event && e.tx === t) ?? null
  const refused = EXAMPLE_ROWS.find((r) => r.event === "act_refused")!
  const refusedEntry = entryFor(refused.event, refused.tx)

  return (
    <figure ref={ref} className={styles.frame} aria-label="A real recording, checked live in this browser">
      <div className={styles.bar}>
        <span className={styles.barDots} aria-hidden="true"><i /><i /><i /></span>
        <span className={`mono ${styles.barUrl}`}>/blackbox/{BLACKBOX_EXAMPLE.agreement}</span>
        <span className={`mono ${styles.barLive}`} aria-live="polite" data-seo-skip>{check.state === "done" ? "checked in this browser just now" : check.state === "checking" ? "checking in this browser" : check.state === "failed" ? "could not be checked here" : "checks when you scroll here"}</span>
      </div>

      <div className={styles.body}>
        <div className={styles.head}>
          <span className={styles.label}>Deal</span>
          <a href={acct(BLACKBOX_EXAMPLE.agreement)} target="_blank" rel="noreferrer" className={`mono ${styles.headLink}`}>{BLACKBOX_EXAMPLE.agreement}<Arrow dir="up-right" /></a>
          <span className={styles.headNote}>A real &quot;Try a deal&quot; room on NEAR testnet, {BLACKBOX_EXAMPLE.ran}: {BLACKBOX_EXAMPLE.events} steps from opening to settlement.</span>
        </div>

        <div className={styles.verdict}>
          <div className={styles.verdictRow}>
            <span className={styles.label}>Edited or reordered?</span>
            <span className={`${styles.verdictText} ${!report ? styles.weak : report.counts.fail ? styles.bad : report.counts.not_checked ? styles.weak : styles.ok}`} aria-live="polite">
              {report ? plainVerdict(report) : check.state === "failed" ? "The recording could not be checked here." : "Checking every step in this browser."}
            </span>
            {report ? <span className={`mono ${styles.tech}`} title="The technical result, as the CLI prints it">{report.entries.length} entries · {countsLine(report.counts)}</span> : null}
          </div>
          <div className={styles.verdictRow}>
            <span className={styles.label}>Missing steps?</span>
            <span className={`${styles.verdictText} ${report ? TONE[report.completeness.status] : styles.weak}`}>
              {report ? plainCompleteness(report.completeness.status) : "Compares the file with the deal's on-chain steps."}
            </span>
            {report ? <span className={`mono ${styles.tech}`} title={report.completeness.detail}>completeness: {report.completeness.status}</span> : null}
          </div>
        </div>

        <ol className={styles.rows}>
          {EXAMPLE_ROWS.map((s, i) => {
            const e = entryFor(s.event, s.tx)
            const st = e ? e.status : check.state === "checking" ? "checking" : report ? "not checked" : "pending"
            const red = "refused" in s && s.refused
            const open = s.event === refused.event
            return (
              <li key={s.event} className={`${styles.row} ${open ? styles.rowOpen : ""}`}>
                <span className={`mono ${styles.num}`}>{String(i + 1).padStart(2, "0")}</span>
                <span className={styles.main}>
                  <span className={`${styles.name} ${red ? styles.bad : ""}`}>{s.label}</span>
                  <span className={`mono ${styles.meta}`}>
                    <span>{s.at} UTC</span>
                    {"mono" in s && s.mono ? <span className={red ? styles.bad : ""}>{s.mono}</span> : null}
                    <a href={tx(s.tx)} target="_blank" rel="noreferrer" className={styles.tx} aria-label={`${s.label}: open the transaction`}>tx<Arrow dir="up-right" /></a>
                  </span>
                </span>
                <Status s={st} />
                {open ? (
                  <ul className={styles.checks} aria-label="The checks on this step">
                    {SHOWN_CHECKS.map((c) => {
                      const got = refusedEntry?.checks.find((x) => x.name === c.name)
                      return (
                        <li key={c.name} className={styles.check}>
                          <span className={styles.checkPlain}>{c.plain}</span>
                          <span className={`mono ${styles.checkTech}`} title={got?.detail}>{c.name}{c.name === "anchor" && refusedEntry?.position ? ` · block ${refusedEntry.position.toLocaleString("en-US")}` : ""}</span>
                          <Status s={got ? got.status : st === "checking" ? "checking" : "pending"} />
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
              </li>
            )
          })}
        </ol>

        <div className={styles.foot}>
          <span>7 of {BLACKBOX_EXAMPLE.events} steps shown. The contract refused the redirected payment, then the buyer revoked the agent&apos;s key.</span>
          <Link to={recordingPath(BLACKBOX_EXAMPLE.agreement)} className={styles.footLink}>Open the full replay<Arrow /></Link>
        </div>
      </div>
    </figure>
  )
}
