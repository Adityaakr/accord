"use client";

// The deal room's header (docs/build/PLATFORM.md §6): the seven-step pipeline from contract state, the agent's status, and a
// Revoke control that stays in view for the buyer. Revoke is hold-to-confirm; the key is read back from chain first,
// and the header then says what the network will do with the next call.

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRefreshSoon } from "@/components/refreshSoon";
import { useWallet } from "@/components/wallet/WalletProvider";
import { useOrg } from "@/components/org/OrgProvider";
import { HoldButton } from "@/components/me/Confirm";
import { useRevoke } from "./useRevoke";
import { STEPS, STEP_NOTE } from "./pipeline";
import { IconTile } from "@/components/IconTile";
import { AgentWork, WorkToggle, useTranscript } from "./AgentWork";
import { useRoomActivity } from "./useRoomActivity";
import styles from "./header.module.css";
import { TxLink } from "@/components/TxLink";
import { POLL_MS, isBusyStatus, nextPollDelay } from "@/components/pollbackoff";

export interface HeaderProps {
  room: string;
  buyer: string;
  step: number;
  terminal: string | null;
  agentKey: string | null;
  revokedKeys: number;
  canaryTripped: boolean;
  executing: boolean;
  /** the room's token symbol, tUSDC or USDC */
  symbol: string;
  explorer: string | null;
  /** changes with the chain state the page shows */
  version: string;
  /** an item is due now (the contract lists it in due_items) */
  dueNow: boolean;
  /** a test room against Accord's demo vendor, where Accord runs the demo agent */
  demoRoom: boolean;
}

