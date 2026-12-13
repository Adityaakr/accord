/// <reference types="vitest/config" />
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

/* /verify checks a dropped receipt with @accord/sdk's own verifier, compiled from its source in platform/ (the site's
   npm workspace does not install the platform's pnpm workspace). The verifier imports only @noble/curves,
   @noble/hashes and canonicalize, which this package lists at the SDK's versions. */
const RECEIPT_VERIFIER = decodeURIComponent(new URL("../../platform/packages/sdk/src/receipt.ts", import.meta.url).pathname)
/* /blackbox checks a recording (`accord.blackbox.v1`) with the SDK's own recording verifier, browser-safe the same way */
const RECORDING_VERIFIER = decodeURIComponent(new URL("../../platform/packages/sdk/src/blackbox.ts", import.meta.url).pathname)

const APP_ORIGIN = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.APP_ORIGIN

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@accord/sdk/receipt": RECEIPT_VERIFIER, "@accord/sdk/blackbox": RECORDING_VERIFIER } },
  /* APP_ORIGIN (as for scripts/serve.mjs): `npm run dev` forwards /app to that app, so pages that read it work locally */
  server: { port: 5173, fs: { allow: ["../.."] }, proxy: APP_ORIGIN ? { "/app": { target: APP_ORIGIN, changeOrigin: true } } : undefined },
  test: { include: ["test/**/*.test.ts"] },
})
