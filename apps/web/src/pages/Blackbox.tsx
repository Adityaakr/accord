import { Link } from "react-router-dom"
import { PageHero } from "../components/PageHero"
import { SectionHeading } from "../components/SectionHeading"
import { Button } from "../components/Button"
import { Arrow } from "../components/Arrow"
import { CopyButton } from "../components/CopyButton"
import { BlackboxShowcase } from "../components/BlackboxShowcase"
import { HoldsGroup, ProseGroup } from "../components/BlackboxFacts"
import { LINKS } from "../content/links"
import { AUDIENCE, BLACKBOX_DOC, BLACKBOX_EXAMPLE, DOES_NOT, LANDING, LEGEND, PLAIN_LIMITS, PLAIN_PROVES, PROVES, STEPS } from "../content/blackbox"
import { usePageMeta } from "../lib/meta"
import { recordingPath } from "../lib/blackboxView"
import tl from "../styles/Timeline.module.css"
import vs from "./Verify.module.css"
import styles from "./Blackbox.module.css"

/* /blackbox: the Black Box landing page, written for someone who is not a developer. A plain headline and the
   problem it answers, then a live showcase (a real recording, checked in this browser: components/BlackboxShowcase),
   how it works in three steps with the colour legend, who it is for, what a green check means and what it cannot tell
   you, how to check one yourself, and the technical lists (the same as /blackbox/app) folded under "Technical
   details". "Open app" goes to the recorder at /blackbox/app; every /blackbox/<agreement> recording URL is unchanged.
   Every plain sentence says no more than docs/blackbox.md and the technical lists in content/blackbox.ts. */

const TONE: Record<string, string> = { pass: tl.ok, fail: tl.bad, "not checked": tl.weak }
const COMMANDS = [`accord blackbox build --agreement ${BLACKBOX_EXAMPLE.agreement} --out a153.json`, "accord blackbox verify a153.json"]

