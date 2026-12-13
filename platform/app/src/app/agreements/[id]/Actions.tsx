"use client";

// "Your actions": what the connected principal can do in this deal room right now, and nothing else. Every button
// is one of the principal's own transactions, signed by their own wallet; the contract checks the caller again.

import { useMemo, useState, type ReactNode } from "react";
import { AccountId, shortAccount } from "@/components/account/AccountId";
import { useRefreshSoon } from "@/components/refreshSoon";
import {
  parseUnits, formatUnits,
  type AgreementView, type ExceptionView, type ItemView, type PeriodView, type RecipientVersion,
} from "@accord/sdk";
import { useWallet } from "@/components/wallet/WalletProvider";
import { ThrowawayTag } from "@/components/wallet/ThrowawayTag";
import { tokenSymbol, useAppConfig } from "@/components/AppConfig";
import { Panel } from "@/components/ui";
import { agreementClient, errorText, txLine } from "@/components/me/client";
import { can, useOrg, type Capability } from "@/components/org/OrgProvider";
import styles from "./actions.module.css";
import { withBase } from "@/lib/basePath";
import { deliveryPageUrl, demoEvidence, fileEvidenceHash, uriProblem } from "@/lib/deliver";
import { TxLink } from "@/components/TxLink";
import Link from "next/link";

type Role = "buyer" | "vendor" | "authority" | "viewer";

