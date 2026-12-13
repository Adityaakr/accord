import { useEffect, useState, type FormEvent } from "react"
import { Link, useNavigate } from "react-router-dom"
import { PageHero } from "../components/PageHero"
import { Arrow } from "../components/Arrow"
import { CopyButton } from "../components/CopyButton"
import { LINKS } from "../content/links"
import { BLACKBOX_DOC, BLACKBOX_EXAMPLE, DOES_NOT, HOLDS, PROVES } from "../content/blackbox"
import { BadgeBlock } from "../components/BlackboxBadge"
import { usePageMeta } from "../lib/meta"
import { isAccountId, recordingPath } from "../lib/blackboxView"
import tl from "../styles/Timeline.module.css"
import vs from "./Verify.module.css"
import styles from "./Blackbox.module.css"

/* /blackbox: what Black Box is (a flight recorder for AI agents, made of Accord's own sealed records), the recordings
   anyone can open now (the app's agreements, read live; the example this site serves), what a recording proves and
   what it does not, the two commands that build and check one, and the badge another site can show. Same column and
   rows as /verify (styles/Timeline.module.css). */

type Recent = { state: "loading" } | { state: "live"; rows: { account: string; title: string; state: string | null; release: number | null; refusals: number }[] } | { state: "off" }

export function Blackbox() {
  usePageMeta("Accord Black Box: a flight recorder for AI agents", "Replay what an AI agent did in an Accord agreement, in order, from sealed records: each on-chain event as a receipt and each agent record from a hash-chained log, checked in your browser, with the on-chain events compared with the file. Export the recording and check it offline.")
  const navigate = useNavigate()
  const [value, setValue] = useState("")
  const [recent, setRecent] = useState<Recent>({ state: "loading" })

  useEffect(() => {
    const ctl = new AbortController()
    void fetch(`${LINKS.app}/api/agreements`, { signal: ctl.signal, headers: { accept: "application/json" } })
      .then(async (r) => {
        const b = (await r.json().catch(() => null)) as { agreements?: { account?: string; title?: string; state?: string | null; release?: number | null; refusals?: number }[] } | null
        if (!r.ok || !Array.isArray(b?.agreements)) { setRecent({ state: "off" }); return }
        setRecent({ state: "live", rows: b.agreements.filter((a) => typeof a.account === "string").slice(0, 8).map((a) => ({ account: a.account!, title: a.title ?? "", state: a.state ?? null, release: a.release ?? null, refusals: a.refusals ?? 0 })) })
      })
      .catch(() => { if (!ctl.signal.aborted) setRecent({ state: "off" }) })
    return () => ctl.abort()
  }, [])

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const id = value.trim().toLowerCase()
    if (id) navigate(recordingPath(id))
  }

  return (
    <div className={vs.page}>
      <PageHero
        centered
        pill="Black Box"
        title="A flight recorder for AI agents."
        lead="Replay what an agent did in an Accord agreement, in order, from sealed records. Every entry is checked in your browser and an edited or reordered record fails; a left-out on-chain receipt is caught by comparing the file with the chain's events. The whole recording is one file anyone can check offline."
      />

      <section id="open" className={`section ${vs.main}`}>
        <form className={vs.form} onSubmit={onSubmit} role="search">
          <label htmlFor="blackbox-id" className={vs.srOnly}>Agreement id</label>
          <input id="blackbox-id" className={`mono ${vs.input}`} type="text" name="agreement" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} placeholder={BLACKBOX_EXAMPLE.agreement} />
          <button type="submit" className={vs.submit} disabled={!isAccountId(value.trim().toLowerCase())}>Replay</button>
        </form>
        <p className={vs.picks}>
          <span>Example</span>
          <Link to={recordingPath(BLACKBOX_EXAMPLE.agreement)} className={vs.pick}>
            <span className="mono">a153</span> <span className={vs.pickNote}>{BLACKBOX_EXAMPLE.events} events, one refused payment, {BLACKBOX_EXAMPLE.ran}</span>
          </Link>
        </p>

        <div className={tl.column}>
          <div className={tl.group}>
            <p className={tl.groupLabel}>
              <span>Recent agreements</span>
              <span className={tl.groupMeta} aria-live="polite">{recent.state === "loading" ? "reading" : recent.state === "live" ? "live from the app" : "the app did not answer"}</span>
            </p>
            {recent.state === "live" ? (
              <ol className={tl.rows}>
                {recent.rows.map((r, i) => (
                  <li key={r.account} className={tl.row}>
                    <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
                    <Link to={recordingPath(r.account)} className={`mono ${tl.link} ${styles.recentName}`}>{r.account.replace(/\.accord-[a-z0-9-]+\.testnet$/, "")}<Arrow /></Link>
                    <span className={tl.meaning}>{[r.title, r.release ? `release ${r.release}` : "", r.refusals ? `${r.refusals} refused` : ""].filter(Boolean).join(" · ")}</span>
                    <span className={`mono ${tl.status} ${r.state === "Settled" ? tl.ok : tl.weak}`}>{r.state ?? "unknown"}</span>
                  </li>
                ))}
              </ol>
            ) : recent.state === "off" ? (
              <p className={tl.note}>The app&apos;s list of agreements could not be read from this page right now. Type an agreement id above, or open the example.</p>
            ) : null}
            <p className={tl.note}>Opening one records it live: its transactions, one receipt each, and the receipt log&apos;s records about it, read from the app&apos;s public routes and checked here as they arrive.</p>
          </div>

          <div className={tl.group}>
            <p className={tl.groupLabel}><span>What a recording holds</span><span className={tl.groupMeta}>accord.blackbox.v1</span></p>
            <ol className={tl.rows}>
              {HOLDS.map((h, i) => (
                <li key={h.name} className={`${tl.row} ${tl.rowText}`}>
                  <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
                  <span className={tl.name}>{h.name}</span>
                  <span className={`${tl.value} ${tl.prose}`}>{h.detail}</span>
                  <span className={`mono ${tl.status} ${h.status === "checked" ? tl.ok : h.status === "partial" ? tl.partial : tl.weak}`}>{h.status}</span>
                </li>
              ))}
            </ol>
          </div>

          <div className={tl.group}>
            <p className={tl.groupLabel}><span>What a pass proves</span></p>
            <ol className={tl.rows}>
              {PROVES.map((p, i) => (
                <li key={p} className={`${tl.row} ${tl.rowWide} ${tl.rowText} ${styles.proseRow}`}>
                  <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
                  <span className={`${tl.value} ${tl.prose}`}>{p}</span>
                </li>
              ))}
            </ol>
          </div>

          <div className={tl.group}>
            <p className={tl.groupLabel}><span>What it does not prove</span></p>
            <ol className={tl.rows}>
              {DOES_NOT.map((p, i) => (
                <li key={p} className={`${tl.row} ${tl.rowWide} ${tl.rowText} ${styles.proseRow}`}>
                  <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
                  <span className={`${tl.value} ${tl.prose}`}>{p}</span>
                </li>
              ))}
            </ol>
            <p className={tl.note}>
              The claims and their limits are the same as everywhere else on this site.
              <Link to="/security" className={tl.noteLink}>Security<Arrow /></Link>
              <a href={BLACKBOX_DOC} target="_blank" rel="noreferrer" className={tl.noteLink}>The format</a>
            </p>
          </div>

          <div className={tl.group}>
            <p className={tl.groupLabel}><span>Check it yourself</span><span className={tl.groupMeta}>from platform/, no key</span></p>
            {[`accord blackbox build --agreement ${BLACKBOX_EXAMPLE.agreement} --out a153.json`, "accord blackbox verify a153.json"].map((c) => (
              <div key={c} className={tl.cmdRow}>
                <span className={tl.cmd}><span className={tl.prompt} aria-hidden="true">$</span>{c}</span>
                <CopyButton text={c} label="the command" />
              </div>
            ))}
            <p className={tl.note}>
              On the example&apos;s file (export it from its page) the last line reads <span className="mono">blackbox: ok · 33 entries · 33 pass · 0 fail · 0 not checked</span>. Edit one byte of a record and that entry fails and the command exits <span className="mono">1</span>. The same file opens on <Link to="/verify#receipt" className={tl.noteLink}>/verify<Arrow /></Link>
            </p>
          </div>

          <BadgeBlock agreement={BLACKBOX_EXAMPLE.agreement} />
        </div>
      </section>
    </div>
  )
}
