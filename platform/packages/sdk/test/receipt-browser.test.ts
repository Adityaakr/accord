// `@accord/sdk/receipt` is the browser entry point (apps/web /verify checks a dropped receipt with it): it must bundle for
// the browser with no Node built-ins and without near-api-js, and the bundle must verify the website's sample receipts in
// a context that has a browser's globals and none of Node's (no Buffer, process or require).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../src/receipt.ts", import.meta.url));
const sample = (file: string) => readFileSync(new URL(`../../../../apps/web/public/receipts/${file}`, import.meta.url), "utf8");

const noNearApiJs: Plugin = {
  name: "no-near-api-js",
  setup(b) {
    b.onResolve({ filter: /^near-api-js(\/|$)/ }, (a) => ({ errors: [{ text: `${a.importer} imports ${a.path}` }] }));
  },
};

async function bundle(): Promise<string> {
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "accordReceipt",
    write: false,
    logLevel: "silent",
    plugins: [noNearApiJs],
  });
  return out.outputFiles[0]!.text;
}

type Verify = (r: unknown) => { ok: boolean };

function load(code: string): { verifyReceipt: Verify } {
  const browser = { TextEncoder, TextDecoder, atob, btoa, crypto: globalThis.crypto, URL, console };
  return runInNewContext(`${code};accordReceipt`, browser);
}

describe("@accord/sdk/receipt in the browser", () => {
  it("bundles for the browser and verifies the website's sample receipts without Node's globals", async () => {
    const { verifyReceipt } = load(await bundle());
    for (const file of ["a13-revoke.receipt.json", "a6-negotiation.receipt.json"]) {
      const r = JSON.parse(sample(file));
      expect(verifyReceipt(r).ok, file).toBe(true);
      r.record.chain.block_height += 1;
      expect(verifyReceipt(r).ok, `${file} altered`).toBe(false);
    }
  }, 30_000);
});
