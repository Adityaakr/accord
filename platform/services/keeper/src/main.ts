// The keeper (ARCHITECTURE.md section 10): liveness, not authority. Every method it calls is open to anyone, so if it
// is down a party can call them from the app. It holds no secret that affects an outcome.

import { Accord, KeySigner, OPS_LOG, checkpointLog, isRpcBusy, readCheckpoint, type AgreementView, type AgreementClient, type TableQueue } from "@accord/sdk";
import { beat, receipts } from "@accord/store";
import { LogCheckpointer } from "./checkpoint.js";
import { serviceConfig } from "../../agent/src/config.js";
import { observeAgreement, observerFor, type AskObserver } from "./observe.js";
import { AgreementScan } from "./scan.js";

// The observer's slot windows are a minute long on demo timings; a 15 s loop asks each at least three times.
const LOOP_MS = 15_000;

// OutLayer's queue, read at most once every 20 s whatever the number of agreements waiting. null: could not be read,
// which never holds a negotiation.
const QUEUE_TTL_MS = 20_000;
/** The longest one attempt is held for a slow queue before it is started anyway. */
const MAX_HOLD_MS = 15 * 60_000;
/** When each held agreement was first held (this process only: a restart starts the hold again). */
const heldSince = new Map<string, number>();
let lastQueue: { at: number; value: TableQueue | null } | null = null;
async function queue(deal: AgreementClient, outlayer: string): Promise<TableQueue | null> {
  if (lastQueue && Date.now() - lastQueue.at < QUEUE_TTL_MS) return lastQueue.value;
  const value = await deal.tableQueue(outlayer).catch(() => null);
  lastQueue = { at: Date.now(), value };
  return value;
}

async function step(
  deal: AgreementClient, a: AgreementView, ask: AskObserver | undefined, log: (s: string) => void,
): Promise<void> {
  const now = a.now;
  if (a.state === "Sealed" && typeof a.negotiation === "object" && "Ready" in a.negotiation) {
    // An agreement has three attempts and each must be answered inside one yield: while OutLayer's worker is behind,
    // starting one only burns it (DECISIONS.md section 36), so the agreement waits here with its attempts intact.
    // The hold is capped: a worker that stays a little behind would otherwise hold a room for ever, and a late
    // attempt still succeeds some of the time.
    const q = await queue(deal, a.outlayer);
    const since = heldSince.get(a.account) ?? Date.now();
    if (q?.slow && Date.now() - since < MAX_HOLD_MS) {
      if (!heldSince.has(a.account)) log(`negotiate ${a.account} · held: OutLayer has answered none of its newest ${q.unanswered} requests, the oldest made ${q.sinceSecs} s ago`);
      heldSince.set(a.account, since);
      return;
    }
    const held = heldSince.has(a.account) ? ` · after a ${Math.round((Date.now() - since) / 1000)} s hold${q?.slow ? ", queue still slow" : ""}` : "";
    heldSince.delete(a.account);
    const tx = await deal.startNegotiation();
    log(`negotiate ${a.account} · tx ${tx.txHash}${held}`);
    return;
  }
  for (const v of await deal.recipients()) {
    if (v.status === "Accepted" && v.active_at !== null && v.active_at <= now) {
      const tx = await deal.activateRecipient(v.version);
      log(`recipient ${a.account} · version ${v.version} active · tx ${tx.txHash}`);
    }
  }
  if (a.state !== "Executing") return;
  if (a.kind === "market-making") {
    // Close what can close first, so a failing observer never holds a finished period open.
    for (const p of await deal.periods()) {
      if (p.outcome === "Open" && p.closable_at !== undefined && p.closable_at <= now) {
        const tx = await deal.closePeriod(p.period).catch((e: Error) => e);
        log(tx instanceof Error ? `period ${a.account} · ${p.period + 1} close failed: ${tx.message.split(" · ")[0]}` : `period ${a.account} · ${p.period + 1} closed · tx ${tx.txHash}`);
      }
    }
    const atlas = (await deal.terms())?.atlas;
    if (ask && atlas) for (const line of await observeAgreement(deal, atlas, now, ask, a.jobs.observer.wasm_hash)) log(line);
  }
  if (a.ends_at && now >= a.ends_at + a.params.grace_secs && !a.in_flight && !a.closing) {
    try {
      const tx = await deal.close();
      log(`close ${a.account} · ${JSON.stringify(tx.value)} · tx ${tx.txHash}`);
    } catch (e) {
      // ERR_WINDOW_OPEN or ERR_PERIOD_OPEN: try again next loop.
      log(`close ${a.account} · waiting: ${(e as Error).message.split(" · ")[0]}`);
    }
  }
}

