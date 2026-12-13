// One NEAR AI chat completion, captured for the receipt log (INTERFACES.md section 15a): the exact request and response
// bytes are hashed as sent and received, and NEAR AI's own signature over them is fetched from
// `/v1/signature/{chat_id}`, the same evidence the Sealed Table keeps per response. The record holds hashes only; the
// prompt and the answer stay with the caller.

import { sha256Hex } from "./hash.js";
import type { Actor, InferenceRecord } from "./receiptlog.js";

export const NEARAI_API = "https://cloud-api.near.ai/v1";

export interface CapturedCompletion {
  status: number;
  /** The response body as received. */
  raw: string;
  json: unknown;
  chat_id: string | null;
  request_hash: string;
  response_hash: string;
  /** NEAR AI's signature, when it answered one whose text is `<model>:<request_hash>:<response_hash>`. */
  provider_signature: InferenceRecord["provider_signature"];
}

export interface CompletionOptions {
  apiKey: string;
  model: string;
  /** The request body; `model` is set from `model`. */
  body: Record<string, unknown>;
  api?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Tries for the signature, a second apart (it appears shortly after the completion). */
  signatureTries?: number;
  sleep?(ms: number): Promise<void>;
}

export async function nearAiCompletion(o: CompletionOptions): Promise<CapturedCompletion> {
  const f = o.fetch ?? fetch;
  const api = (o.api ?? NEARAI_API).replace(/\/$/, "");
  const request = JSON.stringify({ ...o.body, model: o.model });
  const request_hash = sha256Hex(request);
  const r = await f(`${api}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${o.apiKey}`, "x-no-aliasing": "true", "accept-encoding": "identity" },
    signal: AbortSignal.timeout(o.timeoutMs ?? 90_000),
    body: request,
  });
  const raw = await r.text();
  const response_hash = sha256Hex(raw);
  let json: unknown = null;
  try {
    json = JSON.parse(raw);
  } catch {
    // not JSON: the caller reports the status
  }
  const chat_id = typeof (json as { id?: unknown } | null)?.id === "string" ? (json as { id: string }).id : null;
  const provider_signature = r.ok && chat_id ? await signatureFor(f, api, o, chat_id, `${o.model}:${request_hash}:${response_hash}`) : null;
  return { status: r.status, raw, json, chat_id, request_hash, response_hash, provider_signature };
}

async function signatureFor(f: typeof fetch, api: string, o: CompletionOptions, chatId: string, expected: string): Promise<InferenceRecord["provider_signature"]> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  for (let i = 0; i < (o.signatureTries ?? 3); i++) {
    if (i > 0) await sleep(1000);
    try {
      const s = await f(`${api}/signature/${encodeURIComponent(chatId)}?model=${encodeURIComponent(o.model)}&signing_algo=ecdsa`, {
        headers: { authorization: `Bearer ${o.apiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(10_000),
      });
      if (s.status === 404) continue;
      if (!s.ok) return null;
      const j = (await s.json()) as Record<string, unknown>;
      // only a signature over exactly these bytes is evidence for this call
      if (j.text !== expected || typeof j.signature !== "string" || typeof j.signing_address !== "string") return null;
      return { text: j.text, signature: j.signature, signing_address: j.signing_address.toLowerCase(), signing_algo: String(j.signing_algo ?? "ecdsa") };
    } catch {
      return null;
    }
  }
  return null;
}

/** The receipt-log record for a captured completion. */
export function inferenceRecord(c: Pick<CapturedCompletion, "request_hash" | "response_hash" | "provider_signature">, o: {
  ref: string; model: string; systemPrompt: string; actor: Actor; provider?: string; at?: string;
}): InferenceRecord {
  return {
    schema: "accord.inference.v1", ref: o.ref, provider: o.provider ?? "near-ai", model: o.model,
    prompt_hash: sha256Hex(o.systemPrompt), request_hash: c.request_hash, response_hash: c.response_hash,
    provider_signature: c.provider_signature, actor: o.actor, at: o.at ?? new Date().toISOString(),
  };
}
