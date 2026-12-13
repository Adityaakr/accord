import {
  BLACKBOX_SCHEMA, LOG_COMPLETENESS_NOTE, checkChainReceipt, checkLogSegment, completeness, isRecording, readNotaryFor, summarise, verifyRecording, withCheckpoints, withCompleteness,
  type BlackboxEntry, type BlackboxOptions, type BlackboxReport, type ChainEvent, type Completeness, type LogSegment, type Recording,
} from "@accord/sdk/blackbox"
import { view } from "./nearVerify"
import { LINKS } from "../content/links"
import type { AccordReceipt } from "@accord/sdk/receipt"

export type { BlackboxEntry, BlackboxReport, Recording }

/* /blackbox's recorder and checker, loaded only when a recording is opened (it carries the SDK's verifiers and their
   curves). Two ways in: a recording file (this site's sample or one the visitor drops), checked whole with
   `verifyRecording`, its log's anchor against the checkpoints this browser reads from the notary on NEAR (never the
   ones in the file); or a live recording of any agreement of this app's factories, assembled in this browser from
   the app's public, keyless routes (the agreement's transactions, then one accord.receipt.v1 per transaction, then
   the receipt log's slice) and checked entry by entry as each part arrives, with the same code `accord blackbox
   verify` runs. Nothing is uploaded; the export is the exact file that was checked. */

/** No recording comes near this: a153's 33 events are about 0.8 MB. Larger files are refused unread. */
export const MAX_RECORDING_BYTES = 40 * 1024 * 1024

export type FileResult = { ok: true; recording: Recording; report: BlackboxReport } | { ok: false; error: string; agreement?: string }

/** What a check reads from outside the file: the notary's checkpoints and the agreement's on-chain events. */
export interface Readers { notary: ReadNotary; events: ReadEvents }
const LIVE: Readers = { notary: (...a) => readNotary(...a), events: (...a) => readEvents(...a) }

export async function checkRecordingText(text: string, readers: Readers = LIVE, signal: AbortSignal = new AbortController().signal): Promise<FileResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: "The file is not JSON." }
  }
  if (!isRecording(parsed)) return { ok: false, error: `The file is not a Black Box recording (${BLACKBOX_SCHEMA}). A single receipt is checked on /verify.` }
  const opts: BlackboxOptions = await eventsRead(String(parsed.subject?.agreement ?? ""), readers.events, signal)
  const log = (parsed as { log?: { log?: unknown } | null }).log
  if (typeof log?.log !== "string") return { ok: true, recording: parsed, report: verifyRecording(parsed, opts) }
  const read = await notaryRead(parsed.subject?.network as Recording["subject"]["network"], parsed.log!, readers.notary, signal)
  const report = verifyRecording(parsed, { ...opts, ...read })
  if ("unread" in read) report.unchecked.push(`the log's anchor is not checked: ${read.unread}`)
  return { ok: true, recording: parsed, report }
}

/** A file dropped on `agreement`'s page: refused, naming its own agreement, when it records another one. */
export async function checkRecordingFile(file: Blob, agreement: string, readers: Readers = LIVE): Promise<FileResult> {
  if (file.size > MAX_RECORDING_BYTES) return { ok: false, error: "The file is larger than 40 MB, which no recording is." }
  const res = await checkRecordingText(await file.text(), readers)
  const own = res.ok ? String(res.recording.subject?.agreement ?? "") : ""
  if (res.ok && own !== agreement) return { ok: false, error: `It records ${own || "no agreement"}, not ${agreement}: open it on its own page.`, agreement: own || undefined }
  return res
}

/** The recording as a file to download: exactly what was checked. */
export const recordingJson = (r: Recording): string => `${JSON.stringify(r)}\n`

export interface LiveProgress {
  /** Transactions read so far, of all the agreement's transactions with an Accord event. */
  done: number
  total: number
  recording: Recording
  report: BlackboxReport
  finished: boolean
}

type Get = (url: string, signal: AbortSignal) => Promise<{ status: number; body: unknown; retryAfter: number | null }>

const defaultGet: Get = async (url, signal) => {
  const r = await fetch(url, { signal, headers: { accept: "application/json" } })
  return { status: r.status, body: await r.json().catch(() => null), retryAfter: Number(r.headers.get("retry-after")) || null }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms)
  signal.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")) }, { once: true })
})

/** GET with a few patient retries while the app or its RPC says it is busy (429, 503). */
async function getPatiently(get: Get, url: string, signal: AbortSignal, tries = 4): Promise<{ status: number; body: unknown }> {
  let last: { status: number; body: unknown } = { status: 0, body: null }
  for (let i = 0; i < tries; i++) {
    try {
      const r = await get(url, signal)
      last = r
      if (r.status !== 429 && r.status !== 503) return r
      await sleep(Math.min(20, r.retryAfter ?? 4 * (i + 1)) * 1000, signal)
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e
      last = { status: 0, body: null }
      await sleep(3000 * (i + 1), signal)
    }
  }
  return last
}