export function Actions({
  agreement: a, items, exceptions, recipients, periods, demoRoom = false,
}: {
  agreement: AgreementView; items: ItemView[]; exceptions: ExceptionView[]; recipients: RecipientVersion[]; periods: PeriodView[];
  /** a test room run against Accord's demo vendor: the demo panel installs the demo agent's key, so no generic install here */
  demoRoom?: boolean;
}) {
  const w = useWallet();
  const cfg = useAppConfig();
  const org = useOrg();
  const refreshSoon = useRefreshSoon();
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string; txHash?: string } | null>(null);
  const [agentSecret, setAgentSecret] = useState<string | null>(null);

  const role: Role = !w.accountId ? "viewer"
    : w.accountId === a.buyer ? "buyer"
    : w.accountId === a.vendor ? "vendor"
    : w.accountId === a.vendor_authority ? "authority" : "viewer";

  const client = useMemo(() => (w.signer ? agreementClient(w.signer, cfg, a.account) : null), [w.signer, cfg, a.account]);

  async function run(label: string, fn: () => Promise<{ txHash?: string } | unknown>) {
    setBusy(label);
    setResult(null);
    try {
      setResult(txLine(label, await fn()));
      refreshSoon();
    } catch (e) {
      setResult({ ok: false, text: `${label}: ${errorText(e)}` });
    } finally {
      setBusy(null);
    }
  }

  const open = (label: string, fn: () => Promise<unknown>) => () => void run(label, fn);
  const now = a.now;
  const ended = a.state === "NoDeal" || a.state === "Cancelled" || a.state === "Settled";
  const entries: ReactNode[] = [];
  let hidden = 0;
  // The organisation role shapes what is shown (an operator sees no Fund or Approve); the contract still checks the signer.
  const capOf = (key: string): Capability =>
    key === "seal" || key === "negotiate" ? "seal"
    : key === "approve" || key === "cancel" || key.startsWith("ap-") ? "approve"
    : key.startsWith("d-") ? "operate"
    : key.startsWith("act-") || key.startsWith("cp-") || key === "close" ? "open"
    : "treasury";
  const add = (key: string, node: ReactNode) => {
    if (can(org.role, capOf(key))) entries.push(<li key={key}>{node}</li>);
    else hidden += 1;
  };

  if (client) {
    const party = role === "buyer" || role === "vendor";
    // Sealing and negotiation.
    // Once both sides have sealed (Ready, Requested or Done) there is nothing left to seal.
    if (party && a.state === "Sealed" && a.negotiation === "AwaitingMandates") {
      add("seal", <a className={styles.btn} href={withBase(`/agreements/${a.account}/seal`)}>Seal your mandate</a>);
    }
    if (a.state === "Sealed" && typeof a.negotiation === "object" && "Ready" in a.negotiation) {
      add("negotiate", <Btn busy={busy} label="Start the negotiation" onClick={open("Start the negotiation", () => client.startNegotiation())} />);
    }
    if (party && a.state === "Attested" && a.terms_hash && !(role === "buyer" ? a.approvals.buyer : a.approvals.vendor)) {
      add("approve", <Btn busy={busy} primary label="Approve these terms" onClick={open("Approve these terms", () => client.approveTerms(a.terms_hash!))} />);
    }
    if (party && (a.state === "Sealed" || a.state === "Attested")) {
      add("cancel", <Btn busy={busy} quiet label="Cancel the agreement" onClick={open("Cancel", () => client.cancel())} />);
    }

    // Buyer.
    if (role === "buyer" && a.state === "Executing") {
      const missing = BigInt(a.total) - BigInt(a.funded);
      if (missing > 0n) {
        add("fund", <Btn busy={busy} primary label={`Fund ${formatUnits(missing)} ${tokenSymbol(cfg, a.factory)}`} onClick={open("Fund the escrow", () => client.fund(missing.toString()))} />);
      }
      for (const v of recipients.filter((x) => x.status === "AuthorityApproved")) {
        add(`accept-${v.version}`, (
          <Btn busy={busy} primary label={`Accept recipient ${v.account}${v.rating === "warn" ? " (warnings)" : ""}`}
            disabled={v.rating === "block"}
            onClick={open("Accept the recipient", () => client.acceptRecipient(v.version, { acknowledgeWarnings: v.rating === "warn" }))} />
        ));
      }
      for (const it of items.filter((i) => i.status === "Delivered" && i.delivery && i.delivery.window_end > now)) {
        add(`acc-${it.id}`, (
          <div className={styles.pair}>
            <Btn busy={busy} label={`Accept delivery ${it.id}`} onClick={open(`Accept delivery ${it.id}`, () => client.acceptDelivery(it.id))} />
            <Btn busy={busy} quiet label="Dispute" onClick={open(`Dispute delivery ${it.id}`, () => client.disputeDelivery(it.id, "Does not meet the deliverable"))} />
          </div>
        ));
      }
      for (const e of exceptions.filter((x) => x.status === "pending")) {
        add(`ex-${e.id}`, (
          <div className={styles.pair}>
            <Btn busy={busy} label={`Approve exception ${e.id} · ${formatUnits(e.amount)} ${tokenSymbol(cfg, a.factory)}`} onClick={open("Approve the exception", () => client.approveException(e.id))} />
            <Btn busy={busy} quiet label="Reject" onClick={open("Reject the exception", () => client.rejectException(e.id))} />
          </div>
        ));
      }
      for (const p of periods.filter((x) => x.outcome === "Review" || x.outcome === "Withheld")) {
        add(`p-${p.period}`, (
          <div className={styles.pair}>
            <Btn busy={busy} label={`Pay period ${p.period + 1}`} onClick={open(`Resolve period ${p.period + 1}`, () => client.resolvePeriod(p.period, true))} />
            <Btn busy={busy} quiet label="Close unpaid" onClick={open(`Resolve period ${p.period + 1}`, () => client.resolvePeriod(p.period, false))} />
          </div>
        ));
      }
      // In a demo room a key installed here is one the demo agent cannot sign with, and the room stalls at "let the
      // agent pay it" (a39, 9 Nov 2026). The demo panel's Start the demo agent installs the right key instead.
      if (!a.agent_key && !demoRoom) {
        add("install", <Btn busy={busy} label="Install an agent key" onClick={open("Install an agent key", async () => {
          const { KeyPair } = await import("near-api-js");
          const kp = KeyPair.fromRandom("ed25519");
          const tx = await client.installAgentKey(kp.getPublicKey().toString(), a.params.agent_allowance);
          setAgentSecret(kp.toString());
          return tx;
        })} />);
      }
      // Revoke lives in the room header, always in view (RoomHeader: hold to confirm, key read back first).
    }
    if (role === "buyer" && a.state === "Settled") {
      add("withdraw", <Btn busy={busy} label="Withdraw spare NEAR" onClick={open("Withdraw NEAR", () => client.withdrawNear())} />);
    }

    // Vendor.
    if (role === "vendor" && a.state !== "NoDeal" && a.state !== "Cancelled" && !a.pending_recipient) {
      add("propose", <ProposeRecipient busy={busy} domain={a.domain} onSubmit={(acct, domain) => run("Propose the recipient", () => client.proposeRecipient(acct, domain))} />);
    }
    if (role === "vendor" && a.state === "Executing") {
      for (const it of items.filter((i) => a.kind === "procurement" && (i.status === "Open" || i.status === "Disputed"))) {
        // The evidence hash binds a document the buyer can fetch and hash again: in a demo room the demo vendor's
        // stand-in document this app serves; otherwise the vendor's own file, hashed here (it never leaves the browser).
        add(`d-${it.id}`, demoRoom
          ? <Btn busy={busy} label={`Deliver item ${it.id}`} onClick={open(`Deliver item ${it.id}`, async () => {
              const e = demoEvidence(a.account, it.id, location.origin);
              return client.submitDelivery(it.id, e.hash, e.uri);
            })} />
          : <DeliverItem busy={busy} agreement={a.account} item={it.id}
              onSubmit={(hash, uri) => run(`Deliver item ${it.id}`, () => client.submitDelivery(it.id, hash, uri))} />);
      }
      for (const it of items.filter((i) => (i.status === "Eligible" || i.status === "Reserved") && i.eligible_at && now >= i.eligible_at + a.params.claim_delay_secs)) {
        add(`c-${it.id}`, <Btn busy={busy} label={`Claim item ${it.id}`} onClick={open(`Claim item ${it.id}`, () => client.claim(it.id))} />);
      }
    }

    // Authority.
    if (role === "authority") {
      for (const v of recipients.filter((x) => x.status === "Proven")) {
        add(`ap-${v.version}`, <Btn busy={busy} primary label={`Approve recipient ${v.account}`} onClick={open("Approve the recipient", () => client.approveRecipient(v.version))} />);
      }
    }

    // Anyone.
    for (const v of recipients.filter((x) => x.status === "Accepted" && x.active_at !== null && x.active_at <= now)) {
      add(`act-${v.version}`, <Btn busy={busy} label={`Activate recipient ${v.version}`} onClick={open("Activate the recipient", () => client.activateRecipient(v.version))} />);
    }
    for (const p of periods.filter((x) => x.outcome === "Open" && x.closable_at !== undefined && x.closable_at <= now)) {
      add(`cp-${p.period}`, <Btn busy={busy} label={`Close period ${p.period + 1}`} onClick={open(`Close period ${p.period + 1}`, () => client.closePeriod(p.period))} />);
    }
    if (a.state === "Executing" && a.ends_at && now >= a.ends_at + a.params.grace_secs) {
      add("close", <Btn busy={busy} label="Close the agreement" onClick={open("Close", () => client.close())} />);
    }
  }

  return (
    <Panel
      title="Your actions"
      eyebrow={w.accountId ? <>Signed in as <AccountId id={w.accountId} /> <ThrowawayTag /></> : "Connect a wallet to act as a party"}
      aside={w.accountId ? <span className={`${styles.role} ${role === "viewer" ? styles.roleViewer : ""}`}>{role === "viewer" ? "Not a party" : role === "authority" ? "Authority" : role.charAt(0).toUpperCase() + role.slice(1)}</span> : undefined}
    >
      {!w.accountId && <p className="small">Anyone can read this room. Only its buyer, vendor and settlement authority can act, each with their own wallet.</p>}
      {w.accountId && entries.length === 0 && hidden === 0 && (ended
        ? <p className="small">{a.state === "NoDeal" ? "This room ended with no deal, so there is nothing left to sign." : `This room is ${a.state === "Cancelled" ? "cancelled" : "settled"}. Nothing left to sign.`} <Link className="link" href="/try-it">Open a new room</Link> or <Link className="link" href="/agreements/new">create an agreement</Link>.</p>
        : <p className="small">Nothing for you to do here right now.</p>)}
      {hidden > 0 && <p className="small">{hidden === 1 ? "One action here is" : `${hidden} actions here are`} for other roles in {org.data?.org?.name ?? "your organisation"}. Your role is <span className="mono">{org.role}</span>; an admin can change it in Settings.</p>}
      {org.data?.org && w.accountId && role === "viewer" && (
        <p className="small">Your wallet is not one of this room&apos;s parties. Only <span className="mono">{a.buyer}</span> can sign its buyer actions, whatever role {org.data.org.name} gives you.</p>
      )}
      {entries.length > 0 && <ul className={styles.list}>{entries}</ul>}
      {agentSecret && (
        <div className={styles.secret} role="alert">
          <p className="small strong">Give this key to the agent, then close this message. It is not stored anywhere.</p>
          <code className="mono">{agentSecret}</code>
          <button type="button" className={styles.link} onClick={() => setAgentSecret(null)}>I saved it</button>
        </div>
      )}
      {result && <p className={`small mono ${result.ok ? styles.ok : styles.bad}`} role="status">{result.text}{result.txHash ? <> · <TxLink hash={result.txHash} prefix="tx " /></> : null}</p>}
    </Panel>
  );
}

