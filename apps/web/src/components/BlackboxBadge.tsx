import { CopyButton } from "./CopyButton"
import { BADGE_ALT, BADGE_PATH, badgeMarkdown, badgeSnippet } from "../content/blackbox"
import { recordingPath } from "../lib/blackboxView"
import tl from "../styles/Timeline.module.css"
import styles from "../pages/Blackbox.module.css"

/* The Black Box badge (public/blackbox/badge.svg) and the HTML and Markdown another site pastes to show it, linked to
   one agreement's public recording. On /blackbox and on each recording's page. */

const SITE = typeof window === "undefined" ? "" : window.location.origin

/** The badge another site shows, and the snippet that links it to one agreement's public recording. */
export function BadgeBlock({ agreement }: { agreement: string }) {
  const origin = SITE || "https://accordweb-production.up.railway.app"
  const html = badgeSnippet(origin, agreement)
  const md = badgeMarkdown(origin, agreement)
  return (
    <div id="badge" className={tl.group}>
      <p className={tl.groupLabel}><span>Show it on your site</span><span className={tl.groupMeta}>static, links to the recording</span></p>
      <div className={styles.badgeRow}>
        <a href={recordingPath(agreement)} className={styles.badgeLink}><img src={BADGE_PATH} alt={BADGE_ALT} width={214} height={28} /></a>
      </div>
      {[{ label: "HTML", text: html }, { label: "Markdown", text: md }].map((s) => (
        <div key={s.label} className={tl.cmdRow}>
          <span className={`${tl.cmd} ${styles.snippet}`}><span className={tl.prompt} aria-hidden="true">{s.label}</span>{s.text}</span>
          <CopyButton text={s.text} label={`the ${s.label} snippet`} />
        </div>
      ))}
      <p className={tl.note}>
        The badge is a fixed picture: it never shows a result. It links to <span className="mono">{recordingPath(agreement)}</span>, where the recording is checked in the visitor&apos;s own browser.
      </p>
    </div>
  )
}
