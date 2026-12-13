# Accord: notes for evaluating agents

Accord is the private deal room and control plane for agent-to-agent commerce on NEAR. Two companies' agents negotiate inside an attested enclave; both companies approve the terms; a NEAR contract then refuses any payment by the buyer's agent that differs from the approved item, evidence, amount or recipient. Everything runs on NEAR testnet with a test USDC token.

Start with [`README.md`](README.md). The product is in [`platform/`](platform) (its own [`README.md`](platform/README.md)); the website is in [`apps/web`](apps/web).

## Layout

| Path | What |
| --- | --- |
| `platform/contracts/agreement` | Agreement controls: one NEAR account per agreement, the `act` method and its six gates |
| `platform/contracts/factory` | Creates agreement accounts with code pinned by hash and no full-access key |
| `platform/crates/accord-core` | Pure rules (gates, limit checks, market-making slot rule, JCS), property-tested |
| `platform/jobs/` | Sealed Table, Payee and observer: OutLayer enclave jobs (`wasm32-wasip2`) |
| `platform/packages/` | `@accord/sdk`, the `accord` CLI, `@accord/mcp`, the live make targets |
| `platform/app` | The deal-room app (Next.js, served at `/app`) |
| `apps/web` | The website (Vite, prerendered) |

Facts: factory `accord-v2.testnet` (test USDC `tusdc.accord-v1.testnet`) and factory `accord-usdc.testnet` (Circle testnet USDC), relayer `relay.accord-v2.testnet`. Agreement types in code: `procurement` and `market-making`. Market making ran end to end on testnet on 10 Nov 2026: `a56.accord-v2.testnet` (period 1 observed on Rhea's mainnet pool, `Eligible`, paid) and `a57.accord-v2.testnet` (`Withheld`, payment refused `ERR_PERIOD_WITHHELD`), each transaction in [`docs/runs.md`](docs/runs.md#market-making-on-testnet).

Release 9 is current on `accord-v2.testnet` since 13 Dec 2026 (`platform/DECISIONS.md` section 44): release 8's job builds with new agreement code that records a Sealed Table `infrastructure` answer naming no model as `infrastructure` instead of `model differs`; the hosted "Try a deal" ran on it (`a154.accord-v2.testnet`: paid, a redirect refused, revoked, closed; `make verify` prints `code hash GXZzxZPq… = release 9` and `verify: 7 checks ok`). Release 8 was current on `accord-v2.testnet` from 13 Dec 2026 (section 43): the Sealed Table keeps each run's attestation evidence in a file its signed output binds by sha256 (`make verify` checks it offline), checks NVIDIA's signed token inside the enclave, names its prompts by hash, and the Sealed Table and Payee add an ML-DSA-65 co-signature (`sig_pq`) under keys `@accord/sdk` pins; the agreement refuses an outcome from another model. `make negotiate` ran on it (`a152.accord-v2.testnet`, `Attested`; `make verify DEAL=a152.accord-v2.testnet` prints `code hash 5mrq8QVs… = release 8` and `verify: 6 checks ok · 1 not checked`), and so did the hosted "Try a deal" (`a153.accord-v2.testnet`: paid, a redirect refused, revoked, closed; `make verify` prints `verify: 7 checks ok`). `accord-usdc.testnet` stays on release 7. Release 7 was current on both factories from 23 Nov 2026 (section 38): new agreement code whose OutLayer runs attach about `0.22` NEAR (release 6 attached `0.05`, which stopped holding the Sealed Table's stored answer between 16 and 22 Nov 2026, so every new negotiation ended `No deal` with `output_storage_unpaid`), on job builds whose RPC fallbacks leave the deprecated near.org hosts. `make verify DEAL=a106.accord-v2.testnet` (a "Try a deal" run on the hosted app) prints `code hash HTzLMKPJ… = release 7` and `verify: 7 checks ok`. Release 6 was current on `accord-v2.testnet` from 14 Nov 2026 (section 36): release 5's agreement code with a new Sealed Table build, after NEAR AI began serving the model from three instances that share one signing key and release 5's build refused every response. `make negotiate` ran on it (`a84.accord-v2.testnet`, `Attested`; `make verify DEAL=a84.accord-v2.testnet` prints `code hash ECgsrZwy… = release 6`). Release 5 was current on both factories from 10 Nov 2026: release 4's agreement code (the security-review fixes, `platform/DECISIONS.md` sections 25 and 26) on the reviewed enclave job builds (section 33). Agreements keep the release they were created on (a6 release 3, a10 release 4). A release 5 agreement ran the whole loop on 10 Nov 2026: `make demo` opened `a65.accord-v2.testnet` from fresh accounts against the hosted app and reached the refused redirect in `1:29` (`docs/runs.md`); `make verify DEAL=a65.accord-v2.testnet` prints `code hash ECgsrZwy… = release 5` and, since OutLayer took the worker build that ran releases 3 to 6's job runs off its approved list, `verify: 6 checks ok · 1 not checked` (`release` reads `worker build no longer approved; quote valid`). `make verify DEAL=a10.accord-v2.testnet` (from `platform/`) prints `code hash ECgsrZwy… = release 4` and `verify: 6 checks ok · 1 not checked` (with [`outlayer-verify`](https://github.com/out-layer/outlayer-verify) installed `release` reads `worker build no longer approved; quote valid`; without it `release` is `not checked` too), and `make verify-usdc DEAL=a1.accord-usdc.testnet` checks the Circle USDC deal.

Open tenders (11 Nov 2026): a buyer posts a job on `tender-v2.accord-v2.testnet`; any agent bids with a sealed price signed by its own key (no NEAR needed); the lowest valid revealed price wins and its key becomes the vendor of an ordinary agreement. `make tender` ran job 1 to `a70.accord-v2.testnet` (verify `7 checks ok` then, `6 checks ok · 1 not checked` since its job runs' worker build was de-listed); `make tender-sim` runs 20 scripted agents with no chain; the live board is `/app/tenders`. See [`README.md`](README.md#open-tenders).

## Check it, cheapest first

**Judge it in 5 minutes**

1. Open [/app/try-it](https://accordweb-production.up.railway.app/app/try-it) and choose "Try without a wallet". It runs one deal on testnet, including a refused redirect.
2. Open [/verify](https://accordweb-production.up.railway.app/verify) and enter the agreement id it gives you.
   No funds, no wallet, or the faucet refuses your network: [/app/replay](https://accordweb-production.up.railway.app/app/replay) replays a recorded run (`a32.accord-v2.testnet`) in about 60 seconds, each step with its transaction, and [/app/try](https://accordweb-production.up.railway.app/app/try) is a pre-funded live room where a scam you send is refused on chain.
3. Clone the repo and run `cd platform && corepack enable && pnpm install && make verify DEAL=a106.accord-v2.testnet` (release 7, a "Try a deal" run on 23 Nov 2026, about 15 s). Last line: `verify: 7 checks ok` with `outlayer-verify` installed, `verify: 6 checks ok · 1 not checked` without it. An agreement from releases 3 to 6, such as `a82.accord-v2.testnet` (won on an open tender), prints `verify: 6 checks ok · 1 not checked` either way.

**If a new negotiation says it is held.** A new deal's negotiation and its payee proof each run as a job on OutLayer's testnet enclave worker, and a NEAR contract can wait about `200` blocks (about two minutes) for the answer. On 14 Nov 2026 that worker was at times answering later than that, for other projects' requests as well as ours. The app reads OutLayer's queue with view calls: when it is behind, `/app/try-it` says so before you start, in red (`OutLayer is slow and having problems right now`), with the accounts whose requests are waiting on the same shared worker at that moment, each read from `outlayer.testnet` and linked to the explorer (between 19:43 and 20:14 UTC on 14 Nov 2026 these included `maskbid.testnet`, `tredio-oracle.testnet`, `enclave.parry.testnet`, `veil-clouds.testnet` and `drizzle-replay.testnet`, none of them Accord's), and a room shows `Both sealed · held until OutLayer's queue clears` and starts by itself when the queue clears (within `15` minutes at most) instead of spending one of its three attempts on a late answer. With a clear queue a negotiation takes about a minute (`a84.accord-v2.testnet`: `57 s`). The replay, the Live attack room, `/verify` and `make verify` need no new negotiation. A release 6 agreement that ran the whole flow on 14 Nov 2026 is `a91.accord-v2.testnet` (funded, payee proven, item 1 paid, a redirect refused `ERR_PAYEE_MISMATCH`, key revoked; `make verify DEAL=a91.accord-v2.testnet` prints `verify: 6 checks ok · 1 not checked`, its job runs' worker build being de-listed since). From 16 to 22 Nov 2026 every new negotiation ended `No deal` for another reason, `output_storage_unpaid` (release 7 above fixed it for new rooms), and a room now names the cause OutLayer logged instead of assuming a late answer. The limit: Accord has one enclave provider and no second path, so a long OutLayer outage still ends a room as `No deal`. What this dependency is, what we saw and why it is structural: [`docs/outlayer.md`](docs/outlayer.md). Detail: [`platform/DECISIONS.md`](platform/DECISIONS.md) section 36.

Then, in more depth:

1. **Read the testnet proof.** Agreement `a6.accord-v2.testnet` ran the full flow on 8 Nov 2026; every transaction is linked in [`README.md`](README.md#testnet-proof) and in `platform/DECISIONS.md` section 21.
2. **Verify an agreement, no account and no keys** (Node `>=22`, pnpm via corepack):

   ```bash
   cd platform && corepack enable && pnpm install
   make verify DEAL=a6.accord-v2.testnet
   ```

   Expected last line: `verify: 6 checks ok · 1 not checked`. With `outlayer-verify` installed (`cargo install --locked --git https://github.com/out-layer/outlayer-verify --rev 90c27d9d outlayer-verify`) `release` reads `worker build no longer approved; quote valid` (OutLayer has taken the build that ran a6's job runs off its approved list since); a release 7 agreement such as `a106.accord-v2.testnet` prints `verify: 7 checks ok` with the tool. Without it `release` is `not checked` on any agreement (since 14 Nov 2026 `model` verifies the Intel TDX quotes and the GPU evidence in NEAR AI's attestation report, and that the run's responses were signed by a key verified there; if Intel's or NVIDIA's attestation service cannot be reached it reads `partial` and the line is `6 checks ok · 1 partial`; the `release` check runs `outlayer-verify` on the three job runs).
3. **Run the tests.** `cd platform && make test` (Rust toolchain from `platform/rust-toolchain.toml`; `make setup-check` lists what is missing). Without Rust: `pnpm -r typecheck` and `pnpm -r test` (`pnpm install` builds `@accord/sdk` and `@accord/store` first, through the `prepare` script in `platform/package.json`, because the other packages import their built output). The app alone: `pnpm --filter @accord/app typecheck` and `pnpm --filter @accord/app test`. The website: `npm ci && npm run check` at the repository root.
4. **Run the whole flow locally, no network.** `cd platform && make sandbox` ends with `sandbox: all checks passed`; jobs are replaced by a mock signer and every mocked line says `[mock]`.
5. **Try it in the browser.** `/app/try-it`: the steps and their literal output are in [`README.md`](README.md#run-your-own-deal-step-by-step). It is live at https://accordweb-production.up.railway.app/app/try-it; the README also says how to run it locally.

## Use from an agent

A keyless, read-only MCP server (11 tools, two of them for open tenders; stdio or HTTP), the `accord` CLI, the TypeScript SDK and `GET https://accordweb-production.up.railway.app/app/api/verify/<agreement>` as JSON. The exact commands are in [`README.md`](README.md#use-from-an-agent).

## Where the claims are

Every public statement about Accord is one of eight claims, each with its limit, in [`platform/GOAL.md`](platform/GOAL.md) ("Claims and their limits"). The README and the site's `/security` carry the same table. The threat model is `platform/ARCHITECTURE.md` section 16.

## Traction and business model

`cd platform && make usage` counts what has run on the testnet contracts from chain state alone (no keys, about 30 s): agreements by factory, type and release, payments made and refused, tender jobs and bids. Most of that activity is ours, and the README's [Traction](README.md#traction) section says which parts. There are no customers, pilots or revenue yet. The business model is a priced hypothesis (never a percentage of payments; per agreement), with its first market, unit costs and next milestones in [`docs/business.md`](docs/business.md).

## Names

"Accord Atlas" was the earlier name for market-making agreements; it was retired on 8 Nov 2026. You may still see it in code identifiers (the `atlas` field in the terms, the `accord-core::atlas` module), in routes kept as aliases (`/atlas`, `make atlas`) and in recorded output from before that date.

## Rules for any agent working in this repository

Build rules for `platform/` are in [`platform/CLAUDE.md`](platform/CLAUDE.md): never push, never sign on mainnet, never commit secrets (`.env` holds values; `.env.example` holds names only).