export function RoomHeader({ room, buyer, step, terminal, agentKey, revokedKeys, canaryTripped, executing, symbol, explorer, version, dueNow, demoRoom }: HeaderProps) {
  const w = useWallet();
  const refreshSoon = useRefreshSoon();
  const { revoke, revoked, error } = useRevoke(room, agentKey);
  // The wallet is known only in the browser; render the signed-in parts after mount so server and client agree.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const isBuyer = mounted && !!w.accountId && w.accountId === buyer;

  const status = revoked || (!agentKey && revokedKeys > 0)
    ? "revoked"
    : agentKey ? "active" : "none";

  // the agent's work: read with the Activity tab's poll, opened from the bar
  const hasWork = executing || !!agentKey || revokedKeys > 0;
  const [open, setOpen] = useState(false);
  const workId = useId();
  const { data, error: workError } = useRoomActivity(room, version);
  const transcript = useTranscript(hasWork ? data : null);

  // In a demo room the agent pays a due item on its own. While the buyer has the room open, it is asked to look once
  // per change of chain state; the server reads the chain and the agent's record and pays at most once. It acts only
  // for the room's proven buyer (the session): a throwaway key confirms silently, a wallet asks once, on a click.
  const org = useOrg();
  const asked = useRef<string | null>(null);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  /** Asks the agent to look; returns how long to wait before asking again when the network was busy, else null. */
  const tickDelay = useRef(POLL_MS);
  const tick = useCallback(async (): Promise<number | null> => {
    const ask = () => fetch("/api/demo-agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agreement: room, action: "tick" }) });
    let r = await ask();
    if (r.status === 401) {
      if (w.method !== "throwaway") { setNeedsConfirm(true); return null; }
      if (!(await org.confirm())) return null;
      r = await ask();
    }
    setNeedsConfirm(false);
    if (isBusyStatus(r.status)) {
      const ra = r.headers.get("retry-after");
      tickDelay.current = nextPollDelay(tickDelay.current, true, ra ? Number(ra) : null);
      return tickDelay.current;
    }
    tickDelay.current = POLL_MS;
    const b = r.ok ? ((await r.json()) as { paid?: boolean }) : null;
    if (b?.paid) refreshSoon();
    return null;
  }, [room, w.method, org, refreshSoon]);
  // A busy answer is asked again after a back-off rather than at the next change of chain state, which may be minutes
  // away (1 Dec 2026: the due item went unpaid while the RPC was busy).
  const [tickRetry, setTickRetry] = useState(0);
  useEffect(() => {
    if (!demoRoom || !isBuyer || status !== "active" || !dueNow || asked.current === version) return;
    asked.current = version;
    let cancelled = false, answered = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const again = () => { asked.current = null; setTickRetry((n) => n + 1); };
    void tick()
      .then((wait) => {
        if (wait === null) answered = true;
        else if (!cancelled) t = setTimeout(again, wait);
      })
      .catch(() => { if (!cancelled) t = setTimeout(again, tickDelay.current); });
    return () => {
      cancelled = true;
      clearTimeout(t);
      // a look still in flight or waiting to be asked again is not lost when the effect runs again for another reason
      if (!answered) asked.current = null;
    };
  }, [demoRoom, isBuyer, status, dueNow, version, tick, tickRetry]);

  return (
    <div className={styles.header}>
      <ol className={styles.pipeline} aria-label="Where this deal room is">
        {STEPS.map((s, i) => {
          const done = step > i, on = step === i;
          return (
            <li key={s} className={`${styles.step} ${done ? styles.done : ""} ${on ? styles.on : ""}`} aria-current={on ? "step" : undefined} style={{ ["--i" as string]: i }}>
              <span className={styles.bar} aria-hidden="true" />
              <span className={styles.name}>{s}</span>
              <span className={styles.note}>{STEP_NOTE[s]}</span>
            </li>
          );
        })}
        {terminal ? (
          <li className={`${styles.step} ${styles.ended}`} aria-current="step">
            <span className={styles.bar} aria-hidden="true" />
            <span className={styles.name}>{terminal === "NoDeal" ? "No deal" : "Cancelled"}</span>
            <span className={styles.note}>{terminal === "NoDeal" ? "Nothing was funded" : "Before execution"}</span>
          </li>
        ) : null}
      </ol>

      <div className={styles.agent} aria-live="polite">
        <span className={styles.agentLabel}><IconTile name="key" size={28} tone={status === "active" ? "teal" : "metal"} />Agent</span>
        {status === "revoked" ? (
          <span className={styles.revokedLine}>
            Agent revoked · next call rejected by the network
            {revoked ? <span className={styles.tx}> · <TxLink hash={revoked} /></span> : null}
            {canaryTripped && !revoked ? <span className={styles.tx}> · a canary request revoked it</span> : null}
          </span>
        ) : status === "active" ? (
          <span className={styles.activeLine}>
            Active · can call <span className="mono">act()</span> on this agreement and nothing else
          </span>
        ) : (
          <span className={styles.noneLine}>
            {executing ? "No agent key yet. The buyer installs it from Actions." : "No agent until the agreement is executing."}
          </span>
        )}
        {needsConfirm && isBuyer && status === "active" ? (
          <button type="button" className={styles.confirm} onClick={() => void org.confirm().then((ok) => { if (ok) void tick(); })}>
            Confirm it&apos;s you so the agent pays the due item on its own
          </button>
        ) : null}
        {hasWork ? <span className={styles.work}><WorkToggle t={transcript} open={open} onToggle={() => setOpen((v) => !v)} controls={workId} /></span> : null}
        {isBuyer && status === "active" ? (
          <span id="revoke" className={styles.revoke}><HoldButton label="Hold to revoke" onConfirm={() => void revoke()} /></span>
        ) : null}
        {mounted && !w.accountId && status === "active" ? <Link className={styles.signin} href="/signin">Sign in as the buyer to revoke</Link> : null}
        {hasWork ? <AgentWork t={transcript} open={open} id={workId} onHide={() => setOpen(false)} symbol={symbol} explorer={explorer} loading={!data && !workError} /> : null}
      </div>
      {error ? <p className={styles.error} role="status">{error}</p> : null}
    </div>
  );
}