export function Blackbox() {
  usePageMeta("Accord Black Box: know what your AI agent actually did", "Black Box is a flight recorder for AI agents. It replays every step an agent took in an Accord deal, in order, and checks each step in your browser against public records on the NEAR blockchain. An edited or reordered step shows up red.")

  return (
    <div className={vs.page}>
      <PageHero
        centered
        pill="Black Box · a flight recorder for AI agents"
        title={LANDING.title}
        lead={LANDING.lead}
        actions={[
          { label: "Open app", href: LINKS.blackboxApp },
          { label: "Watch a real replay", href: recordingPath(BLACKBOX_EXAMPLE.agreement), variant: "secondary" },
        ]}
      />

      <section id="showcase" className={`section ${styles.landing}`}>
        <p className={styles.problem}>{LANDING.problem}</p>
        <BlackboxShowcase />
      </section>

      <section id="how" className={`section ${styles.landing}`}>
        <SectionHeading eyebrow="How it works" accent="cyan" centered wide title="Three steps. No account." />
        <ol className={styles.steps}>
          {STEPS.map((s, i) => (
            <li key={s.title} className={styles.card}>
              <span className={`mono ${styles.cardNum}`}>{String(i + 1).padStart(2, "0")}</span>
              <h3 className={styles.cardTitle}>{s.title}</h3>
              <p className={styles.cardText}>{s.text}</p>
              {"legend" in s ? (
                <ul className={styles.legend}>
                  {LEGEND.map((l) => (
                    <li key={l.word} className={styles.legendRow}>
                      <span className={`mono ${styles.legendWord} ${TONE[l.status]}`} title={`${l.status}, as the CLI prints it`}><span className={styles.legendDot} aria-hidden="true" />{l.word}</span>
                      <span className={styles.legendText}>{l.text}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      <section id="who" className={`section ${styles.landing}`}>
        <SectionHeading eyebrow="Who it's for" accent="teal" centered wide title="For anyone who has to trust what an agent did." />
        <ul className={styles.cards}>
          {AUDIENCE.map((a) => (
            <li key={a.who} className={styles.card}>
              <h3 className={styles.cardTitle}>{a.who}</h3>
              <p className={styles.cardText}>{a.text}</p>
            </li>
          ))}
        </ul>
      </section>

      <section id="proves" className={`section ${styles.landing}`}>
        <SectionHeading eyebrow="What a pass proves" accent="green" centered wide title="What a green check means, and what it cannot tell you." />
        <div className={styles.split}>
          <div className={styles.half}>
            <h3 className={styles.halfTitle}><span className={`${styles.legendDot} ${tl.ok}`} aria-hidden="true" />A green check means</h3>
            <ol className={styles.plainList}>
              {PLAIN_PROVES.map((p) => <li key={p}>{p}</li>)}
            </ol>
          </div>
          <div className={styles.half}>
            <h3 className={styles.halfTitle}><span className={`${styles.legendDot} ${tl.weak}`} aria-hidden="true" />It cannot tell you</h3>
            <ol className={styles.plainList}>
              {PLAIN_LIMITS.map((p) => <li key={p}>{p}</li>)}
            </ol>
          </div>
        </div>
      </section>

      <section id="check" className={`section ${styles.landing}`}>
        <SectionHeading eyebrow="Check one yourself" accent="yellow" centered wide title="Don't take our word for it." />
        <div className={styles.ways}>
          <div className={styles.way}>
            <h3 className={styles.cardTitle}>In your browser</h3>
            <p className={styles.cardText}>Open any deal&apos;s recording. Every step is checked on your device as it loads.</p>
            <Button href={LINKS.blackboxApp}>Open app</Button>
          </div>
          <div className={styles.way}>
            <h3 className={styles.cardTitle}>With a file</h3>
            <p className={styles.cardText}>Export a recording from its page and send it to anyone. Dropped on a recording page or on <Link to="/verify#receipt" className={styles.inlineLink}>/verify</Link>, it is checked there and never uploaded. Change one byte and that step fails.</p>
          </div>
          <div className={`${styles.way} ${styles.wayWide}`}>
            <h3 className={styles.cardTitle}>From the command line</h3>
            <p className={styles.cardText}>From <span className="mono">platform/</span> in the repository, with no key:</p>
            <div className={styles.cmds}>
              {COMMANDS.map((c) => (
                <div key={c} className={styles.cmdRow}>
                  <span className={tl.cmd}><span className={tl.prompt} aria-hidden="true">$</span>{c}</span>
                  <CopyButton text={c} label="the command" />
                </div>
              ))}
            </div>
            <p className={styles.cardText}>On the example&apos;s file the last line reads <span className="mono">blackbox: ok · 33 entries · 33 pass · 0 fail · 0 not checked</span>. Edit one byte of a record and that entry fails and the command exits <span className="mono">1</span>.</p>
          </div>
        </div>
      </section>

      <section id="technical" className={`section ${styles.landing}`}>
        <details className={styles.tech}>
          <summary className={styles.techSummary}>
            <span>Technical details for developers</span>
            <span className={styles.techHint}>receipts, the receipt log, notary checkpoints, attestation</span>
          </summary>
          <div className={`${tl.column} ${styles.techBody}`}>
            <HoldsGroup />
            <ProseGroup label="What a pass proves" items={PROVES} />
            <ProseGroup label="What it does not prove" items={DOES_NOT}>
              <p className={tl.note}>
                The claims and their limits are the same as everywhere else on this site.
                <Link to="/security" className={tl.noteLink}>Security<Arrow /></Link>
                <a href={BLACKBOX_DOC} target="_blank" rel="noreferrer" className={tl.noteLink}>The format</a>
              </p>
            </ProseGroup>
          </div>
        </details>

        <div className={styles.cta}>
          <p className={styles.ctaText}>Replay a deal and check it yourself.</p>
          <Button href={LINKS.blackboxApp}>Open app</Button>
        </div>
      </section>
    </div>
  )
}