async function main() {
  const cfg = serviceConfig();
  if (!cfg.keeper) throw new Error("set KEEPER_ACCOUNT and KEEPER_KEY (or run make serve and ACCORD_NETWORK=sandbox)");
  const reader = new Accord({ network: cfg.network, factory: cfg.factory, rpc: cfg.rpc });
  const signer = new KeySigner(cfg.keeper.account, cfg.keeper.key, reader.chain);
  const accord = reader.withSigner(signer);
  console.log(`accord keeper · ${cfg.network} · factory ${cfg.factory} · as ${cfg.keeper.account}`);
  const ask = cfg.observer ? observerFor(cfg.observer) : undefined;
  const observerAt = cfg.observer ? (cfg.observer.kind === "local" ? cfg.observer.url : `${cfg.observer.api}/call/${cfg.observer.owner}/${cfg.observer.project}`) : null;

  // The receipt log (INTERFACES.md 15a): what this keeper runs as is sealed at boot when it changed, and the log's
  // head is checkpointed on the notary contract when ACCORD_NOTARY names one (testnet: deploy contracts/notary).
  const notary = process.env.ACCORD_NOTARY?.trim() || null;
  const everySecs = Number(process.env.RECEIPT_CHECKPOINT_SECS ?? 600);
  await receipts.sealConfig("service:keeper#config", "params", {
    network: cfg.network, factory: cfg.factory, account: cfg.keeper.account, public_key: signer.publicKey,
    observer: observerAt, loop_ms: LOOP_MS, notary, checkpoint_secs: notary ? everySecs : null,
  }, { service: "keeper", account: cfg.keeper.account, public_key: signer.publicKey })
    .then((e) => e && console.log(`  receipts  config sealed · seq ${e.seq} · ${e.entry_hash.slice(0, 12)}…`))
    .catch((e: Error) => console.error(`  receipts  config not sealed: ${e.message}`));
  const checkpoints = notary
    ? new LogCheckpointer(OPS_LOG, everySecs * 1000, {
      head: (log) => receipts.head(log),
      last: async (log) => (await receipts.checkpoints(log)).at(-1) ?? null,
      onChain: (log) => readCheckpoint(accord.chain, notary, signer.accountId, log),
      checkpoint: (c) => checkpointLog(signer, notary, c),
      record: (c) => receipts.recordCheckpoint(c),
    })
    : null;
  console.log(notary ? `  receipts  checkpoints on ${notary} every ${everySecs} s` : "  receipts  checkpoints off: set ACCORD_NOTARY");
  console.log(cfg.observer
    ? `  observer  ${cfg.observer.kind === "local" ? cfg.observer.url : `${cfg.observer.api}/call/${cfg.observer.owner}/${cfg.observer.project}`}`
    : "  observer  polling off: set OUTLAYER_OWNER and OUTLAYER_PAYMENT_KEY (docs/build/BLOCKED.md, probe 0.3)");
  // Ended agreements are skipped and the list is read incrementally (scan.ts); a busy RPC stops the pass early.
  const scan = new AgreementScan({ loopMs: LOOP_MS });
  let total = 0;
  for (;;) {
    const actions: string[] = [];
    let busy = false, failed = false;
    try {
      const records = await scan.records((from, limit) => accord.listAgreements({ from, limit }));
      total = records.length;
      for (const r of scan.due(records)) {
        const deal = accord.agreement(r.account);
        let a: AgreementView;
        try {
          a = await deal.get();
        } catch (e) {
          if (isRpcBusy(e)) throw e;
          console.log(`  ${r.account}: ${(e as Error).message}`);
          continue;
        }
        if (scan.seen(r.account, a.state)) continue;
        await step(deal, a, ask, (s) => { actions.push(s); console.log(`  ${s}`); }).catch((e: Error) => {
          if (isRpcBusy(e)) throw e;
          console.log(`  ${r.account}: ${e.message}`);
        });
      }
    } catch (e) {
      failed = true;
      busy = isRpcBusy(e);
      console.error(`  keeper loop: ${(e as Error).message}`);
    }
    if (checkpoints && !busy) {
      await checkpoints.step()
        .then((line) => line && console.log(`  ${line}`))
        .catch((e: Error) => console.error(`  receipts  checkpoint failed: ${e.message}`));
    }
    const wait = scan.nextWait(busy);
    if (busy) console.error(`  keeper loop: the NEAR RPC is busy; next pass in ${Math.round(wait / 1000)} s`);
    // a pass that finished, or stopped because the RPC is busy (the process is alive; `busy` says why it did less)
    if (!failed || busy) {
      await beat("keeper", { agreements: total, ended: scan.skipped, actions: actions.length, ...(busy ? { busy: true } : {}) })
        .catch((e: Error) => console.error(`  keeper heartbeat: ${e.message}`));
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

void main();
