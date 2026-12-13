# What the app's server keeps

The deal-room app never sees a mandate in plaintext and has no route that accepts one. Mandates are sealed in the
party's browser (`@accord/sdk` `seal`) and sent with the party's own wallet transaction; the chain stores the
ciphertext and its commitment hash. `app/tests/no-mandate-routes.test.ts` fails if any API route reads a field named
or shaped like a mandate.

What the server stores (Postgres, `src/server/store.ts`):

| Table | What | Why |
| --- | --- | --- |
| `inbox_messages` | Messages typed into `/try`, a salted daily hash of the visitor (never the address), the agent's outcome | The demo agent reads its inbox from here |
| `preflight_approval_log` | A buyer's NEP-413 signature approving a warned recipient for its agent, with the key that signed it; append-only, a re-approval is a new row | The agent's preflight checks the signature again, and that the key is the buyer's, before `warn` becomes `allow` |
| `preflight_approvals` | The same, from before the key was kept: one row per recipient, no longer written | Still read, with `public_key: null` |
| `demo_vendors` | Recipient and authority pairs registered on the demo domain, for 24 hours | `/.well-known/accord.json` for `make demo` |
| `try_rooms` | The `/try` room's agreements and their status | The re-arm process |
| `heartbeats` | Keeper, agent and re-arm liveness | `/status` |
| `faucet_grants` | One row per account the faucet funded each UTC day, and one per account under its client IP (a salted sha256, never the address); up to `FAUCET_PER_IP_PER_DAY` (default 30) per IP a day | The faucet's limit survives a redeploy; `/status` counts today's |
| `faucet_days` | The faucet's NEAR balance at each UTC day's first check | The daily budget (`FAUCET_DAILY_BUDGET_NEAR`, default 25 NEAR of net outflow) survives a redeploy; `/status` shows today's use |
| `evidence_files` | Release 8 Sealed Table evidence files (`accord.evidence.v1`) by sha256: the exact bytes, the agreement, the run's `request_nonce`, the signing key and the size; write-once, accepted only with a signature by a release's Sealed Table key | `GET /api/evidence/<sha256>` serves them so a run's attestation checks can be run again; the run's signed output binds the sha256 |

Everything else on every page is read from the chain when the page is requested, with its source and age shown.
The routes under `/api/dev` exist only for the local sandbox (`make serve`) and answer 404 on any other network.
