// /blackbox (src/lib/blackboxCheck.ts): the recording this site serves (a153, built from testnet with `accord blackbox
// build`) checked as the browser checks it, one changed byte failing its entry, and a live recording assembled from
// stand-in app answers (no network) where a part that cannot be read becomes a gap, never a pass.
import { describe, expect, it } from "vitest"
import a153 from "../public/blackbox/a153.accord-v2.testnet.recording.json?raw"
import a6 from "../public/receipts/a6-negotiation.receipt.json?raw"
import { LIVE_REQUESTS, checkRecordingFile, checkRecordingText, recordLive, recordingJson, type LiveProgress, type ReadEvents, type ReadNotary, type Readers } from "../src/lib/blackboxCheck"
import { NOTARIES, logSegment } from "@accord/sdk/blackbox"
import { chainEntry, sealRecord, type LogEntry } from "../../../platform/packages/sdk/src/receiptlog"
import { checkReceiptText } from "../src/lib/receiptCheck"
import { badgeMarkdown, badgeOrigin, badgeSnippet, BLACKBOX_EXAMPLE, EXAMPLE_ROWS } from "../src/content/blackbox"
import { countsLine, entryLabel, PLAIN_STATUS, plainCompleteness, plainVerdict, verdictTone } from "../src/lib/blackboxView"

const offlineNotary: ReadNotary = async () => { throw new Error("no network in tests") }
const offlineEvents: ReadEvents = async () => { throw new Error("no network in tests") }
const offline: Readers = { notary: offlineNotary, events: offlineEvents }
const withNotary = (notary: ReadNotary): Readers => ({ notary, events: offlineEvents })

const served = await checkRecordingText(a153, offline)