function Btn({ label, onClick, busy, primary, danger, quiet, disabled }: {
  label: string; onClick: () => void; busy: string | null; primary?: boolean; danger?: boolean; quiet?: boolean; disabled?: boolean;
}) {
  const cls = [styles.btn, primary && styles.primary, danger && styles.danger, quiet && styles.quiet].filter(Boolean).join(" ");
  return (
    <button type="button" className={cls} onClick={onClick} disabled={busy !== null || disabled}>
      {busy === label ? "Waiting for the network…" : label}
    </button>
  );
}

function ProposeRecipient({ busy, domain, onSubmit }: { busy: string | null; domain: string | null; onSubmit: (account: string, domain: string) => void }) {
  const [open, setOpen] = useState(false);
  const [acct, setAcct] = useState("");
  const [dom, setDom] = useState(domain ?? "");
  if (!open) return <button type="button" className={styles.btn} onClick={() => setOpen(true)}>Propose a recipient</button>;
  return (
    <form className={styles.form} onSubmit={(e) => { e.preventDefault(); onSubmit(acct.trim(), dom.trim()); }}>
      <label className={styles.field}><span className="small">Recipient account</span>
        <input className={styles.input} value={acct} onChange={(e) => setAcct(e.target.value)} placeholder="halcyon-mm.testnet" required />
      </label>
      <label className={styles.field}><span className="small">Domain with /.well-known/accord.json</span>
        <input className={styles.input} value={dom} onChange={(e) => setDom(e.target.value)} placeholder="halcyon.example" required readOnly={!!domain} />
      </label>
      <button type="submit" className={`${styles.btn} ${styles.primary}`} disabled={busy !== null}>Propose</button>
    </form>
  );
}