const errorOf = (body: unknown): string => {
  const e = (body as { error?: unknown } | null)?.error
  return typeof e === "string" ? e : ""
}

/**
 * Records `agreement` live from the app at `app` (this site's /app) and checks it as it goes. Calls `onProgress` after
 * each part; resolves with the finished recording. What could not be read becomes a gap with its reason, never a pass.
 */
type LogCheckpoint = LogSegment["checkpoints"][number]

/** Every head `account` checkpointed for `log` on the notary contract, oldest first: view calls to NEAR testnet from
 *  this browser (the app's answer is not taken for them). */
export type ReadNotary = (contract: string, account: string, log: string, signal: AbortSignal) => Promise<LogCheckpoint[]>
const NOTARY_PAGE = 100
export const readNotary: ReadNotary = async (contract, account, log, signal) => {
  const out: LogCheckpoint[] = []
  for (let from = 0; ;) {
    const page = await view<{ seq: number; head: string; block: number }[]>(contract, "get_checkpoints", { account, log, from_seq: from, limit: NOTARY_PAGE }, signal)
    out.push(...page.map((c) => ({ log, seq: c.seq, head: c.head, contract, block: c.block })))
    if (page.length < NOTARY_PAGE) return out
    from = page[page.length - 1]!.seq + 1
  }
}

/** Every Accord event `agreement` emitted on chain (transaction and event), from the app's timeline of the agreement
 *  account's own transactions; throws when the whole list cannot be read. */
export type ReadEvents = (agreement: string, signal: AbortSignal) => Promise<ChainEvent[]>
export const readEvents: ReadEvents = async (agreement, signal) => {
  const r = await defaultGet(`${LINKS.app}/api/agreements/${encodeURIComponent(agreement)}/activity`, signal)
  return eventsOf(r.status, r.body)
}

function eventsOf(status: number, body: unknown): ChainEvent[] {
  const b = body as { entries?: unknown; complete?: unknown } | null
  if (status !== 200) throw new Error(`the app answered ${status || "nothing"}${errorOf(body) ? `: ${errorOf(body)}` : ""}`)
  if (!Array.isArray(b?.entries)) throw new Error("the app did not list the agreement's events")
  if (b.complete !== true) throw new Error("the app could not read every transaction of the agreement")
  const list = b.entries as { tx?: unknown; event?: unknown }[]
  if (!list.every((e) => typeof e?.tx === "string" && typeof e?.event === "string")) throw new Error("the app's event list does not name each event's transaction and event")
  return list.map((e) => ({ tx: e.tx as string, event: e.event as string }))
}

async function eventsRead(agreement: string, read: ReadEvents, signal: AbortSignal): Promise<Pick<BlackboxOptions, "events" | "eventsUnread">> {
  try {
    const events = await read(agreement, signal)
    signal.throwIfAborted()
    return { events }
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e
    return { eventsUnread: `${agreement}'s events could not be read (${(e as Error).message})` }
  }
}

/** The checkpoints of the slice's log on the notary it names, read now from NEAR; the reason when they cannot be. */
async function notaryRead(network: Recording["subject"]["network"], seg: LogSegment, read: ReadNotary, signal: AbortSignal): ReturnType<typeof readNotaryFor> {
  const r = await readNotaryFor(seg, network, (contract, account, log) => read(contract, account, log, signal))
  signal.throwIfAborted()
  return r
}

