// /verify's receipt check (src/lib/receiptCheck.ts) on the two sample receipts the site serves: the SDK's verifier,
// run as the browser runs it, with no network.
import { afterEach, describe, expect, it, vi } from "vitest"
import a13 from "../public/receipts/a13-revoke.receipt.json?raw"
import a6 from "../public/receipts/a6-negotiation.receipt.json?raw"
import { MAX_RECEIPT_FILE_BYTES, checkReceiptFile, checkReceiptText } from "../src/lib/receiptCheck"
import { SAMPLE_RECEIPTS, blockUrl, verdictSummary } from "../src/lib/receiptView"

const SAMPLES = [a13, a6]
const sample = (i: number) => SAMPLES[i]!
const statuses = (text: string) => {
  const c = checkReceiptText(text)
  if (!c.ok) throw new Error(c.error)
  return c.receipts.map((r) => Object.fromEntries(r.verdict.domains.map((d) => [d.name, d.status])))
}

afterEach(() => vi.restoreAllMocks())

describe("receipt check on /verify", () => {
  it("passes a13's revoke with the CLI's answer and makes no request", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const c = checkReceiptText(sample(0))
    expect(fetchSpy).not.toHaveBeenCalled()
    if (!c.ok) throw new Error(c.error)
    const [r] = c.receipts
    expect(r!.network).toBe("testnet")
    expect(r!.verdict.record.ref).toBe("a13.accord-v2.testnet#agent-key")
    expect(r!.verdict.record.event).toBe("agent_key_revoked")
    expect(verdictSummary(r!.verdict)).toBe("ok · 4 pass · 0 fail · 3 absent")
    expect(r!.verdict.domains.map((d) => d.name)).toEqual(["binding", "signature", "inclusion", "witnesses", "attestation", "enclave", "anchor"])
  })

  it("passes all seven domains on a6's negotiation", () => {
    const [s] = statuses(sample(1))
    expect(Object.values(s!)).toEqual(Array(7).fill("pass"))
  })

  it("fails binding when one field of the record is changed", () => {
    const r = JSON.parse(sample(0))
    r.record.actor.account = "mallory.testnet"
    const c = checkReceiptText(JSON.stringify(r))
    if (!c.ok) throw new Error(c.error)
    expect(c.receipts[0]!.verdict.ok).toBe(false)
    expect(c.receipts[0]!.verdict.domains[0]).toMatchObject({ name: "binding", status: "fail" })
  })

  it("fails witnesses when an approval is changed, even with the binding intact", () => {
    const r = JSON.parse(sample(0))
    const approvals: (string | null)[] = r.inclusion.head.approvals_after_next
    const i = approvals.findIndex((a) => a)
    approvals[i] = approvals[i]!.slice(0, -2) + (approvals[i]!.endsWith("1") ? "22" : "11")
    const [s] = statuses(JSON.stringify(r))
    expect(s!.witnesses).toBe("fail")
    expect(s!.binding).toBe("pass")
  })

  it("checks every receipt in a bundle", () => {
    const bundle = { schema: "accord.receipts.v1", receipts: [JSON.parse(sample(0)), JSON.parse(sample(1))] }
    const c = checkReceiptText(JSON.stringify(bundle))
    if (!c.ok) throw new Error(c.error)
    expect(c.receipts.map((r) => r.verdict.ok)).toEqual([true, true])
  })

  it("says what is wrong with a file that is not a receipt", () => {
    expect(checkReceiptText("{not json")).toEqual({ ok: false, error: "The file is not JSON." })
    expect(checkReceiptText("42")).toEqual({ ok: false, error: "The file is not a receipt." })
    expect(checkReceiptText("[]")).toEqual({ ok: false, error: "The file holds no receipts." })
    const many = checkReceiptText(JSON.stringify(Array(1001).fill({})))
    expect(many.ok).toBe(false)
    const other = checkReceiptText(JSON.stringify({ schema: "cool.receipt.v2" }))
    if (!other.ok) throw new Error(other.error)
    expect(other.receipts[0]!.verdict.domains[0]).toMatchObject({ name: "binding", status: "fail", detail: "not an accord.receipt.v1 receipt" })
  })

  it("refuses a file too large to be a receipt without reading it", async () => {
    const big = { size: MAX_RECEIPT_FILE_BYTES + 1, text: vi.fn() } as unknown as Blob
    expect(await checkReceiptFile(big)).toEqual({ ok: false, error: "The file is larger than 20 MB, which no receipt is." })
    expect((big as unknown as { text: ReturnType<typeof vi.fn> }).text).not.toHaveBeenCalled()
    const c = await checkReceiptFile(new Blob([sample(0)]))
    expect(c.ok).toBe(true)
  })

  it("lists the samples it checks", () => {
    expect(SAMPLE_RECEIPTS.map((s) => s.file)).toEqual(["/receipts/a13-revoke.receipt.json", "/receipts/a6-negotiation.receipt.json"])
  })

  it("links the head to the explorer of the receipt's network", () => {
    expect(blockUrl("testnet", "46iMhjiw")).toBe("https://testnet.nearblocks.io/blocks/46iMhjiw")
    expect(blockUrl("mainnet", "46iMhjiw")).toBe("https://nearblocks.io/blocks/46iMhjiw")
  })
})
