import { HOLDS } from "../content/blackbox"
import tl from "../styles/Timeline.module.css"
import styles from "../pages/Blackbox.module.css"

/* The technical facts about a recording, shared by /blackbox/app and the landing page's "Technical details": what a
   recording holds (with how far each part is checked) and a numbered prose list (what a pass proves, what it does
   not). The prose rows are two columns at every width (number, text), never the four-column row, so the text always
   takes the column's full width. */

export function HoldsGroup() {
  return (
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
  )
}

export function ProseGroup({ label, items, children }: { label: string; items: readonly string[]; children?: React.ReactNode }) {
  return (
    <div className={tl.group}>
      <p className={tl.groupLabel}><span>{label}</span></p>
      <ol className={tl.rows}>
        {items.map((p, i) => (
          <li key={p} className={`${tl.rowText} ${styles.proseRow}`}>
            <span className={`mono ${tl.num}`}>{String(i + 1).padStart(2, "0")}</span>
            <span className={`${tl.value} ${tl.prose}`}>{p}</span>
          </li>
        ))}
      </ol>
      {children}
    </div>
  )
}