describe("the recording this site serves", () => {
  const c = served
  if (!c.ok) throw new Error(c.error)

  it("checks every one of a153's events as a pass, in time order", () => {
    expect(c.report.agreement).toBe(BLACKBOX_EXAMPLE.agreement)
    expect(c.report.entries).toHaveLength(BLACKBOX_EXAMPLE.events)
    expect(countsLine(c.report.counts)).toBe("33 pass · 0 fail · 0 not checked")
    expect(c.report.entries[0]!.what).toBe("agreement_created")
    expect(c.report.entries.at(-1)!.what).toBe("near_withdrawn")
    const at = c.report.entries.map((e) => e.at!)
    expect([...at].sort()).toEqual(at)
    expect(c.report.entries.map(entryLabel)).toContain("Refused a payment to halcyon-markets.testnet")
  })

  it("holds every event the home page shows, with the same transaction", () => {
    for (const row of EXAMPLE_ROWS) expect(c.report.entries.some((e) => e.what === row.event && e.tx === row.tx), row.event).toBe(true)
  })

  it("fails the entry whose record changes by one byte, and only that entry", async () => {
    const i = a153.indexOf('"code":"ERR_PAYEE_MISMATCH"')
    expect(i).toBeGreaterThan(0)
    const bad = await checkRecordingText(`${a153.slice(0, i)}"code":"ERR_PAYEE_MISMATCX"${a153.slice(i + 27)}`, offline)
    if (!bad.ok) throw new Error(bad.error)
    expect(bad.report.ok).toBe(false)
    expect(bad.report.counts).toEqual({ pass: 32, fail: 1, not_checked: 0 })
    const f = bad.report.entries.find((e) => e.status === "fail")!
    expect(f.what).toBe("act_refused")
    expect(f.checks.find((k) => k.name === "binding")!.status).toBe("fail")
  })

  it("offline, completeness reads not checked and the recording never reads pass", () => {
    expect(c.report.completeness.status).toBe("not checked")
    expect(c.report.completeness.detail).toMatch(/^needs a chain read: a153\.accord-v2\.testnet's events could not be read \(no network in tests\)/)
    expect(c.report.status).toBe("not checked")
  })

  it("names the refusal's receipt as missing when it is left out of the file, against a153's on-chain events", async () => {
    const whole = JSON.parse(a153) as { receipts: { record: { event: string; chain: { tx_hash: string } } }[] }
    // the chain's event list, taken from the untouched recording's receipts
    const chainEvents = whole.receipts.map((r) => ({ tx: r.record.chain.tx_hash, event: r.record.event }))
    const online: Readers = { notary: offlineNotary, events: async (agreement) => { expect(agreement).toBe(BLACKBOX_EXAMPLE.agreement); return chainEvents } }
    const all = await checkRecordingText(a153, online)
    if (!all.ok) throw new Error(all.error)
    expect(all.report.completeness.status).toBe("pass")
    expect(all.report.status).toBe("pass")
    const refused = whole.receipts.findIndex((r) => r.record.event === "act_refused")
    expect(refused).toBeGreaterThanOrEqual(0)
    const cut = JSON.stringify({ ...whole, receipts: whole.receipts.filter((_, i) => i !== refused) })
    const res = await checkRecordingText(cut, online)
    if (!res.ok) throw new Error(res.error)
    expect(res.report.counts).toEqual({ pass: 32, fail: 0, not_checked: 0 })
    expect(res.report.ok).toBe(false)
    expect(res.report.status).toBe("fail")
    expect(res.report.completeness.status).toBe("fail")
    expect(res.report.completeness.missing).toEqual([{ tx: whole.receipts[refused]!.record.chain.tx_hash, event: "act_refused" }])
  })

  it("exports exactly the file that was checked, and /verify reads it as a recording", async () => {
    const again = await checkRecordingText(recordingJson(c.recording), offline)
    expect(again.ok && again.report.counts).toEqual(c.report.counts)
    const v = checkReceiptText(a153)
    expect(v.ok && v.recording).toEqual({ agreement: BLACKBOX_EXAMPLE.agreement, logRecords: 0 })
    expect(v.ok && v.receipts.every((r) => r.verdict.ok)).toBe(true)
  })

  it("refuses a recording dropped on another agreement's page, naming its own", async () => {
    const other = await checkRecordingFile(new Blob([a153]), "a1.accord-v2.testnet", offline)
    expect(other).toEqual({ ok: false, error: `It records ${BLACKBOX_EXAMPLE.agreement}, not a1.accord-v2.testnet: open it on its own page.`, agreement: BLACKBOX_EXAMPLE.agreement })
    const own = await checkRecordingFile(new Blob([a153]), BLACKBOX_EXAMPLE.agreement, offline)
    expect(own.ok && own.recording.subject.agreement).toBe(BLACKBOX_EXAMPLE.agreement)
  })

  it("refuses a file that is not a recording", async () => {
    expect(await checkRecordingText("nope", offline)).toEqual({ ok: false, error: "The file is not JSON." })
    expect(await checkRecordingText(a6, offline)).toMatchObject({ ok: false })
  })
})

describe("a live recording", () => {
  const receipt = JSON.parse(a6) as { record: { agreement: string; event: string; chain: { tx_hash: string } } }
  const agreement = receipt.record.agreement
  const tx = receipt.record.chain.tx_hash

  it("asks the app for the transactions, the log slice and one receipt per transaction, and checks each", async () => {
    const urls: string[] = []
    const answers: Record<string, { status: number; body: unknown }> = {
      [`/app/api/agreements/${agreement}/activity`]: { status: 200, body: { complete: true, capped: false, entries: [{ tx, at: 2, event: receipt.record.event }, { tx: "MissingTx", at: 3, event: "act_refused" }, { tx, at: 2, event: receipt.record.event }] } },
      [`/app/api/blackbox/${agreement}/log`]: { status: 404, body: null },
      [`/app/api/receipt/${agreement}/${tx}`]: { status: 200, body: JSON.parse(a6) },
      [`/app/api/receipt/${agreement}/MissingTx`]: { status: 404, body: { error: "none" } },
    }
    const seen: LiveProgress[] = []
    const done = await recordLive(agreement, "/app/", (p) => seen.push(p), new AbortController().signal, async (url) => {
      urls.push(url)
      const a = answers[url] ?? { status: 500, body: null }
      return { ...a, retryAfter: null }
    }, () => "2026-12-14T00:00:00.000Z")
    expect(urls).toEqual([
      `/app/api/agreements/${agreement}/activity`, `/app/api/blackbox/${agreement}/log`,
      `/app/api/receipt/${agreement}/${tx}`, `/app/api/receipt/${agreement}/MissingTx`,
    ])
    expect(done.finished).toBe(true)
    expect(done.total).toBe(2)
    expect(done.report.counts).toEqual({ pass: 1, fail: 0, not_checked: 0 })
    expect(done.recording.gaps.map((g) => g.what)).toEqual(["receipt log", "transaction MissingTx"])
    expect(done.recording.gaps[0]!.reason).toBe("this app does not serve the receipt log's slice yet")
    expect(seen.length).toBeGreaterThan(1)
    // the event whose receipt could not be read is named, and the recording does not read pass
    expect(done.report.completeness.status).toBe("not checked")
    expect(done.report.completeness.missing).toEqual([{ tx: "MissingTx", event: "act_refused" }])
    expect(done.report.status).toBe("not checked")
    // the recording assembled live checks the same, whole, as a file
    const file = await checkRecordingText(recordingJson(done.recording), offline)
    expect(file.ok && file.report.counts).toEqual(done.report.counts)
  })

  it("reads the log's checkpoints from the notary on NEAR, never from the app or the file, and anchors the agent's records", async () => {
    const log: LogEntry[] = []
    const seal = (r: Parameters<typeof sealRecord>[0]) => log.push(chainEntry("accord-ops", log.at(-1) ?? null, sealRecord(r)))
    seal({ schema: "accord.change.v1", kind: "params", ref: "service:agent#config", before_hash: null, after_hash: "ab".repeat(32), after: { planner: "literal" }, actor: { service: "agent" }, at: "2026-12-13T18:50:00.000Z" })
    seal({ schema: "accord.action.v1", kind: "agent.intent", ref: "agent_action:1", data: { agreement, intent: { item: 1 } }, actor: { service: "app", account: agreement }, at: "2026-12-13T19:00:00.000Z" })
    const forged = { ...logSegment(log, () => true, [])!, checkpoints: [{ log: "accord-ops", seq: 1, head: "f".repeat(64) }], notary: NOTARIES.testnet }
    const reads: string[] = []
    const notary: ReadNotary = async (contract, account, name) => {
      reads.push(`${contract} ${account} ${name}`)
      return [{ log: name, seq: 1, head: log[1]!.entry_hash, contract, block: 281989478 }]
    }
    const answers: Record<string, { status: number; body: unknown }> = {
      [`/app/api/agreements/${agreement}/activity`]: { status: 200, body: { complete: true, capped: false, entries: [] } },
      [`/app/api/blackbox/${agreement}/log`]: { status: 200, body: { agreement, segment: forged, gap: null } },
    }
    const done = await recordLive(agreement, "/app", () => undefined, new AbortController().signal, async (url) => ({ ...(answers[url] ?? { status: 500, body: null }), retryAfter: null }), () => "2026-12-14T00:00:00.000Z", notary)
    expect(reads).toEqual(["notary.accord-v2.testnet accord-keeper.testnet accord-ops"])
    expect(done.report.counts).toEqual({ pass: 2, fail: 0, not_checked: 0 })
    expect(done.report.log?.anchored).toMatchObject({ seq: 1, contract: "notary.accord-v2.testnet", block: 281989478 })
    // NEAR unreachable: the app's checkpoint is not taken, the anchor reads not checked, and the recording says why
    const down = await recordLive(agreement, "/app", () => undefined, new AbortController().signal, async (url) => ({ ...(answers[url] ?? { status: 500, body: null }), retryAfter: null }), undefined, offlineNotary)
    expect(down.recording.gaps).toContainEqual({ what: "notary checkpoints", reason: "not read: notary.accord-v2.testnet could not be read from NEAR testnet (no network in tests); the checkpoints in the file are the app's and no check takes them" })
    expect(down.report.counts).toEqual({ pass: 0, fail: 0, not_checked: 2 })

    // a dropped file is checked against the notary read now: its own checkpoints, even rewritten to match, anchor nothing
    const text = recordingJson({ ...done.recording, log: { ...done.recording.log!, checkpoints: [{ log: "accord-ops", seq: 1, head: log[1]!.entry_hash }] } })
    const dropped = await checkRecordingText(text, offline)
    expect(dropped.ok && dropped.report.counts).toEqual({ pass: 0, fail: 0, not_checked: 2 })
    expect(dropped.ok && dropped.report.unchecked).toContain("the log's anchor is not checked: notary.accord-v2.testnet could not be read from NEAR testnet (no network in tests)")
    const read = await checkRecordingText(text, withNotary(notary))
    expect(read.ok && read.report.counts).toEqual({ pass: 2, fail: 0, not_checked: 0 })
    const elsewhere: ReadNotary = async (contract, _account, name) => [{ log: name, seq: 1, head: "e".repeat(64), contract }]
    const rewritten = await checkRecordingText(text, withNotary(elsewhere))
    expect(rewritten.ok && rewritten.report.counts).toEqual({ pass: 0, fail: 2, not_checked: 0 })

    // another app's log of the same name, naming no notary: the hosted notary's heads are never compared with it
    const selfHosted = recordingJson({ ...done.recording, log: { ...done.recording.log!, notary: undefined } })
    const other = await checkRecordingText(selfHosted, withNotary(elsewhere))
    expect(other.ok && other.report.counts).toEqual({ pass: 0, fail: 0, not_checked: 2 })
    expect(other.ok && other.report.entries[0]!.checks.find((k) => k.name === "anchor")!.detail).toBe("needs a notary read: the slice names no notary (an app names one when it sets ACCORD_NOTARY and KEEPER_ACCOUNT), so no checkpoint of notary.accord-v2.testnet is read for it")
  })

  it("records a153's 25 transactions with LIVE_REQUESTS receipt requests in flight, the log alongside, entries arriving as each answers", async () => {
    const whole = JSON.parse(a153) as { receipts: { binding_hash: string; record: { event: string; chain: { tx_hash: string; block_height: number } } }[] }
    const byTx = new Map<string, typeof whole.receipts>()
    for (const r of whole.receipts) byTx.set(r.record.chain.tx_hash, [...(byTx.get(r.record.chain.tx_hash) ?? []), r])
    const txs = [...byTx.keys()]
    expect(txs).toHaveLength(25)
    const ag = BLACKBOX_EXAMPLE.agreement
    let inFlight = 0, most = 0, logAsked = -1, receiptsAsked = 0, busyOnce = true
    const seen: { done: number; entries: number }[] = []
    const done = await recordLive(ag, "/app", (p) => seen.push({ done: p.done, entries: p.report.entries.length }), new AbortController().signal, async (url) => {
      if (url.endsWith("/activity")) return { status: 200, body: { complete: true, capped: false, entries: whole.receipts.map((r, i) => ({ tx: r.record.chain.tx_hash, at: i, event: r.record.event })) }, retryAfter: null }
      if (url.endsWith("/log")) { logAsked = receiptsAsked; return { status: 404, body: null, retryAfter: null } }
      receiptsAsked++
      inFlight++
      most = Math.max(most, inFlight)
      try {
        await new Promise((r) => setTimeout(r, 2))
        const tx = url.split("/").at(-1)!
        // the app busy once: answered 503 with Retry-After, and asked again
        if (busyOnce && tx === txs[3]) { busyOnce = false; return { status: 503, body: { error: "The network is busy, retrying shortly.", busy: true }, retryAfter: 0.001 } }
        const list = byTx.get(tx)!
        return { status: 200, body: list.length === 1 ? list[0] : { schema: "accord.receipts.v1", receipts: list }, retryAfter: null }
      } finally {
        inFlight--
      }
    }, () => "2026-12-14T00:00:00.000Z")
    expect(most).toBe(LIVE_REQUESTS)
    expect(LIVE_REQUESTS).toBeGreaterThan(2)
    // the log slice was asked before any receipt answered, not after them all
    expect(logAsked).toBeLessThanOrEqual(LIVE_REQUESTS)
    expect(done.total).toBe(25)
    expect(done.recording.gaps).toEqual([{ what: "receipt log", reason: "this app does not serve the receipt log's slice yet" }])
    expect(done.report.counts).toEqual({ pass: 33, fail: 0, not_checked: 0 })
    // entries arrived one transaction at a time, never all at the end
    const progress = seen.filter((p) => p.done > 0)
    const counts = progress.map((p) => p.done)
    expect(counts).toEqual([...counts].sort((x, y) => x - y))
    expect([...new Set(counts)]).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
    expect(progress[0]!.entries).toBeGreaterThan(0)
    expect(progress[0]!.entries).toBeLessThan(33)
    // the exported file holds the receipts in chain order, the same set the served file holds
    const heights = done.recording.receipts.map((r) => r.record.chain.block_height)
    expect(heights).toEqual([...heights].sort((x, y) => x - y))
    expect(new Set(done.recording.receipts.map((r) => r.binding_hash))).toEqual(new Set(whole.receipts.map((r) => r.binding_hash)))
  })

  it("says why when the app does not know the agreement", async () => {
    await expect(recordLive("x.testnet", "/app", () => undefined, new AbortController().signal, async () => ({ status: 400, body: { error: "not an agreement" }, retryAfter: null })))
      .rejects.toThrow("x.testnet is not an agreement of this app's factories.")
  })
})

describe("the badge", () => {
  it("links to the agreement's recording and never claims a result", () => {
    const html = badgeSnippet("https://example.org", BLACKBOX_EXAMPLE.agreement)
    expect(html).toBe(`<a href="https://example.org/blackbox/${BLACKBOX_EXAMPLE.agreement}" title="Replay and check this agent's recording"><img src="https://example.org/blackbox/badge.svg" alt="Recorded by Accord Black Box" width="214" height="28"></a>`)
    expect(badgeMarkdown("https://example.org", "a1.testnet")).toBe("[![Recorded by Accord Black Box](https://example.org/blackbox/badge.svg)](https://example.org/blackbox/a1.testnet)")
    expect(html).not.toMatch(/pass|verified|ok/i)
  })

  it("links to the public site from a local, snapshot or prerender run, and to the page's own public origin otherwise", () => {
    const site = "https://accordweb-production.up.railway.app" // SITE_URL in seo/routes.mjs
    for (const o of [undefined, "", "null", "http://localhost:5180", "http://127.0.0.1:4173", "http://[::1]:3000", "http://example.org", "https://app.localhost"]) expect(badgeOrigin(o), String(o)).toBe(site)
    expect(badgeOrigin("https://useaccord.tech")).toBe("https://useaccord.tech")
  })
})

describe("the plain words the pages show", () => {
  const counts = (pass: number, fail: number, not_checked: number) => ({ entries: Array(pass + fail + not_checked).fill(0), counts: { pass, fail, not_checked }, problems: [] as string[] })

  it("say all checked only when every entry passes", () => {
    expect(plainVerdict(counts(33, 0, 0))).toBe("All 33 steps checked. None was edited or reordered.")
    expect(plainVerdict(counts(32, 0, 1))).not.toMatch(/All|None was/)
    expect(plainVerdict(counts(32, 1, 0))).toBe("1 of 33 steps does not match its record.")
    expect(plainVerdict({ ...counts(3, 0, 0), unsigned: 1 })).toMatch(/only partly checked/)
  })

  it("name a missing step only on a fail, and say could not check otherwise", () => {
    expect(plainCompleteness("pass")).toMatch(/No on-chain step/)
    expect(plainCompleteness("fail")).toMatch(/missing from the file/)
    expect(plainCompleteness("not checked")).toMatch(/^Could not check/)
  })

  it("keep the technical name in every hint", () => {
    for (const s of ["pass", "fail", "not checked"] as const) expect(PLAIN_STATUS[s].hint.startsWith(`${s}:`)).toBe(true)
  })

  it("read the served recording as all checked", () => {
    if (!served.ok) throw new Error(served.error)
    expect(plainVerdict(served.report)).toBe("All 33 steps checked. None was edited or reordered.")
    expect(verdictTone(served.report)).toBe("ok")
  })

  it("never read all checked when the file holds the same receipt twice, though every entry passes", async () => {
    const file = JSON.parse(a153) as { receipts: unknown[] }
    const twice = await checkRecordingText(JSON.stringify({ ...file, receipts: [...file.receipts, file.receipts[0]] }), offline)
    if (!twice.ok) throw new Error(twice.error)
    expect(twice.report.counts.fail).toBe(0)
    expect(twice.report.problems.length).toBeGreaterThan(0)
    expect(plainVerdict(twice.report)).not.toMatch(/All|None was/)
    expect(plainVerdict(twice.report)).toMatch(/does not pass/)
    expect(verdictTone(twice.report)).toBe("bad")
  })

  it("never read all checked when there are no steps", async () => {
    const none = await checkRecordingText(JSON.stringify({ ...JSON.parse(a153), receipts: [], log: null }), offline)
    if (!none.ok) throw new Error(none.error)
    expect(none.report.entries).toHaveLength(0)
    expect(plainVerdict(none.report)).not.toMatch(/All|None was/)
    expect(plainVerdict(counts(0, 0, 0), true)).not.toMatch(/All|None was/)
    expect(verdictTone(none.report)).toBe("weak")
  })
})
