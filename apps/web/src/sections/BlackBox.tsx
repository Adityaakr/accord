import { useState } from "react"
import { Link } from "react-router-dom"
import { Arrow } from "../components/Arrow"
import { Appear, EASE_APPEAR, type AppearEffect } from "../lib/motion"
import { SectionHeading } from "../components/SectionHeading"
import { BADGE_ALT, BADGE_PATH, BLACKBOX_EXAMPLE, EXAMPLE_ROWS } from "../content/blackbox"
import { acct, tx } from "../content/testnet"
import { countsLine, recordingPath } from "../lib/blackboxView"
import styles from "./BlackBox.module.css"

/* Home · Black Box (#blackbox), 14 Dec 2026: a flight recorder for AI agents, powered by Accord. A real recording
   (a153.accord-v2.testnet, 13 Dec 2026, served from public/blackbox/) in the "Live on NEAR testnet" timeline's
   language: seven of its events, each with its transaction. The status column reads "recorded" until the visitor runs
   the check, which loads the file and checks all of it in this browser with @accord/sdk's verifier; then each row
   shows its own result and the foot the whole count. Links to the replay, /blackbox and /verify. */

const rise = (delay: `${number}s`): AppearEffect => ({
  threshold: 0.15,
  replay: false,
  enter: { opacity: 0, x: 0, y: 16, scale: 1, rotate: 0, transition: { type: "tween", ease: EASE_APPEAR, duration: "0.8s", delay } },
})

type Check = { state: "idle" } | { state: "checking" } | { state: "done"; byKey: Record<string, string>; line: string; ok: boolean } | { state: "failed" }

export function BlackBox() {
  const [check, setCheck] = useState<Check>({ state: "idle" })

  async function run() {
    setCheck({ state: "checking" })
    try {
      const [r, c] = await Promise.all([fetch(BLACKBOX_EXAMPLE.file), import("../lib/blackboxCheck")])
      if (!r.ok) throw new Error("not served")
      const res = await c.checkRecordingText(await r.text())
      if (!res.ok) throw new Error(res.error)
      const byKey: Record<string, string> = {}
      for (const e of res.report.entries) if (e.tx) byKey[`${e.what}:${e.tx}`] ??= e.status
      setCheck({ state: "done", byKey, ok: res.report.ok, line: `${res.report.entries.length} entries · ${countsLine(res.report.counts)}` })
    } catch {
      setCheck({ state: "failed" })
    }
  }

  return (
    <section id="blackbox" className={`section ${styles.section}`}>
      <SectionHeading
        eyebrow="Black Box"
        accent="cyan"
        wide
        centered
        title="A flight recorder for AI agents."
        lead={<p>Black Box replays what an agent did in an Accord agreement, in order, from sealed records, and checks every entry in your browser. One file holds the recording, and anyone can check it offline.</p>}
      />

      <Appear as="div" className={styles.timeline} effect={rise("0s")}>
        <div className={styles.head}>
          <span className={styles.headLabel}>Recording</span>
          <a href={acct(BLACKBOX_EXAMPLE.agreement)} target="_blank" rel="noreferrer" className={`mono ${styles.headLink}`}>{BLACKBOX_EXAMPLE.agreement}<Arrow dir="up-right" /></a>
        </div>
        <ol className={styles.steps}>
          {EXAMPLE_ROWS.map((s, i) => {
            const status = check.state === "done" ? check.byKey[`${s.event}:${s.tx}`] ?? "not checked" : check.state === "checking" ? "checking" : "recorded"
            return (
              <li key={s.event} className={styles.row}>
                <span className={`mono ${styles.num}`}>{String(i + 1).padStart(2, "0")}</span>
                <span className={styles.main}>
                  <span className={`${styles.name} ${"refused" in s && s.refused ? styles.refused : ""}`}>{s.label}</span>
                  <span className={`mono ${styles.meta}`}>
                    <span>{s.at}</span>
                    {"mono" in s && s.mono ? <span className={"refused" in s && s.refused ? styles.refused : ""}>{s.mono}</span> : null}
                    <a href={tx(s.tx)} target="_blank" rel="noreferrer" className={styles.tx} aria-label={`${s.label}: open the transaction`}>tx<Arrow dir="up-right" /></a>
                  </span>
                </span>
                <span className={`mono ${styles.status} ${status === "pass" ? styles.ok : status === "fail" ? styles.refused : styles.weak}`} aria-live="polite">{status}</span>
              </li>
            )
          })}
        </ol>
        <p className={styles.more}>
          <span className="mono">7</span> of its <span className="mono">{BLACKBOX_EXAMPLE.events}</span> on-chain events, {BLACKBOX_EXAMPLE.ran} (UTC). The redirected payment was refused by the contract, then the buyer revoked the agent&apos;s key.
        </p>
      </Appear>

      <Appear as="div" className={styles.foot} effect={rise("0.05s")}>
        <p className={styles.verify}>
          <button type="button" className={styles.run} onClick={() => void run()} disabled={check.state === "checking"}>
            {check.state === "checking" ? "Checking" : check.state === "done" ? "Check again" : "Check the whole recording here"}
          </button>
          <span className={styles.sep} aria-hidden="true">·</span>
          <span className={`mono ${styles.result} ${check.state === "done" ? (check.ok ? styles.ok : styles.refused) : ""}`} aria-live="polite">
            {check.state === "done" ? check.line : check.state === "failed" ? "the recording could not be checked here" : check.state === "checking" ? "checking in this browser" : "runs in this browser, nothing is sent"}
          </span>
        </p>
        <p className={styles.verify}>
          <Link to={recordingPath(BLACKBOX_EXAMPLE.agreement)} className={styles.footLink}>Replay the recording<Arrow /></Link>
          <span className={styles.sep} aria-hidden="true">·</span>
          <Link to="/blackbox" className={styles.footLink}>Open Black Box<Arrow /></Link>
          <span className={styles.sep} aria-hidden="true">·</span>
          <Link to="/verify" className={styles.footLink}>Verify an agreement<Arrow /></Link>
        </p>
        <p className={styles.limits}>
          A pass proves each event is in a NEAR block approved by the producers its receipt names, and each agent record is unchanged since it was sealed. An edited or reordered record fails; a left-out on-chain receipt is caught only by comparing the file with the chain's events, and a left-out log record only inside a log slice whose every entry has its record. It does not prove a service sealed everything it did. Agent records are anchored by checkpoints on <span className="mono">notary.accord-v2.testnet</span>; one sealed after the newest checkpoint reads not checked until the next.
        </p>
        <Link to="/blackbox/app#badge" className={styles.badge} aria-label="Show the Black Box badge on your site">
          <img src={BADGE_PATH} alt={BADGE_ALT} width={214} height={28} loading="lazy" />
        </Link>
      </Appear>
    </section>
  )
}