export async function recordLive(agreement: string, app: string, onProgress: (p: LiveProgress) => void, signal: AbortSignal, get: Get = defaultGet, now = () => new Date().toISOString(), notary: ReadNotary = readNotary): Promise<LiveProgress> {
  const recording: Recording = { schema: BLACKBOX_SCHEMA, subject: { agreement, network: agreement.endsWith(".testnet") ? "testnet" : "mainnet" }, recorded_at: now(), receipts: [], log: null, gaps: [] }
  const checked = new Map<string, BlackboxEntry>()
  let logEntries: BlackboxEntry[] = []
  let logSummary: BlackboxReport["log"] = null
  let logProblems: string[] = []
  let complete: Completeness = completeness([], null, "the recording is not finished")
  const report = (): BlackboxReport => {
    const entries = [...checked.values(), ...logEntries].sort((a, b) => (a.at && b.at && a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.source === b.source ? (a.position ?? 0) - (b.position ?? 0) : a.source === "chain" ? -1 : 1))
    const { counts, status, unsigned } = summarise(entries)
    return withCompleteness({
      ok: logProblems.length === 0 && counts.fail === 0 && entries.length > 0, status: logProblems.length ? "fail" : status,
      agreement, network: recording.subject.network, entries, counts, unsigned, log: logSummary, problems: logProblems,
      unchecked: ["recorded_at and gaps are the recorder's own notes: no check covers them", ...(recording.log ? [LOG_COMPLETENESS_NOTE] : [])], gaps: recording.gaps,
    }, complete)
  }
  let done = 0
  let total = 0
  const emit = (finished = false): LiveProgress => {
    const p = { done, total, recording: { ...recording, receipts: [...recording.receipts], gaps: [...recording.gaps] }, report: report(), finished }
    onProgress(p)
    return p
  }

  const base = app.replace(/\/+$/, "")
  const id = encodeURIComponent(agreement)
  const activity = await getPatiently(get, `${base}/api/agreements/${id}/activity`, signal)
  if (activity.status !== 200) {
    const why = errorOf(activity.body)
    throw new Error(activity.status === 400 ? `${agreement} is not an agreement of this app's factories.` : `The app could not list ${agreement}'s transactions${why ? `: ${why}` : ""}.`)
  }
  const a = activity.body as { entries?: { tx?: string; at?: number }[] | null; complete?: boolean } | null
  let events: ChainEvent[] | null = null
  let eventsUnread = ""
  try { events = eventsOf(activity.status, activity.body) } catch (e) { eventsUnread = `${agreement}'s events could not be read (${(e as Error).message})` }
  // one request per transaction: the receipt route answers every Accord event of the agreement in it (a payment and
  // its settlement share one), oldest first
  const txs = [...new Map((a?.entries ?? []).filter((e) => typeof e.tx === "string").map((e) => [e.tx!, e.at ?? 0])).entries()].sort((x, y) => x[1] - y[1]).map(([tx]) => tx)
  total = txs.length
  if (a && a.complete === false) recording.gaps.push({ what: "older events", reason: "the transactions API had not returned the agreement's whole history when this was recorded" })

  // the receipt log's slice first: one request, and it shows the agent's records while the receipts arrive
  const log = await getPatiently(get, `${base}/api/blackbox/${id}/log`, signal)
  if (log.status === 200) {
    const b = log.body as { segment?: LogSegment | null; gap?: string | null } | null
    if (b?.segment) {
      // the checkpoints are read from the notary contract on NEAR, replacing the ones in the app's answer
      let seg = b.segment
      const read = await notaryRead(recording.subject.network, seg, notary, signal)
      if ("notary" in read) seg = withCheckpoints(seg, read.notary, read.notary.checkpoints)
      else recording.gaps.push({ what: "notary checkpoints", reason: `not read: ${read.unread}; the checkpoints in the file are the app's and no check takes them` })
      recording.log = seg
      const s = checkLogSegment(seg, recording.subject, read)
      logEntries = s.entries
      logSummary = s.summary
      logProblems = s.problems
    }
    if (b?.gap) recording.gaps.push({ what: "receipt log", reason: b.gap })
  } else {
    recording.gaps.push({ what: "receipt log", reason: log.status === 404 ? "this app does not serve the receipt log's slice yet" : `the app answered ${log.status || "nothing"}${errorOf(log.body) ? `: ${errorOf(log.body)}` : ""}` })
  }
  emit()

  let next = 0
  const worker = async () => {
    while (next < txs.length) {
      const tx = txs[next++]!
      const r = await getPatiently(get, `${base}/api/receipt/${id}/${tx}`, signal)
      if (r.status === 200) {
        const body = r.body as { schema?: string; receipts?: AccordReceipt[] } | null
        const list = body?.schema === "accord.receipts.v1" && Array.isArray(body.receipts) ? body.receipts : body ? [body as unknown as AccordReceipt] : []
        for (const rc of list) {
          if (checked.has(rc.binding_hash)) continue
          recording.receipts.push(rc)
          checked.set(rc.binding_hash, checkChainReceipt(rc, recording.subject))
        }
      } else {
        recording.gaps.push({ what: `transaction ${tx}`, reason: r.status === 404 ? "the app found no Accord event of this agreement in it" : `its receipt could not be built right now (${r.status || "no answer"}${errorOf(r.body) ? `: ${errorOf(r.body)}` : ""})` })
      }
      done++
      emit()
    }
  }
  // two at a time: the app builds each receipt from an archival RPC that rate-limits keyless callers
  await Promise.all([worker(), worker()])
  // receipts in chain order, so the exported file reads like the CLI's
  recording.receipts.sort((x, y) => (x.record?.chain?.block_height ?? 0) - (y.record?.chain?.block_height ?? 0))
  complete = completeness([...checked.values()], events, eventsUnread)
  const gapped = new Set(recording.gaps.map((g) => g.what))
  if (complete.status === "fail" && complete.missing.every((m) => gapped.has(`transaction ${m.tx}`))) {
    complete = { ...complete, status: "not checked", detail: `${complete.missing.length} of the agreement's on-chain events could not be read into this recording (see its gaps), so it does not hold every record` }
  }
  return emit(true)
}