/** The vendor's deliverable: a file hashed in this browser (sha256 of its bytes) and the URI the buyer fetches it from. */
function DeliverItem({ busy, agreement, item, onSubmit }: { busy: string | null; agreement: string; item: number; onSubmit: (hash: string, uri: string) => void }) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<{ name: string; hash: string } | null>(null);
  const [reading, setReading] = useState(false);
  const [uri, setUri] = useState("");
  const label = `Deliver item ${item}`;
  if (!open) {
    return (
      <button type="button" className={styles.btn} disabled={busy !== null}
        onClick={() => { setUri(deliveryPageUrl(agreement, item, location.origin)); setOpen(true); }}>{label}</button>
    );
  }
  async function choose(f: File | undefined) {
    setFile(null);
    if (!f) return;
    setReading(true);
    try {
      setFile({ name: f.name, hash: fileEvidenceHash(new Uint8Array(await f.arrayBuffer())) });
    } finally {
      setReading(false);
    }
  }
  const problem = uriProblem(uri);
  return (
    <form className={styles.form} onSubmit={(e) => { e.preventDefault(); if (file && !problem) onSubmit(file.hash, uri.trim()); }}>
      <label className={styles.field}><span className="small">Deliverable file (hashed here with sha256; it is not uploaded)</span>
        <input type="file" onChange={(e) => void choose(e.target.files?.[0])} required />
      </label>
      {file && <span className="small">sha256 <span className="mono" title={file.hash}>{file.hash.slice(0, 16)}…</span></span>}
      <label className={styles.field}><span className="small">Where the buyer can fetch it</span>
        <input className={styles.input} value={uri} onChange={(e) => setUri(e.target.value)} required maxLength={300} />
      </label>
      {uri && problem && <span className="small">{problem}</span>}
      <button type="submit" className={`${styles.btn} ${styles.primary}`} disabled={busy !== null || reading || !file || problem !== null}>
        {busy === label ? "Waiting for the network…" : reading ? "Hashing the file…" : label}
      </button>
    </form>
  );
}

export function parseAmount(text: string): string {
  return parseUnits(text).toString();
}
