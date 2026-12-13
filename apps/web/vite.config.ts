/// <reference types="vitest/config" />
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

/* /verify checks a dropped receipt with @accord/sdk's own verifier, compiled from its source in platform/ (the site's
   npm workspace does not install the platform's pnpm workspace). The verifier imports only @noble/curves,
   @noble/hashes and canonicalize, which this package lists at the SDK's versions. */
const RECEIPT_VERIFIER = decodeURIComponent(new URL("../../platform/packages/sdk/src/receipt.ts", import.meta.url).pathname)

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@accord/sdk/receipt": RECEIPT_VERIFIER } },
  server: { port: 5173, fs: { allow: ["../.."] } },
  test: { include: ["test/**/*.test.ts"] },
})
