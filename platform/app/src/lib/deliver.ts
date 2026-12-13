// What the vendor's "Deliver item" submits as evidence, so the hash on chain binds a document anyone can fetch and
// hash again (packages/sdk/src/delivery.ts). A demo room delivers the demo vendor's stand-in document, which this app
// serves at its delivery URL; any other room delivers a file the vendor chooses, hashed in the browser (the file never
// leaves it), with the URI where the buyer can fetch it.
import { demoDelivery, demoDeliveryPath, sha256Hex } from "@accord/sdk";
import { BASE_PATH, withBase } from "./basePath";
import { PUBLIC_HOSTS } from "./publicHosts";

/** The contract refuses a longer URI (`ERR_TOO_LARGE`, contracts/agreement/src/evidence.rs). */
export const MAX_URI = 300;

export interface DeliveryEvidence { hash: string; uri: string }

/** A demo room's evidence: sha256 of the demo delivery document, and the app's URL for that document. */
export function demoEvidence(agreement: string, item: number, origin: string): DeliveryEvidence {
  return { hash: demoDelivery(agreement, item).hash, uri: `${origin}${withBase(demoDeliveryPath(agreement, item))}` };
}

/** sha256 of the deliverable's exact bytes, as 64 lowercase hex characters. */
export function fileEvidenceHash(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

/** This app's delivery routes (after its base path), which serve only the demo vendor's document. */
const APP_DELIVERY_PATH = /^(\/api)?\/deliveries\/[^/]+\/[^/]+\/?$/;

/**
 * True when `url` is this app's own delivery route: its host is the current origin's or one of the app's public hosts
 * (PUBLIC_HOSTS), and its path, with or without the base path, is `/deliveries/<agreement>/<item>` or
 * `/api/deliveries/<agreement>/<item>`.
 */
function isAppDeliveryUrl(url: URL, appOrigin: string): boolean {
  const host = url.host.toLowerCase();
  if (host !== new URL(appOrigin).host.toLowerCase() && !PUBLIC_HOSTS.includes(host)) return false;
  const p = url.pathname;
  const path = BASE_PATH && (p === BASE_PATH || p.startsWith(BASE_PATH + "/")) ? p.slice(BASE_PATH.length) : p;
  return APP_DELIVERY_PATH.test(path);
}

/** Why a URI cannot be submitted, or null: an http(s) URL of at most MAX_URI characters, not this app's delivery route. */
export function uriProblem(uri: string, appOrigin: string): string | null {
  const u = uri.trim();
  if (!u) return "Give the URI where the buyer can fetch the file.";
  if (u.length > MAX_URI) return `The URI is longer than ${MAX_URI} characters, which the contract refuses.`;
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return "The URI is not a URL.";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "The URI must start with https:// or http://.";
  if (isAppDeliveryUrl(parsed, appOrigin)) return "Give the address where the buyer can fetch this file; this app does not host vendor files.";
  return null;
}
