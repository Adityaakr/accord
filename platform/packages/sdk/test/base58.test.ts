// The receipt verifier's own base58 (src/base58.ts) gives near-api-js's answers, and the verifier's import graph stays
// free of near-api-js and Node built-ins, so the website can check a receipt in the browser (apps/web /verify).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { baseDecode, baseEncode } from "near-api-js";
import { base58Decode, base58Encode } from "../src/base58.js";

describe("base58", () => {
  it("matches near-api-js on hashes, keys and leading zeros", () => {
    const samples: Uint8Array[] = [new Uint8Array(0), Uint8Array.of(0), Uint8Array.of(0, 0, 1), Uint8Array.of(255, 0, 255)];
    let seed = 7;
    for (let n = 0; n < 200; n++) {
      const len = n % 70;
      const b = new Uint8Array(len);
      for (let i = 0; i < len; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; b[i] = n % 5 === 0 && i < 3 ? 0 : seed & 0xff; }
      samples.push(b);
    }
    for (const b of samples) {
      const text = baseEncode(b);
      expect(base58Encode(b)).toBe(text);
      expect([...base58Decode(text)]).toEqual([...baseDecode(text)]);
    }
    expect(base58Encode(base58Decode("8b8FC1HeiHCTJcUaga87zWuNCg6LTgYGYDzRptdHh2H3"))).toBe("8b8FC1HeiHCTJcUaga87zWuNCg6LTgYGYDzRptdHh2H3");
  });

  it("refuses characters outside the alphabet", () => {
    for (const bad of ["0", "O", "I", "l", "ab+c", "é"]) expect(() => base58Decode(bad)).toThrow(/not base58/);
  });

  it("keeps the receipt verifier's imports browser-safe", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      for (const m of src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)) {
        const [, typeOnly, spec] = m;
        if (typeOnly) continue;
        if (spec!.startsWith("./")) visit(spec!.slice(2).replace(/\.js$/, ".ts"));
        else expect(spec, `${file} imports ${spec}`).toMatch(/^(@noble\/(curves|hashes)\/|canonicalize$)/);
      }
    };
    visit("receipt.ts");
    expect([...seen].sort()).toEqual(["base58.ts", "bytes.ts", "eip191.ts", "hash.ts", "nearproof.ts", "receipt.ts"]);
  });
});
