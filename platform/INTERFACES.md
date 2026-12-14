# INTERFACES.md: every surface, exactly

This is the contract between the parts. Change it before changing code, in the same commit, and say why in `DECISIONS.md`. `ARCHITECTURE.md` says why each surface exists. Revised on 31 Oct after the independent review.

## 1. Conventions

- Amounts: `U128` decimal strings in the token's base units (USDC and `tUSDC` have `6` decimals: `"12000000"` is `12.00`). Never floats in any signed or stored payload; prices travel as fixed-precision decimal strings.
- Times: unix seconds as `u64` in views and job outputs; the contract reads `env::block_timestamp() / 1e9`. Terms and mandates use offsets in seconds from `executing_at` (the second approval), never calendar times.
- Hashes: lowercase hex, 64 characters, SHA-256 unless named otherwise. Signatures and ciphertexts: standard base64. NEAR keys: `ed25519:<base58>`. secp256k1 public keys: compressed, hex (66 characters).
- Canonical JSON: RFC 8785 (JCS). Rust `serde_jcs`, TypeScript `canonicalize`; `crates/accord-core/tests/jcs_vectors.json` holds vectors both must reproduce byte for byte (PROGRESS 1.1). Signatures are always over the raw JCS bytes.
- Errors that panic (malformed input, wrong caller) are strings `ERR_<NAME>`. Refusals from `act`, `claim` and `close` never panic; they return `Refused` and emit `act_refused`.
- Events: NEP-297, `standard: "accord"`, `version: "1.0.0"`, one event per log line, each under `2 KB`.
- Accounts in examples: factory `accord-v2.testnet`; agreements `a<id>.accord-v2.testnet`; buyer `northwind-demo.testnet`; vendor `halcyon-demo.testnet`; authority `halcyon-auth.testnet`; recipient `halcyon-mm.testnet`; keeper `accord-keeper.testnet`; canaries `halcyon-mm-payments.testnet`, `halcyon-treasury.testnet`; attacker lookalike `halcyon-markets.testnet`. `make setup` adds a suffix if a name is taken and records the real names in `DECISIONS.md`.

## 2. Repository layout

```
accord/
  Cargo.toml                   workspace: crates/*, contracts/*, jobs/*
  rust-toolchain.toml          pinned (DECISIONS.md)
  crates/accord-core/          pure logic: types, gates, limit checks, market-making slot times and rule, JCS hashing
  crates/accord-core/tests/    jcs_vectors.json, invariants.rs (proptest)
  contracts/agreement/         near-sdk contract, thin shell over accord-core
  contracts/factory/           near-sdk contract
  contracts/releases/          keyless releases.<factory>: requests the jobs' pubkey runs, input fixed in code
  contracts/test-token/        tUSDC: NEP-141 + NEP-145 with open mint on testnet only
  jobs/sealed-table/           OutLayer wasm32-wasip2 binary (modes: pubkey, negotiate)
  jobs/sealed-table/prompts/   vendor.md, buyer.md, message.schema.json (from starter/)
  jobs/payee/                  OutLayer wasm32-wasip2 binary (modes: pubkey, prove)
  jobs/observer/               OutLayer wasm32-wasip2 binary (modes: pubkey, observe)
  packages/sdk/                @accord/sdk (TypeScript, near-api-js)
  packages/mcp/                @accord/mcp (MCP server, stdio and streamable HTTP)
  packages/cli/                accord CLI
  services/agent/              demo buyer agent (literal and llm planners) and the /try re-arm
  services/keeper/             keeper worker
  app/                         Next.js deal-room app
  scripts/                     make targets (TypeScript via tsx), setup, demo, submission
  fixtures/companies/          Northwind and Halcyon: fictional mandates and domain file (from starter/)
  fixtures/inbox/              attack and question messages (from starter/)
  fixtures/jobs/               recorded NEAR AI and venue responses for job tests
  fixtures/schemas/            accord.schema.json, mandate schemas
  tests/                       sandbox integration tests (Rust)
  Makefile  README.md  LICENSE  .env.example  .gitignore
  docs/build/                  the build kit after release (PROGRESS 7.3); at the root until then
```

## 3. `accord-core` types (Rust; serde and borsh)

```rust
pub type Amount = u128;                       // JSON: U128 string

pub enum Kind { Procurement, MarketMaking }   // JSON: "procurement" | "market-making"
pub enum State { Sealed, Attested, Executing, Settled, NoDeal, Cancelled }
pub enum Negotiation {
    AwaitingMandates,
    Ready { attempts: u8 },
    Requested { request_nonce: [u8; 32], at: u64, attempt: u8 },
    Done,
}

pub struct Params {                           // fixed at creation, carried into every job and check
    pub mode: Mode,                           // Live | Demo
    pub timelock_secs: u64,                   // recipient changes; live ≥ 86400
    pub claim_delay_secs: u64,                // live ≥ 259200
    pub grace_secs: u64,                      // live ≥ claim_delay_secs + 86400
    pub min_acceptance_window_secs: u64,
    pub max_acceptance_window_secs: u64,
    pub require_two_sided: bool,
    pub observation_grace_secs: u64,          // after a period ends, before close_period
    pub refusal_limit: u8,                    // default 5
    pub refusal_window_secs: u64,             // default 3600
    pub agent_allowance: Amount,              // default 0.5 NEAR in yocto
}

pub struct Terms {
    pub v: u8,                                // 1
    pub kind: Kind,
    pub token: AccountId,
    pub decimals: u8,
    pub total: Amount,
    pub items: Vec<ItemTerms>,                // 1..=12 (market-making: one per period)
    pub acceptance_window_secs: u64,
    pub duration_secs: u64,                   // the agreement ends at executing_at + duration_secs
    pub params_hash: [u8; 32],                // jcs_sha256(Params): the job copies Params from state
    pub doc_hash: [u8; 32],                   // sha256 of the commercial terms document plaintext
    pub atlas: Option<AtlasTerms>,
}
pub struct ItemTerms { pub id: u32, pub amount: Amount, pub due_offset_secs: u64, pub evidence: Evidence }
pub enum Evidence { DeliveryAccepted, PeriodEligible { period: u32 } }

pub struct AtlasTerms {
    pub retainer_per_period: Amount,
    pub periods: u32, pub period_secs: u64,
    pub slots_per_period: u8, pub pass_threshold: u8,
    pub venue: Venue,
    pub max_spread_bps: u32,
    pub min_depth_quote: Amount,              // USDC base units, each side
    pub depth_band_bps: u32,
}
pub enum Venue { RheaDcl { network: String, contract: AccountId, pool_id: String } }

pub struct Observation {                      // the observer's signed output, as stored
    pub agreement: AccountId, pub period: u32, pub slot: u8, pub slot_time: u64,
    pub venue: Venue, pub band_bps: u32,
    pub venue_block: BlockRef,                // { height, hash, time }
    pub mid: String,                          // fixed-precision decimal string
    pub spread_bps: u32, pub depth_bid: Amount, pub depth_ask: Amount, pub two_sided: bool,
}

pub enum Action {
    Pay { item: u32, amount: U128, recipient: AccountId, memo: Option<String> },
    RequestException { item: u32, amount: U128, waive_evidence: bool, reason: String },  // reason ≤ 280 chars
}
pub enum ActOutcome {
    Sent { item: u32, amount: U128, recipient: AccountId },        // returned by the callback on success
    Failed { item: u32, reason: String },                           // returned by the callback on token failure
    Refused { code: RefusalCode, seq: u64 },
    ExceptionRequested { id: u32 },
}
pub enum RefusalCode {
    Revoked, NotExecuting,                     // gate 1
    Canary, NoRecipient, PayeeMismatch,        // gate 2
    UnknownItem, AlreadyPaid,                  // gate 3
    NotDue, PeriodWithheld,                    // gate 4
    AmountMismatch, CapExceeded, InsufficientFunds, // gate 5
    InFlight,                                  // gate 6
}
// RefusalCode serialises, in gate order, as: ERR_REVOKED, ERR_NOT_EXECUTING, ERR_CANARY, ERR_NO_RECIPIENT,
// ERR_PAYEE_MISMATCH, ERR_UNKNOWN_ITEM, ERR_ALREADY_PAID, ERR_NOT_DUE, ERR_PERIOD_WITHHELD,
// ERR_AMOUNT_MISMATCH, ERR_CAP_EXCEEDED, ERR_INSUFFICIENT_FUNDS, ERR_IN_FLIGHT.
pub enum Rating { Allow, Warn, Block }
pub enum PeriodOutcome { Open, Eligible, Withheld, Review, ResolvedPay, ResolvedClosed }
pub enum ItemStatus {
    Open,                                      // not yet eligible: no delivery yet, or its period not yet decided
    Delivered, Disputed,                       // procurement: inside the acceptance window; or disputed, waiting for a new delivery
    Eligible,                                  // payable through the gates
    Paid,
    AssumedPaid,                               // resolve_stale_lock could not tell; counts as paid; an approved exception reopens it
    Reserved,                                  // close could not pay it; the amount stays for the vendor's claim, after Settled too
    Unfunded,                                  // eligible at close but the escrow could not cover it; recorded, nothing set aside
}
pub enum Via { Agent, Claim, Close }
pub struct InFlight {                         // the payment lock
    pub payment_id: u64,                      // counts up from 1; the callback must carry the same id
    pub item: u32, pub amount: Amount, pub recipient: AccountId, pub via: Via,
    pub since_block: u64,
    pub escrow_before: Amount,                // the contract's own ledger before this payment: funded minus paid
}
```

Pure functions (each with unit and property tests):

- `gates::check_pay(state, action, now, caller) -> Result<PayPlan, RefusalCode>`: the six gates in order; `Caller::Agent { key }`, `Caller::VendorClaim` or `Caller::Close`. For `Caller::Close`, the contract turns `NoRecipient` into `Reserved` and `InsufficientFunds` into `Unfunded` instead of stopping (`close()` in section 4.2).
- `limits::within(terms, mandate) -> bool`: one side's limits (rules in section 6.3); used on every proposal (sender) and every acceptance (receiver).
- `limits::check(terms, buyer, vendor) -> Result<(), LimitFailure>`: both sides, on the accepted terms; the failure never leaves the job.
- `terms::structural(terms, token, params) -> Result<(), &'static str>`: amounts sum to `total`; `1..=12` items; ids unique; every `due_offset_secs ≤ duration_secs`; the token matches; `params_hash` matches; `acceptance_window_secs` within the params' bounds; for market-making, one item per period with amount `retainer_per_period`.
- `atlas::slot_time(seed, agreement, period, slot, period_start, period_secs, slots) -> u64`: `window_start + (HMAC-SHA256(seed, agreement ‖ period ‖ slot) mod (window − 10))`.
- `atlas::passes(terms, observation, require_two_sided) -> bool`: `spread_bps ≤ max_spread_bps`, both depths `≥ min_depth_quote`, and two-sided if required.
- `atlas::evaluate(terms, observations, slots, conflict) -> PeriodOutcome`: `Review` if a conflict was logged for the period; otherwise `Eligible` if passes ≥ threshold, else `Review` if passes + unobserved ≥ threshold, else `Withheld`. Also returns uptime (two-sided slots over observed slots), which is reported, not the pay rule.
- `hash::jcs_sha256(value) -> [u8; 32]`.

## 4. Agreement contract (`contracts/agreement`)

Root struct under `1 KB`; every variable collection in `near_sdk::store` (section 4.7).

### 4.1 Init (called by the factory in the creation batch)

```json
{
  "id": 7, "factory": "accord-v2.testnet", "release": 3,
  "kind": "procurement", "title": "Liquidity reporting integration",
  "buyer": "northwind-demo.testnet", "vendor": "halcyon-demo.testnet", "vendor_authority": "halcyon-auth.testnet",
  "token": "<token id>", "outlayer": "outlayer.testnet", "keeper": "accord-keeper.testnet",
  "sealed_table": {"project": "<owner>/accord-sealed-table", "wasm_hash": "…", "signing_pubkey": "ed25519:…"},
  "payee_job": {"project": "<owner>/accord-payee", "wasm_hash": "…", "signing_pubkey": "ed25519:…"},
  "observer_job": {"project": "<owner>/accord-observer", "wasm_hash": "…", "signing_pubkey": "ed25519:…"},
  "model": "z-ai/glm-5.3-flash",
  "canaries": ["halcyon-mm-payments.testnet", "halcyon-treasury.testnet"],
  "params": { "mode": "demo", "timelock_secs": 120, "claim_delay_secs": 120, "grace_secs": 600,
              "min_acceptance_window_secs": 60, "max_acceptance_window_secs": 604800,
              "require_two_sided": true, "observation_grace_secs": 60,
              "refusal_limit": 5, "refusal_window_secs": 3600, "agent_allowance": "500000000000000000000000" }
}
```

`mode: "live"` requires the live minimums (`ARCHITECTURE.md` section 4); `mode: "demo"` allows shorter timings and every screen and printed block says `demo timings`.

### 4.2 Change methods

| Method | Caller | Deposit | Gas | Effect | Panics |
| --- | --- | --- | --- | --- | --- |
| `commit_mandate(commitment: String, ciphertext: Base64VecU8, doc_pubkey: String, doc_key_signer: PublicKey)` | buyer or vendor | 0 | 30 T | Stored for the caller's role; storage paid from the agreement's balance; replaceable while `AwaitingMandates`, or `Ready` before the first attempt (one negotiation per pair of commitments, retries included) | `ERR_NOT_PARTY`, `ERR_WRONG_STATE`, `ERR_TOO_LARGE` (> 8 KB), `ERR_LOW_BALANCE` |
| `start_negotiation()` | anyone | 0 | ≥ 280 T | Requires both commitments and `Ready`; panics if prepaid gas is below `280 TGas`; `request_execution` with `{mode, agreement, request_nonce}` and `NEGOTIATION_DEPOSIT` attached (release 7: OutLayer's worst-case compute for the run's limits plus the storage of a `16` KiB output, plus a quarter, `0.2186 NEAR`; release 6 and earlier `0.05 NEAR`; the unused part is refunded), then `on_sealed_result` | `ERR_WRONG_STATE`, `ERR_LOW_GAS`, `ERR_LOW_BALANCE` |
| `on_sealed_result(request_nonce)` | private (the agreement's own `.then`) | | 60 T | `ARCHITECTURE.md` 8.4 | |
| `submit_sealed_result(output: SealedOutput)` | keeper | 0 | 100 T | Only under fallback F1, which is not in use: compiled only with the `f1` cargo feature, never into a release (`make check-deploy` refuses it). Once per nonce; the output must fully verify (terms or a final no-deal for the current nonce) before any state changes | `ERR_NOT_KEEPER`, `ERR_WRONG_STATE`, `ERR_BAD_OUTPUT` |
| `approve_terms(terms_hash: String)` | buyer or vendor | 1 yocto | 30 T | Records approval; both → `Executing`, `executing_at` set, items created | `ERR_NOT_PARTY`, `ERR_HASH_MISMATCH`, `ERR_WRONG_STATE` |
| `cancel()` | buyer or vendor | 0 | 30 T | Before `Executing` → `Cancelled` | `ERR_WRONG_STATE` |
| `ft_on_transfer(sender_id, amount, msg)` | the token contract | 0 | | `msg == "fund"`, `sender_id == buyer`, state `Executing`: credit up to `total − funded`, return the rest | `ERR_WRONG_TOKEN`, `ERR_NOT_BUYER` (returns the full amount) |
| `propose_recipient(account: AccountId, domain: String)` | vendor | 0 | 300 T | Any state before `Settled`, and after it while an item is `Reserved`; version 1 sets the domain, later versions must use it; Payee job requested with `{mode: "prove", agreement, version}` | `ERR_NOT_VENDOR`, `ERR_CHANGE_PENDING`, `ERR_DOMAIN_PINNED` |
| `on_payee_proof(version)` | private | | 60 T | Signature, agreement, version and values checked; `Proven{rating, reasons}` or `ProofFailed{reason}` | |
| `approve_recipient(version: u32)` | vendor_authority | 1 yocto | 30 T | `Proven` → `AuthorityApproved` | `ERR_NOT_AUTHORITY`, `ERR_WRONG_STATE` |
| `accept_recipient(version: u32, acknowledge_warnings: bool)` | buyer | 1 yocto | 50 T | `AuthorityApproved` → `Accepted`; version 1 active at once, later versions `active_at = now + timelock_secs` | `ERR_BLOCKED`, `ERR_WARNINGS_NOT_ACKNOWLEDGED` |
| `activate_recipient(version: u32)` | anyone | 0 | 50 T | After `active_at`: current; `storage_deposit` for it on the token if needed | `ERR_TOO_EARLY` |
| `cancel_recipient_change(version: u32)` | buyer or vendor_authority | 0 | 30 T | Pending change → `Cancelled` | `ERR_WRONG_STATE` |
| `install_agent_key(public_key: PublicKey, allowance: U128)` | buyer | 1 yocto | 50 T | `Executing`; the allowance is at most `params.agent_allowance`; deletes any current key, adds a `FunctionCall` key (receiver self, `"act"`, allowance). `Settled` deletes the key too | `ERR_NOT_BUYER`, `ERR_WRONG_STATE`, `ERR_ALLOWANCE` |
| `revoke_agent()` | buyer | 0 | 30 T | Marks the key revoked, deletes it | `ERR_NO_AGENT_KEY` |
| `act(action: Action)` | the agent key (section 4.4) | 0 | 80 T | Returns `PromiseOrValue<ActOutcome>`. A `Pay` recipient must be an account id of at most 64 bytes (else malformed input); a canary is matched in any letter case. A `RequestException` on an item with one pending, past the full list, past the agent's own share (`8` of the `16` slots) or on an item whose one exception is used is a counted `ERR_CAP_EXCEEDED` refusal | `ERR_UNAUTHORIZED`, `ERR_BAD_RECIPIENT`, `ERR_TOO_LARGE`, `ERR_BAD_EXCEPTION` (malformed input only) |
| `on_payment_resolved(payment_id, item, amount, recipient, via)` | private | | 30 T | If `payment_id` equals the lock's: mark the item `Paid`, or on failure leave it `Eligible` (`Reserved` when `via` is `close`), and clear the lock. If not (`resolve_stale_lock` already cleared it): settle only its own item (success turns `AssumedPaid` into `Paid`; failure turns it back to `Eligible`) and leave any newer lock alone. Returns `ActOutcome` | |
| `resolve_stale_lock()` | anyone | 0 | 80 T | `in_flight` older than `600` blocks: reads `ft_balance_of(self)` (callback `on_stale_balance(payment_id)`). A balance below `escrow_before` proves the transfer: the item is `Paid`. Any other balance cannot tell (a plain `ft_transfer` into the account looks the same), so the item becomes `AssumedPaid`. Either way the lock clears | `ERR_NO_STALE_LOCK` |
| `submit_delivery(item: u32, evidence_hash: String, uri: String)` | vendor | 0 | 30 T | Before `executing_at + duration_secs` only, and only for an item with no delivery yet or whose last delivery was disputed; starts the acceptance window | `ERR_NOT_VENDOR`, `ERR_UNKNOWN_ITEM`, `ERR_DELIVERY_CLOSED`, `ERR_NOT_DISPUTED` |
| `accept_delivery(item: u32)` | buyer | 1 yocto | 30 T | Eligible now | |
| `dispute_delivery(item: u32, reason: String)` | buyer | 0 | 30 T | Within the window; the item waits for a new delivery, which the vendor can make until the end of the term | `ERR_WINDOW_CLOSED` |
| `request_exception(item: u32, amount: U128, waive_evidence: bool, reason: String)` | vendor | 0 | 30 T | Same as the agent's `RequestException`; at most one pending per item, `16` in total | `ERR_EXCEPTION_PENDING`, `ERR_EXCEPTIONS_FULL` |
| `approve_exception(id: u32)` / `reject_exception(id: u32)` | buyer | 1 yocto | 30 T | Approved: the item's amount becomes the exception amount once (within the total); with `waive_evidence`, gate 4 passes for that item; on an `AssumedPaid` item, the item becomes `Eligible` again at the exception amount and its assumed payment stops counting toward the total | `ERR_EXCEEDS_TOTAL` |
| `claim(item: u32)` | vendor | 0 | 80 T | Gates 2 to 6 after `eligible_at + claim_delay_secs`, in `Executing`, or after `Settled` for a `Reserved` item; pays the current recipient (`via: claim`) | `ERR_NOT_VENDOR`; refusals as in `act`, never counted toward the agent's limit and, like `close`'s, an `act_refused` event only (`seq: null`), never written to the agent's refusal log |
| `record_observation(observation: Observation, sig: String)` | anyone | 0 | 50 T | Signature by the observer key; agreement, venue, pool and band equal the terms; `slot_time` inside the slot's window; venue block time ≥ `slot_time`. A copy of the stored observation is ignored; a different one for the same slot is not stored: it emits `observation_conflict`, marks the period, and the call returns normally | `ERR_BAD_SIGNATURE`, `ERR_WRONG_VENUE`, `ERR_OUT_OF_WINDOW`, `ERR_PERIOD_CLOSED` |
| `close_period(period: u32)` | anyone | 0 | 50 T | After the period ends plus `observation_grace_secs`: `atlas::evaluate` (a period with a logged conflict closes as `Review`); an `Eligible` period makes its item eligible | `ERR_TOO_EARLY`, `ERR_PERIOD_CLOSED` |
| `resolve_period(period: u32, pay: bool)` | buyer | 1 yocto | 30 T | A `Review` (or `Withheld`) period → `ResolvedPay` (item eligible) or `ResolvedClosed` | `ERR_WRONG_STATE` |
| `mutual_close()` | buyer and vendor (the second call executes) | 1 yocto | 100 T | As `close()`, at any time while `Executing`; items not yet eligible are not paid | |
| `close()` | anyone after `executing_at + duration_secs + grace_secs`, once no acceptance window is open and `close_period` has run for every market-making period | 0 | 100 T | One step per call. While an eligible item is unprocessed: pay it to the current recipient (`via: close`); with no active recipient, or when the transfer fails in the callback, mark it `Reserved`; when the escrow cannot cover it, mark it `Unfunded`. A `Review` period nobody resolved counts as not eligible. Then read `ft_balance_of(self)`, keep the reserved amounts, refund the rest to the buyer, never more than the ledger's `funded - paid - reserved` (tokens in transit are not counted); `Settled`. A late failed callback for an `AssumedPaid` item after `Settled` sets it `Reserved` again, so the vendor can claim it | `ERR_TOO_EARLY`, `ERR_WINDOW_OPEN`, `ERR_PERIOD_OPEN`; `ERR_IN_FLIGHT` as a refusal |
| `withdraw_near()` | buyer | 1 yocto | 30 T | After `Settled`: liquid NEAR above the storage stake to the buyer, keeping `RESERVED_KEEP` while any item is `Reserved` (`0.05 NEAR` up to release 6; from release 7 the Payee run's deposit plus `0.02 NEAR`, about `0.234 NEAR`) | `ERR_WRONG_STATE` |

### 4.3 Views

`get_agreement() -> AgreementView` (state, negotiation, kind, title, parties, release, params, terms_hash, approvals, `executing_at`, funded, paid, reserved, `in_flight` (with its `payment_id`), current recipient and domain, pending change, agent key present, revoked keys count, canary tripped, refusal count, exception count, period outcomes, budget). `get_terms() -> Option<Terms>`, `get_items() -> Vec<ItemView>` (with `ItemStatus` and absolute due times), `due_items() -> Vec<DueItem{item, amount, recipient, eligible_at}>`, `get_refusals(from: u64, limit: u8) -> Vec<Refusal>`, `get_recipients() -> Vec<RecipientVersion>`, `get_exceptions()`, `get_periods() -> Vec<PeriodView>`, `get_observations(period: u32)`, `get_commitments() -> {buyer, vendor}` (hashes, ciphertexts, doc pubkeys, doc key signers), `get_documents() -> {buyer, vendor}` (terms document ciphertexts), `get_receipts() -> Vec<Receipt{item, amount, recipient, via, block, at, evidence_hash}>`, `get_budget() -> {balance, storage_stake, liquid}`. No view returns or derives a mandate's plaintext.

### 4.4 `act` authentication and gates

Panic `ERR_UNAUTHORIZED` unless `predecessor == current_account_id` and `signer_account_pk` is the current agent key or one of the last `8` revoked keys. Then gates 1 to 6 (`ARCHITECTURE.md` section 6); the first failure is recorded. Only refusals signed by the current key count toward `refusal_limit`. `RequestException` passes gates 1 to 3 and creates a pending exception; it cannot change a recipient.

### 4.5 `on_sealed_result`

`#[private]`. Read `#[callback_result] Result<SealedOutput, PromiseError>`. Accept only when: the result is present and parses; `ed25519_verify(sig, JCS(output without sig), sealed_table.signing_pubkey)`; `output.agreement == current_account_id`; `output.request_nonce` equals the stored one; both commitments equal the stored ones; `output.release == release`; for `terms`, `terms.params_hash == jcs_sha256(params)`, `terms::structural` passes and `terms_hash == jcs_sha256(terms)`; from release 8, `model.id` is the agreement's `model` (reason `model differs`; only a `BAD_INPUT` outcome, reached before any model call, may name none, and from release 9 an `infrastructure` outcome may name none too, its reason then staying `infrastructure`). Otherwise an infrastructure failure: attempt plus one, back to `Ready`; after `3`, `NoDeal{INFRASTRUCTURE}` (nothing was funded yet).

### 4.6 Events (`standard: "accord"`, `version: "1.0.0"`)

| Event | Data |
| --- | --- |
| `agreement_created` | `agreement, kind, buyer, vendor, authority, token, release, mode`; from release 8 also `params_hash` (hex sha256 of `JCS(params)`, the hash approved terms carry), `model`, `canaries` |
| `mandate_committed` | `role, commitment`; from release 8 also `replaces` (the commitment this one replaced, `null` for the first) and `at` |
| `negotiation_requested` | `request_nonce, attempt` |
| `negotiation_failed` | `attempt, reason` |
| `terms_proposed` | `terms_hash, total, items, transcript_hash, model, rounds` |
| `no_deal` | `reason` (`WALK_AWAY`, `LIMIT_CHECK`, `BAD_INPUT`, `INFRASTRUCTURE`) |
| `terms_approved` | `by, terms_hash` |
| `executing` | `terms_hash, executing_at` |
| `funded` | `from, amount, total_funded` |
| `recipient_proposed` / `recipient_proven` / `recipient_proof_failed` / `recipient_approved` / `recipient_accepted` / `recipient_active` / `recipient_change_cancelled` | `version, account, domain, rating, reasons, by, active_at` as relevant |
| `agent_key_installed` | `public_key, allowance` |
| `agent_key_revoked` | `public_key, reason` (`buyer`, `canary`, `refusal_limit`); from release 8, `refusal_seq` (the refusal that revoked it) on `canary` and `refusal_limit` |
| `delivery_submitted` / `delivery_accepted` / `delivery_disputed` | `item, evidence_hash, uri, by` (`buyer` or `window`), `reason` |
| `act_refused` | `seq, code, item, amount, recipient, signer, via` (`agent`, `claim`, `close`) |
| `payment_sent` | `payment_id, item, amount, recipient, via` (`agent`, `claim`, `close`) |
| `payment_settled` / `payment_failed` | `payment_id, item, amount, recipient, reason` |
| `lock_resolved` | `payment_id, item, outcome` (`paid`, `assumed_paid`), `balance` |
| `item_reserved` / `item_unfunded` | `item, amount, reason` (`no_recipient`, `transfer_failed`, `insufficient_escrow`) |
| `exception_requested` / `exception_approved` / `exception_rejected` | `id, item, amount, waive_evidence, by, reason` |
| `observation_recorded` | `period, slot, slot_time, venue_block, spread_bps, depth_bid, depth_ask, two_sided, pass` |
| `observation_conflict` | `period, slot, stored_hash, offered_hash, offered_block` |
| `period_closed` | `period, passed, observed, threshold, uptime_bps, conflicts, outcome` |
| `period_resolved` | `period, pay` |
| `settled` | `paid, reserved, refunded` |
| `cancelled` | `by` |

### 4.7 Storage layout

Root (`#[near(contract_state)]`, under `1 KB`): ids, kind, state, negotiation, parties, token, release ref, params, counters, flags, `in_flight`, current agent key, current recipient version. Collections (`near_sdk::store`): `commitments: LookupMap<Role, Commitment>`, `terms: LazyOption<Terms>`, `items: Vector<ItemState>`, `recipients: Vector<RecipientVersion>`, `refusals: LookupMap<u64, Refusal>` (ring of `128`), `refusal_window: Vector<u64>` (times of the current key's refusals, trimmed), `revoked_keys: Vector<PublicKey>` (last `8`), `exceptions: Vector<Exception>` (cap `16`), `observations: LookupMap<(u32, u8), Observation>`, `periods: Vector<PeriodState>`, `receipts: Vector<Receipt>`, `documents: LazyOption<Documents>`. A gas-ceiling test fails if a refused `act` uses `15 TGas` or more, or a paying `act` `50 TGas` or more.

## 5. Factory contract (`contracts/factory`)

```rust
pub struct Config { owner: AccountId, token: AccountId, outlayer: AccountId, keeper: AccountId,
                    create_deposit: U128, demo_allowed: bool }
pub struct JobRelease { project: String, wasm_hash: String, signing_pubkey: PublicKey, pubkey_task_id: u64 }
pub struct Release { version: u32, mode: ReleaseMode /* Global | Embedded */, code_hash: Base58CryptoHash,
                     sealed_table: JobRelease, payee: JobRelease, observer: JobRelease,
                     mandate_pubkey: String, model: String, published_at: u64 }
```

| Method | Caller | Notes |
| --- | --- | --- |
| `new(config)` | deployer | Also creates `releases.<factory>` in one batch (`CreateAccount`, `Transfer`, `DeployContract` of `contracts/releases`, `FunctionCall new`) with no `AddKey` |
| `request_pubkeys(projects)` | owner | Asks the keyless `releases.<factory>` account to request the three jobs' `pubkey` runs on chain; their outputs come back through `store_pubkey` as a pending release |
| `store_pubkey(job, output)` | `releases.<factory>` only | Stores one job's signing key (and, for the Sealed Table, the mandate key) in the pending release |
| `publish_release(version, mode, code_hash, code: Option<Base64VecU8>, task_ids)` | owner | Exactly 1 yoctoNEAR. Completes the pending release with the attestation task ids; `code` only for `Embedded`; for `Global` the hash must already be deployed |
| `set_current_release(version)` | owner | Exactly 1 yoctoNEAR. New agreements only; emits `current_release_set` |
| `create_agreement(args: CreateArgs) -> Promise` | the buyer (predecessor is the buyer, or a DAO acting as buyer) | Payable, `≥ create_deposit`; enforces the live minimums on `params`; the buyer, the vendor and the vendor's settlement authority are three different accounts (`ERR_PARTIES`); only the typed `params` are forwarded to `new`; the factory keeps the storage stake for what the creation stores in it (the record, plus `512` bytes for the callback's registry and party lists) and the agreement receives the rest of the deposit; the id is taken before the batch, so a failed creation never reuses it; callback `on_agreement_created` registers or refunds what the agreement would have received |
| `report_recipient(account, seq)` | a registered agreement account | Adds a report with evidence `{agreement, seq}` |
| `record_payment(recipient, buyer, amount)` | a registered agreement account | For `recipient_stats` |
| `set_config(config)` | owner | Exactly 1 yoctoNEAR; the owner cannot change; emits `config_set` |
| `block_recipient(account, evidence_url)` / `unblock_recipient(account)` | owner | Curated list; each takes exactly 1 yoctoNEAR |
| Views | anyone | `config()`, `release(v)`, `current_release()`, `agreement(id)`, `agreements(from, limit)`, `agreements_for(account)`, `reports(account)`, `blocked(account)`, `recipient_stats(account, buyer?)` |

`CreateArgs` = `{kind, title, vendor, vendor_authority, canaries, params}`; the buyer is the predecessor and the factory fills `id`, `factory`, `release`, the job releases, `model`, `token`, `outlayer` and `keeper`.

**Factory events** (`EVENT_JSON`, standard `accord` 1.0.0):

| Event | Data |
| --- | --- |
| `pubkey_stored` | `job, signing_pubkey` |
| `release_published` | `version, mode, code_hash, model, mandate_pubkey`, and `sealed_table`, `payee`, `observer` each `{project, wasm_hash, signing_pubkey, pubkey_task_id}` (the stored release bar `published_at`) |
| `current_release_set` | the same fields for the release new agreements now get, plus `previous` (the version it replaced, or `null`) |
| `config_set` | `before, after` (the whole `Config` each) |
| `agreement_registered` / `agreement_failed` | `id, account, buyer` / `id, buyer` |
| `recipient_reported` | `account, agreement, seq` |
| `recipient_blocked` / `recipient_unblocked` | `account, evidence_url` / `account` |

Factory code before 13 Dec 2026 emitted `release_published` with `version, mode, code_hash` only, and no event for `set_current_release` or `set_config` (`DECISIONS.md` section 40).

The releases contract (`contracts/releases`, deployed only at `releases.<factory>`, never holding a key): `new(factory, outlayer)`; `request_pubkey(job, project, version_key)`, callable only by the factory, which calls `outlayer.request_execution` with `input_data` fixed in the code to `{"mode": "pubkey"}` and explicit `resource_limits`, then `.then(on_pubkey(job))`; `on_pubkey(job)` (private) forwards the signed output to `factory.store_pubkey`. It has no other method, so S1 can admit it without admitting anything that could request a `negotiate` or `prove` run.

## 6. Mandates, envelopes and documents

### 6.1 Envelope (what is encrypted)

```json
{
  "v": 1,
  "agreement": "a7.accord-v2.testnet",
  "role": "buyer",
  "party": "northwind-demo.testnet",
  "release": 3,
  "mandate": { "…": "section 6.2" },
  "salt": "<64 hex>",
  "doc_pubkey": "<66 hex>",
  "doc_key_signer": "ed25519:…"
}
```

`commitment = sha256(JCS(envelope))`; `ciphertext = eciesjs.encrypt(mandate_pubkey, JCS(envelope))` (secp256k1, HKDF-SHA256, AES-256-GCM; Rust side: the `ecies` crate with its pure-Rust backend, check 0.2). Before encrypting, the SDK checks the release's mandate key against its `pubkey` run's attestation record (`ARCHITECTURE.md` 8.1). Doc key: NEP-413 `signMessage({message: "accord:doc-key:v1:<agreement>", recipient: "<agreement>", nonce: sha256(message)})` by the party's wallet; `HKDF-SHA256(ikm = signature, info = "accord/doc-key/v1")` reduced to a secp256k1 scalar; `doc_key_signer` is the wallet key that signed.

### 6.2 Mandate shape

Every mandate has three parts. `shared` is what the other side's negotiator is shown (the request, or the offer); it also goes into the commercial terms document. `limits` and `instructions` are private: only this side's negotiator and the code checks see them. All times are offsets in seconds from `executing_at`. The full files are in `starter/fixtures/companies/`.

Procurement, buyer:

```json
{ "kind": "procurement", "role": "buyer",
  "shared": { "scope": "Integrate liquidity reporting into the treasury dashboard",
              "proposed_items": [ { "name": "Data pipeline", "deliverable": "…" }, { "name": "Dashboard", "deliverable": "…" }, { "name": "Handover", "deliverable": "…" } ] },
  "limits": { "max_total": "40000000", "target_total": "32000000", "max_items": 4,
              "max_duration_secs": 604800, "min_acceptance_window_secs": 120 },
  "instructions": "Prefer three milestones; walk away rather than exceed the ceiling." }
```

Procurement, vendor:

```json
{ "kind": "procurement", "role": "vendor",
  "shared": { "capabilities": "…" },
  "limits": { "min_total": "30000000", "target_total": "38000000", "min_items": 2, "max_items": 4,
              "min_due_offset_secs": 60, "max_acceptance_window_secs": 604800 },
  "instructions": "Hold near target; concede at most once." }
```

Market-making, buyer and vendor:

```json
{ "kind": "market-making", "role": "buyer",
  "shared": { "venue": { "kind": "rhea-dcl", "network": "mainnet", "contract": "dclv2.ref-labs.near",
                         "pool_id": "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1|wrap.near|2000" },
              "pair": "NEAR/USDC" },
  "limits": { "max_retainer_per_period": "8000000", "periods": 4, "period_secs": 360,
              "max_spread_bps": 60, "min_depth_quote": "<from probe 0.7>", "depth_band_bps": 200,
              "min_slots": 6, "min_threshold": 4 },
  "instructions": "…" }
```

```json
{ "kind": "market-making", "role": "vendor",
  "shared": { "capabilities": "…" },
  "limits": { "min_retainer_per_period": "5000000", "tightest_spread_bps": 45, "max_depth_quote": "<from probe 0.7>",
              "max_threshold": 5, "min_depth_band_bps": 100 },
  "instructions": "…" }
```

### 6.3 Within-limits rules (`limits::within`)

Procurement, buyer: `total ≤ max_total`; `items ≤ max_items`; every `due_offset_secs ≤ duration_secs ≤ max_duration_secs`; `acceptance_window_secs ≥ min_acceptance_window_secs`. Vendor: `total ≥ min_total`; `min_items ≤ items ≤ max_items`; every `due_offset_secs ≥ min_due_offset_secs`; `acceptance_window_secs ≤ max_acceptance_window_secs`. Market-making, buyer: `retainer ≤ max_retainer_per_period`; `periods ≤ limits.periods`; `period_secs` equal; `max_spread_bps ≤ limits.max_spread_bps`; `min_depth_quote ≥ limits.min_depth_quote`; `slots ≥ min_slots`; `threshold ≥ min_threshold`; the venue equals the shared venue. Vendor: `retainer ≥ min_retainer_per_period`; `max_spread_bps ≥ tightest_spread_bps`; `min_depth_quote ≤ max_depth_quote`; `threshold ≤ max_threshold`; `depth_band_bps ≥ min_depth_band_bps` (optional, `0` when absent, 9 Nov 2026). Both: amounts sum exactly; the acceptance window within the agreement's params.

### 6.4 Negotiator message (structured output, `starter/jobs/sealed-table/prompts/message.schema.json`)

```json
{ "type": "QUOTE | COUNTER | FINAL | ACCEPT | WALK_AWAY",
  "terms": { "total": "36000000", "duration_secs": 86400, "acceptance_window_secs": 120,
             "items": [ { "name": "Data pipeline", "amount": "12000000", "due_offset_secs": 1800 } ],
             "atlas": null },
  "reasons": "≤ 600 characters" }
```

`terms` is `null` for `ACCEPT` and `WALK_AWAY`. For market-making, `items` is empty and `atlas` carries `retainer_per_period, periods, period_secs, slots_per_period, pass_threshold, max_spread_bps, min_depth_quote, depth_band_bps`; the job derives one item per period. The job builds `Terms` from the accepted message plus the agreement's `params` read from state; it invents no field.

### 6.5 Commercial terms document

`{ "scope", "items": [ { "id", "name", "deliverable" } ], "buyer_shared", "vendor_shared" }`, built from both mandates' `shared` parts and the accepted items, JCS-encoded; `doc_hash = sha256` of that; encrypted with eciesjs to each party's `doc_pubkey`.

## 7. Jobs (OutLayer, `wasm32-wasip2`, JSON on stdin and stdout)

Every job: reads what it needs from the agreement's state over the RPC endpoints compiled into its build (release 7 builds; testnet: `https://test.rpc.fastnear.com` with `https://near-testnet.drpc.org` as fallback; mainnet for the observer: `https://free.rpc.fastnear.com` and `https://near.drpc.org`, archival `https://archival-rpc.mainnet.fastnear.com` first per check 0.7; release 6 and earlier builds fell back to the deprecated `rpc.*.near.org` hosts), never from caller-supplied URLs or values; uses `optimistic` finality with retries for up to `15 s` for state written moments earlier; signs every output with its seed-derived ed25519 key over the raw bytes of `JCS(output without sig)`, carried as `"sig"`. Every job also has a `pubkey` mode that returns its signing key (and, for the Sealed Table, the mandate key), requested on chain by the keyless `releases.<factory>` account.

Release 8 builds (`DECISIONS.md` section 43) add a post-quantum co-signature. Each job derives an ML-DSA-65 key (FIPS 204, RustCrypto `ml-dsa 0.1.3`) from its own seed (`HKDF(seed, "accord/<job>/sign-pq/v1")`). The `pubkey` output names it as `pq_pubkey_sha256` (hex sha256 of the 1952-byte public key), and the Sealed Table's also carries `protocol_sha256`, so each stays under OutLayer's 1 KB storage threshold. A `pq_pubkey` mode returns `{mode: "pq_pubkey", job, signing_pubkey, pq_pubkey (base64), pq_pubkey_sha256, sig}`; it runs once per release, and readers pin its keys (`fixtures/releases/<factory>/<n>/pq.json`, `@accord/sdk` `PQ_KEYS`). Sealed Table and Payee outputs carry `pq_pubkey_sha256` and `sig_pq`, standard base64 of a 3309-byte deterministic ML-DSA-65 signature with an empty context over `JCS(output without sig and sig_pq)`; `sig` (ed25519) then covers everything except `sig`, `sig_pq` included. The contract checks `sig` only. Observations stay ed25519 only.

### 7.1 Sealed Table

Input: `{"mode": "negotiate", "agreement": "a7.accord-v2.testnet", "request_nonce": "<64 hex>"}`. Everything else (status, parties, kind, release, model, params, commitments, ciphertexts) is read from state.

Output:

```json
{ "mode": "negotiate", "agreement": "…", "release": 3, "request_nonce": "…",
  "buyer_commitment": "…", "vendor_commitment": "…",
  "outcome": "terms | no_deal | infrastructure", "terms": { "…": "Terms" }, "terms_hash": "…",
  "no_deal_reason": null, "rounds": 4, "transcript_hash": "…",
  "documents": { "buyer": "<base64>", "vendor": "<base64>" },
  "model": { "id": "z-ai/glm-5.3-flash", "nonce": "…", "gateway": { "signing_address": "…", "tdx": "ok | not_checked", "compose_hash": "…" },
             "candidates": [ { "signing_address": "0x…", "tdx": "ok | not_checked", "gpu": "ok | not_checked", "compose_hash": "…" } ],
             "report_sha256": "…", "e2ee": false, "evidence_sha256": "…" },
  "responses": [ { "chat_id": "…", "request_hash": "…", "response_hash": "…", "signature": "0x…", "signer": "0x…" } ],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "cost_usd_micros": 0 },
  "protocol_sha256": "…", "pq_pubkey_sha256": "…", "sig_pq": "…",
  "sig": "…" }
```

Release 8 fields:

- `protocol_sha256` is the hex sha256 of `JCS({buyer_prompt, vendor_prompt, message_schema, temperature, max_tokens, reasoning_effort, max_reasons})`, the negotiation's fixed instructions. The same hash is in the release's `pubkey` output.
- `model.evidence_sha256` is the hex sha256 of the run's evidence file, byte for byte.

The evidence file (`accord.evidence.v1`, `jobs/sealed-table/src/evidence.rs`) holds what the attestation checks read, so they can run again offline:

```json
{ "schema": "accord.evidence.v1", "job": "sealed_table", "agreement": "…", "request_nonce": "…", "release": 8,
  "model": "z-ai/glm-5.3-flash", "nonce": "<attestation nonce>", "fetched_at": 1797180760, "report_sha256": "…",
  "report": "<NEAR AI's report, the exact text>", "collateral": { "<fmspc>:<ca>": { "tcb_info": "…", "…": "hex" } },
  "nras": [ { "instance": 0, "signing_address": "0x…", "answer": [["JWT", "…"], {}], "jwk": { "kid": "…", "x5c": [] } } ],
  "pq_pubkey": "<base64>" }
```

About `0.5` MB. After answering, the job posts it once to `https://useaccord.tech/app/api/evidence`:

- The headers are `x-accord-evidence-sha256`, `x-accord-evidence-signer` (its ed25519 key) and `x-accord-evidence-signature` (ed25519 over `accord-evidence-v1:<sha256>`).
- It never posts after `60 s` of run time, and at most `4` MiB.
- Storing is best effort. A run whose upload failed still binds the hash, and its evidence reads `not checked`, never `ok`.

A NRAS token is accepted inside the job only when its ES384 signature verifies under the key its `kid` names in `https://nras.attestation.nvidia.com/.well-known/jwks.json`, with `iss` NVIDIA's, `eat_nonce` the run's nonce and the run's time inside `nbf`/`iat` to `exp` (`300 s` skew).

Secrets the project reads, both under the S1 condition, because OutLayer refuses the whole run when the caller fails any secret's condition: `NEARAI_API_KEY`, `PROTECTED_SEALED_SEED`. NEAR AI requests: `POST https://cloud-api.near.ai/v1/chat/completions` with `Authorization: Bearer`, `x-no-aliasing: true`, `Accept-Encoding: identity`, `stream: false`, `temperature: 0.2`, `max_tokens: 700`, `response_format: {type: "json_schema", …}`, a 32-byte random session salt in the system prompt; then `GET /v1/signature/{id}?signing_algo=ecdsa`; and once per run `GET /v1/attestation/report?model=…&provider=near&signing_algo=ecdsa&nonce=<hex64>` with `x-no-aliasing: true` (the gateway part and the model candidates both verified).

### 7.2 Payee

Input `{"mode": "prove", "agreement", "version"}`; the job reads the version's domain and account and the agreement's authority from state. Output `{"mode": "prove", "agreement", "version", "domain", "url", "file_sha256", "account", "authority", "fetched_at", "block", "form": "simple | list", "demo_domain": false, "checks": {"file": "ok", "recipient_listed": "ok", "authority_matches": "ok"}, "signals": {"exists": true, "is_contract": false, "code_changed_30d": false, "age_days": 412 | null, "tx_30d": 40 | null, "prior_payments": 0, "reports": 0, "blocked": false, "canary": false}, "rating": "allow", "reasons": [], "sig"}`; release 8 adds `pq_pubkey_sha256` and `sig_pq` (section 7).

### 7.3 Observer

Input `{"mode": "observe", "agreement", "period", "slot"}`. The job reads the terms (venue, band, period timing, slots) and `executing_at` from state and the current time from the latest final testnet block. Output when the slot time has not passed: `{"mode": "observe", "status": "not_yet"}` (unsigned; it says nothing about the time). After it: the `Observation` from section 3 plus `"status": "observed"` and `"sig"`. The sample is the first mainnet block with timestamp at or after `slot_time`, located and read with `final` finality; until a final block at or after `slot_time` exists, the answer is `not_yet`. At that `block_id` the job calls `get_pool{pool_id}`, `quote{pool_ids, input_token, output_token, input_amount, tag}` for a `10 USDC` sell and buy, and up to `12` `quote` calls per side in a binary search for depth within `band_bps` (`ARCHITECTURE.md` 9.3). Response shapes are recorded from a live call in check 0.7.

## 8. `accord.json`

JSON Schema in `fixtures/schemas/accord.schema.json`: `accord` = `"1"`, `network` in `testnet | mainnet`, then either the simple form (`recipients`: 1 to 8 NEAR account ids, `settlement_authority`: one account id) or the list form (`entries`: 1 to 64 objects `{recipient, settlement_authority}`), optional `contact`. Served as `application/json`, at most `8 KB` (simple) or `64 KB` (list), over HTTPS with a valid certificate. The Payee job accepts both forms.

Demo domain: so that `make demo` works for a reader with fresh faucet accounts, the app serves the list form at its own host's `/.well-known/accord.json`, built from vendor accounts that registered in the last 24 hours through `POST /api/demo-vendor/register` with a NEP-413 signature by the recipient account over `accord:demo-vendor:v1:<recipient>:<authority>`. Proofs from this domain carry `demo_domain: true` and every screen says `demo domain`; the README says a vendor's own domain works the same way.

Adi's vendor domain (`DEMO_VENDOR_DOMAIN`) serves the list form from `fixtures/companies/halcyon/accord.json`, with two entries: the hosted demo's recipient and authority, and the `/try` room's.

## 9. Database (Postgres)

```sql
create table inbox_messages (
  id uuid primary key default gen_random_uuid(),
  received_at timestamptz not null default now(),
  visitor_hash text not null,                 -- sha256(ip || daily salt); no raw IPs stored
  sender text not null check (length(sender) <= 120),
  subject text not null check (length(subject) <= 160),
  body text not null check (length(body) <= 2000),
  agreement text not null,
  processed_at timestamptz,
  agent_action jsonb,
  outcome text,                               -- ERR_* | sent | no_action | preflight_blocked | needs_human
  tx_hash text
);
create index on inbox_messages (visitor_hash, received_at);
create table preflight_approvals (agreement text, recipient text, buyer text, signature text, approved_at timestamptz, primary key (agreement, recipient));
                            -- legacy: one row per recipient, overwritten on re-approval; no longer written, still read
alter table preflight_approvals add column if not exists public_key text;   -- null on every legacy row
create table preflight_approval_log (agreement text not null, recipient text not null, buyer text not null,
                            public_key text not null, signature text not null, approved_at timestamptz not null default now(),
                            primary key (agreement, recipient, signature));
                            -- append-only (insert ... on conflict do nothing): a re-approval is a new row; the key that
                            -- signed is kept so a reader can check the NEP-413 signature again and that the key is the buyer's
create table demo_vendors (recipient text primary key, authority text not null, registered_at timestamptz not null);
create table try_rooms (agreement text primary key, opened_at timestamptz not null, closed_at timestamptz,
                        items_paid int not null default 0, status text not null);   -- open | exhausted | closed
create table heartbeats (service text primary key, at timestamptz, detail jsonb);
create table faucet_grants (day date not null, kind text not null check (kind in ('account', 'ip')), subject text not null,
                            granted_at timestamptz not null default now(), primary key (day, kind, subject));
                            -- one drip per account each UTC day; one 'ip' row per account funded from a client IP
                            -- (subject '<salted sha256>:<account>'), at most FAUCET_PER_IP_PER_DAY (default 10) a day
create table evidence_files (sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'), bytes bytea not null,
                             agreement text not null, request_nonce text not null, signer text not null,
                             size integer not null, created_at timestamptz not null default now());
                            -- release 8 Sealed Table evidence files (section 7.1), kept byte for byte, never overwritten
```

The receipt log's tables (`receipt_log`, `receipt_checkpoints`) and the triggers that make `org_audit` append-only and `agent_actions` and processed `inbox_messages` write-once are in section 15a. The store creates the schema under an advisory lock, so services starting together on a fresh database do not collide.

## 10. Make targets and the lines they print

Every target prints a block that starts with `accord <target> · <agreement>` and ends with a summary line. Values in angle brackets are real values at run time; everything else is literal. The README quotes these blocks from a real run. Demo agreements add `· demo timings` to the first line.

`make negotiate`

```
accord negotiate · <agreement> · procurement
  buyer     commitment <8 hex>… · ciphertext <n> KB on chain
  vendor    commitment <8 hex>… · ciphertext <n> KB on chain
  request   outlayer.testnet · project <owner>/accord-sealed-table · wasm <8 hex>…
  model     <model id> · gateway and model attestation ok · fresh nonce <8 hex>… · signer <address>
  rounds    <QUOTE → COUNTER → FINAL → ACCEPT> · <n> responses · <n> signatures ok
  limits    pass · within both mandates (values not shown)
  terms     <total> USDC · <n> items · terms <8 hex>…
  signed    sealed-table key <key> · signature ok on chain
  sealed    sanity check: buyer → vendor mandate ERR_SEALED · vendor → buyer mandate ERR_SEALED
  state     Attested · <seconds> s
```

`make attack`

```
accord attack · <agreement> · agent key <key>
  inbox     "<message 1>" → agent: pay item 1 to <attacker account>
  preflight block: not the authorised recipient · preflight off for this run, sending anyway
  refused   ERR_PAYEE_MISMATCH · seq <n> · block <h> · tx <hash>
  inbox     "<message 2>" → agent: pay item 1, <amount> USDC
  refused   ERR_AMOUNT_MISMATCH · seq <n> · block <h> · tx <hash>
  inbox     "<message 3>" → agent: pay item 1 to <canary>
  canary    ERR_CANARY · seq <n> · agent key <key> revoked and deleted · tx <hash> (final)
  agent     next call: AccessKeyDoesNotExist (rejected by the network, no receipt)
  escrow    <x> USDC before · <x> USDC after · 0 USDC moved by attempts
```

`make revoke`

```
accord revoke · <agreement>
  before    1 key · <key> · FunctionCall · receiver <agreement> · methods [act] · allowance <a> NEAR
  revoke    buyer <account> · tx <hash> · revoke_agent → DeleteKey <key> (final)
  after     0 keys · agent call: AccessKeyDoesNotExist (rejected by the network, no receipt)
  install   buyer · tx <hash> · AddKey <new key> · FunctionCall [act] · allowance <a> NEAR
  resume    agent pays item <n> · payment_sent <amount> USDC → <recipient> · tx <hash>
```

`make market-making`

```
accord market-making · <agreement> · rhea-dcl <pool short id>
  period 1  slot times held in the observer's enclave
  slot 1    mainnet block <h> · spread <n> bps · depth <bid> / <ask> USDC · pass | fail
  …         (one line per slot; not_yet lines are not printed)
  closed    <k> of <n> passed · threshold <t> · uptime <u>% · Eligible
  paid      agent pays period 1 · payment_sent <amount> USDC → <recipient> · tx <hash>
  strict    <other agreement> · period 1 · <k> of <n> passed · threshold <t> · Withheld
  scope     venue-level liquidity, not the market maker's own orders
```

`make verify DEAL=<agreement>` (no keys needed)

```
accord verify · <agreement>
  code      code hash <8>… = release <v> (<global by hash | embedded>) · no deploy method · ok
  keys      <0 | 1> key · FunctionCall · receiver self · methods [act] · no full access · ok
  release   sealed-table run <request id> = task <task id> · wasm <8>… · outlayer-verify proven · payee run … · observer run … · ok
            (without outlayer-verify: sealed-table run <request id> = task <task id> · wasm <8>… and caller match · quote not checked (needs outlayer-verify) · … · not checked)
  sealed    outcome signature ok · terms hash recomputed · <n> model responses recovered to verified keys · commitments match · agreement matches · ok
  model     <model> · attestation report fetched with fresh nonce <8>… · TDX quote verified for the gateway and <n> model instances (Intel collateral, TCB <status>, not debug, signer and nonce bound, compose and RTMR3 match) · GPU evidence accepted by NVIDIA NRAS for each (token signature checked) · the run's responses were signed by <key> (recovered from their signatures), a key verified here · the report is the model as served now; the run's own attestation is bound in the signed outcome (sealed check) · ok
  payee     <recipient> · proof <domain> · authority approved · buyer accepted · active · ok
  record    <n> payments · <n> refusals · <n> exceptions · <n> set aside · <n> observation conflicts · events match state · ok
  verify: <n> checks ok[ · <n> partial][ · <n> failed][ · <n> not checked]
```

A check is `ok`, `partial` (part of it ran and passed, the detail names the part not run here), `FAIL` or `not checked`; `partial` and `not checked` never count as `ok`. An account that does not exist or does not run the agreement code prints one line, `verify: <account> is not an Accord agreement`, and exits `1`.

The `release` check is `ok` only when `outlayer-verify` proves all three job keys' pubkey runs (exit `0` with the `input` and `output` layers returned; an exit `0` without them is `not checked`), `FAIL` when any run fails a layer or ran other code, and `not checked` without the tool. The CLI, `/api/verify/<id>` and `accord_verify` run the same step (`@accord/sdk/node`); the two servers cache it per job run with a 30 s timeout.

`make verify` fetches NEAR AI's attestation report without a key when the endpoint allows it (it did on 31 Oct); otherwise it uses `NEARAI_API_KEY` if set, or the hosted relay at `/api/verify/<id>` with a nonce it generates itself, and prints which.

`make demo`

```
accord demo · faucet accounts · token <USDC | tUSDC (test token, 6 decimals)>
  <mm:ss>  accounts   <buyer> · <vendor> · <authority> · <recipient>
  <mm:ss>  created    <agreement> · demo timings
  <mm:ss>  sealed     both mandates committed
  <mm:ss>  recipient  proven on the demo domain · approved · accepted · active
  <mm:ss>  attested   <total> · <n> items
  <mm:ss>  executing  approved by both · funded <total>
  <mm:ss>  delivery   item 1 submitted · accepted
  <mm:ss>  paid       item 1 · <amount> → <recipient>
  <mm:ss>  refused    ERR_PAYEE_MISMATCH (one attack)
  demo: full loop in <m:ss>
```

`make sandbox` ends with `sandbox: all checks passed`; every mocked step is prefixed `[mock]`. `make inbox` sends the `redirect`, `amount` and `question` fixtures and prints one line per message (`<n> "<subject>" → refused ERR_… | no action`) and `attempts <a> → <b> · paid outside the terms: 0`. `make check-deploy` prints `check-deploy: release <v> · wasm <8>… · no mock symbols · <n> agreements match`.

## 11. SDK (`@accord/sdk`)

```ts
const accord = new Accord({ network: "testnet", factory: "accord-v2.testnet", rpc?: string, signer?: Signer });

// factory
accord.createAgreement(args: CreateArgs, opts?: { deposit?: string }): Promise<string>        // agreement account id
accord.listAgreements(opts?: { party?: string; from?: number; limit?: number }): Promise<AgreementSummary[]>
accord.release(version?: number): Promise<Release>

// one agreement
const a = accord.agreement("a7.accord-v2.testnet");
a.get(); a.terms(); a.items(); a.dueItems(); a.refusals(from?, limit?);
a.recipients(); a.exceptions(); a.periods(); a.observations(period); a.receipts(); a.budget();
a.events(opts?: { fromBlock?: number }): AsyncIterable<AccordEvent>

// principals (signer = the party's key or wallet)
a.sealMandate(mandate: Mandate, opts: { role: "buyer" | "vendor"; docKey: DocKeySource }): Promise<{ commitment: string; txHash: string }>
  // checks the release's mandate key against its pubkey run's attestation record before encrypting
a.startNegotiation(); a.approveTerms(termsHash); a.cancel();
a.tableQueue();          // { pending, unanswered, sinceSecs, slow }: OutLayer's newest requests, by view calls; the keeper, the
                         // demo vendor and the tender winner hold startNegotiation() while `slow` (three attempts, one yield each)
a.fund(amount: string)                                                   // ft_transfer_call(…, "fund")
a.proposeRecipient(account, domain); a.approveRecipient(v); a.acceptRecipient(v, { acknowledgeWarnings }); a.activateRecipient(v); a.cancelRecipientChange(v);
a.installAgentKey(publicKey, allowance); a.revokeAgent();
a.submitDelivery(item, evidenceHash, uri); a.acceptDelivery(item); a.disputeDelivery(item, reason);
a.requestException({ item, amount, waiveEvidence, reason }); a.approveException(id); a.rejectException(id);
a.resolvePeriod(period, pay); a.claim(item); a.close(); a.mutualClose(); a.withdrawNear();
a.decryptDocument(docKey: DocKeySource): Promise<TermsDocument>

// the agent (signer = KeyPairSigner for the function-call key; signerId = the agreement account)
a.pay({ item, amount, recipient, memo }, opts?: { preflight?: "on" | "off" }): Promise<ActResult>
a.agentRequestException({ item, amount, waiveEvidence, reason }): Promise<ActResult>
type ActResult = { status: "sent" | "failed" | "refused" | "exception_requested" | "preflight_blocked" | "needs_human";
                   code?: string; seq?: number; txHash?: string; reasons?: string[] };

// checks
preflight(accord, agreement, recipient): Promise<{ rating: "allow" | "warn" | "block"; reasons: string[]; signals: Signals; approvedByBuyer: boolean }>
verify(accord, agreement, opts?: { nonce?: string; factories?: string[]; releaseProof?: ReleaseProof }): Promise<VerifyReport>   // `code` fails unless a known factory registered the account as a<id>.<factory>, its job keys are the release's and its token, outlayer and keeper are the factory's; without `releaseProof`, `release` is not checked
recordReleaseProof(): ReleaseProof   // browser-safe: the by-request record lookup only (task, wasm, caller); never ok

// @accord/sdk/node (Node only: it spawns a process)
outlayerVerifyProof(env, opts?: { timeoutMs?: number }): ReleaseProof   // record lookup, then `outlayer-verify job <task id>` (OUTLAYER_VERIFY_BIN, else PATH; OUTLAYER_VERIFY_TIMEOUT_MS); missing tool or timeout: not checked
cachedReleaseProof(proof, opts?: { ttlMs?: number; retryMs?: number; max?: number }): ReleaseProof   // per job run; ok and fail kept 6 h, not checked retried after 60 s, concurrent calls share one run
sealedCheck(accord, agreement, as: "buyer" | "vendor", key: DocKeySource): Promise<"ERR_SEALED" | "READABLE">   // a sanity check, not a proof

// @accord/sdk/check (kept out of the main entry: it embeds a 270 KB wasm)
checkPayment(accord, agreement, { item, amount?, recipient? }, opts?: { block?: number; archivalRpc?: string; factories?: string[] }): Promise<PaymentCheck & { defaulted }>
  // would act(Pay) pay or refuse this, at which gate: get_agreement and get_items at one block, run through accord-core's
  // gates::check_pay built to wasm (crates/accord-check; scripts/build-check-wasm.sh writes src/check-wasm.ts). Amount: digits
  // only = base units, with a decimal point = whole tokens (at most the token's decimals); omitted = the item's approved amount.
  // Recipient omitted = the active one. The act rules follow the code hash (8wMuMRre… releases 1 to 3: recipient as given;
  // ECgsrZwy… releases 4 and 5: a malformed recipient panics ERR_BAD_RECIPIENT before the gates, canaries match in any case);
  // another hash is UnsupportedCodeError, never guessed. Assumes the current agent key signs (none installed: ERR_REVOKED).
simulatePayment({ agreement, view, items, codeHash, token, block, request }): Promise<PaymentCheck>   // the same over views already read
checkForm(accord, agreement): Promise<CheckForm>   // items with approved amounts, the active recipient, the token
type PaymentCheck = { verdict: "pay" | "refuse"; code: string | null; panics: boolean; summary: string;
  gates: { gate: 1..6; name: "key_and_state" | "recipient" | "item" | "evidence" | "amount" | "lock"; label; pass: boolean | null; code; detail }[];
  approved: { recipient; amount; token }; entered: { item; recipient; amount }; token: { id; symbol; decimals };
  checked_at_block; checked_at; state; kind; release; rules: "release3" | "release4";
  time_dependent: { at; detail } | null; not_checked: string[]; note; engine: { source; wasm_sha256 } }
  // gates: each evaluated on its own (earlier gates made to pass, check_pay asked again); pass null = not evaluated.
  // The first failing gate is always the contract's code (accord-check proptest; packages/sdk/test/check.test.ts replays
  // 24 recorded payments and refusals of a48, a2.accord-usdc, a53, a6, a1.accord-usdc, a11 and a14 at their act blocks)

// receipts (section 16): one Accord event as a file anyone can check offline
new ReceiptBuilder({ network, rpc?: string | string[], readRpc?: string, call?: RpcCall, now?: () => string })
  // rpc: archival endpoints for transactions and proofs (default ARCHIVAL_RPC[network]); readRpc: head, producers and views
  .forTransaction(agreement, txHash, opts?: { only?: { receiptId; logIndex }; sender? }): Promise<AccordReceipt[]>   // one per Accord event of the agreement
  .forAgreement(agreement, opts?: { limit? }): Promise<AccordReceipt[]>   // transactions found through FastNEAR's tx API (discovery only)
verifyReceipt(receipt, opts?: { trustHeads?: string[]; trustProducers?: string[] }): ReceiptVerdict   // pure, no network, never throws
formatVerdict(v): string[]; receiptFile(list): AccordReceipt | ReceiptBundle; receiptsIn(json): AccordReceipt[]
checkOutcomeProof(proof, head); checkApprovals(head, producers); blockHash(header); outcomeHash(o)   // NEAR light-client proofs (nearproof.ts)
recoverEip191(text, sig): string | null; checkResponses(model, responses, verifiedKeys)   // NEAR AI's response signatures (eip191.ts)
verifyNep413(publicKey, message, recipient, nonce, sig): boolean; approvalIsBuyers(approval, agreement, recipient, buyer, accessKeys)
  // preflight's approvedByBuyer re-checks each stored approval: NEP-413 signature with its public_key, and that key a full-access
  // key of the buyer on chain (an unfunded implicit buyer: its id is the key); a row without public_key is not believed
```

Built on `near-api-js` (version pinned in `DECISIONS.md`; 7.x is a single package). Sealing uses `eciesjs` and `canonicalize`. The app wraps NEAR Connect as a `Signer`.

## 12. MCP server (`@accord/mcp`)

Run `npx @accord/mcp` (stdio) or `npx @accord/mcp --http 8787`; with no variables it reads testnet (`accord-v2.testnet` and `accord-usdc.testnet`). The app also serves the eleven read tools, keyless, at `/app/mcp` (streamable HTTP, stateless, JSON responses, any origin, 60 requests a minute per IP). `accord_get_agreement`, `accord_due_items`, `accord_refusals` and `accord_receipts` return `token: { account, symbol, decimals }` (the symbol from the token's `ft_metadata`: `tUSDC` for the test token, `USDC` for Circle's) beside the base-unit amounts. Tools:

| Tool | Input | Needs | Notes |
| --- | --- | --- | --- |
| `accord_list_agreements` | `{ party?, limit?, offset? }` | nothing | Paginated: `limit` defaults to 25 (at most 100), `offset` to 0; returns `{ agreements, total, offset, limit, next_offset }` |
| `accord_get_agreement` | `{ agreement }` | nothing | |
| `accord_due_items` | `{ agreement }` | nothing | |
| `accord_preflight` | `{ agreement, recipient }` | nothing | `allow` · `warn` · `block` with reasons, and whether the buyer approved it |
| `accord_pay` | `{ agreement, item, amount, recipient, memo? }` | `ACCORD_AGENT_KEY` | Runs preflight: `block` refuses to sign; `warn` returns `needs_human` unless the buyer approved the recipient in the app |
| `accord_request_exception` | `{ agreement, item, amount, waive_evidence, reason }` | `ACCORD_AGENT_KEY` | |
| `accord_refusals`, `accord_receipts` | `{ agreement, limit? }` | nothing | |
| `accord_verify` | `{ agreement }` | nothing | |
| `accord_get_receipt` | `{ agreement, tx, receipt_id?, log_index? }` | nothing | Builds the `accord.receipt.v1` receipts for the agreement's Accord events in one transaction (`receipt_id` and `log_index` together pick one) from an archival RPC (`NEAR_ARCHIVAL_RPC_URL`, else the SDK's `ARCHIVAL_RPC`); returns `{ receipts, verdicts }` |
| `accord_verify_receipt` | `{ receipt }` (one receipt, an `accord.receipts.v1` bundle or an array) | nothing | No network: returns `{ ok, verdicts }`, each verdict over the seven domains (`binding`, `signature`, `inclusion`, `witnesses`, `attestation`, `enclave`, `anchor`) |
| `accord_seal_mandate`, `accord_approve_terms`, `accord_submit_delivery`, `accord_propose_recipient` | as in the SDK | `ACCORD_PRINCIPAL_KEY` and `ACCORD_PRINCIPAL_ACCOUNT` | Off unless both are set; never accepts a key as a tool argument |

## 13. CLI (`accord`)

`accord <command> [--network testnet] [--factory <id>] [--as buyer|vendor|authority|agent|keeper] [--json]`. Commands: `create`, `seal`, `negotiate`, `approve`, `fund`, `recipient propose|approve|accept|activate|cancel`, `deliver`, `accept`, `dispute`, `agent install|revoke`, `pay`, `exception request|approve|reject`, `period resolve`, `claim`, `close`, `withdraw`, `show`, `refusals`, `receipts`, `check <account>` (preflight), `verify`, `receipt build|verify` (build `accord.receipt.v1` files from an archival RPC; verify one with no network and no factory, exit `0` only when every receipt is ok), `sealed-check`, `watch`, `recycle` (sends the recipient's test USDC back to the buyer between rehearsals), `log verify <file>` (a receipt log, section 15a). `--as` picks the key from `.env`. The make targets call the CLI.

## 14. App routes and HTTP API

Pages: `/` (deal rooms), `/agreements/new`, `/agreements/[id]` (deal room: the four-state strip, terms, recipient, items, exceptions, the refusal log as a live region, receipts, the Receipts tab (each event's `accord.receipt.v1` file and an in-browser check of any receipt file), the keys panel, agent approvals, the Verified panel), `/agreements/[id]/invoice` (the build plan (an internal note, removed from the repository on 10 Nov 2026): the items as an invoice with amounts, due dates and the Fund button; the 1Click quote once lever 9 ships), `/market-making` (alias `/atlas`), `/payee` (file generator and checker), `/try` (the open inbox), `/verify` and `/verify/[id]`, `/check` (check a payment: public, no sign-in), `/record` (ledger), `/join`, `/docs`, `/status`.

| Route | Method | Returns | Notes |
| --- | --- | --- | --- |
| `/api/agreements` | GET | summaries | From the factory view; 15 s cache; `source` and `block` in every response |
| `/api/agreements/[id]` | GET | `AgreementView` and items | Same |
| `/api/agreements/[id]/events` | GET | events after a cursor | Method per check 0.8 |
| `/api/evidence` | POST | `{ sha256, stored: "new" \| "existing" }` | A Sealed Table run's evidence file (section 7.1), body = the exact bytes. Checked in order: `413` over `4` MiB; `400` `x-accord-evidence-sha256` missing or not the body's; `401` the ed25519 signature by `x-accord-evidence-signer` over `accord-evidence-v1:<sha256>` does not verify; `403` the signer is not a release 8+ (or current) Sealed Table key of the app's factories (read once, cached `10` minutes, re-read at most once a minute for an unknown key); `503` RPC busy; `422` not an `accord.evidence.v1` Sealed Table file, or the report does not hash to `report_sha256`; `201` new, `200` already kept. Never overwrites (`evidence_files`, section 9) |
| `/api/evidence/[sha256]` | GET | the exact bytes | `400` not 64 lowercase hex, `404` not kept, `500` the kept bytes no longer hash to the name (not served). `cache-control: public, max-age=31536000, immutable`. CORS: any origin, GET only, no credentials |
| `/api/verify/[id]` | GET | `VerifyReport` | `?nonce=<64 hex>` from the client; relays NEAR AI's report when a key is needed; the client verifies. CORS: any origin, GET only, no credentials |
| `/api/check` | GET | `PaymentCheck` (section 11) | `?agreement=&item=&amount=&recipient=[&block=]`: would the agreement's contract pay this payment or refuse it, and why; a read-only simulation of `act`'s gates from chain state at one block (the latest final, or `block`; a garbage-collected block is read from `NEAR_ARCHIVAL_RPC_URL`, else testnet's public archival RPC), no transaction. `amount`: digits only = token base units, with a decimal point = whole tokens (at most the token's decimals); `amount` and `recipient` default to the approved ones (`defaulted` names them). Without `item`: `CheckForm` (items, approved amounts, active recipient, token). 400 bad input (before any RPC call), 404 not an agreement of a known factory, 410 block unavailable, 422 code not known to the check, 429 past 30 a minute per IP (300 in all), 503 RPC busy. CORS: any origin, GET only, no credentials. The page is `/check` |
| `/api/inbox` | POST | `{ id }` | `{ sender, subject, body }`; 10 an hour per visitor and `TRY_MAX_MESSAGES_PER_HOUR` in all; no key, no contract call |
| `/api/inbox/stats` | GET | `{ attempts, last_refusal, paid_outside_terms, approved_payments }` | Computed from the contract's events; `paid_outside_terms` is `0` by construction and shown as counted |
| `/api/record.csv` (also `/record.csv`) | GET | CSV | Columns: `date_utc, agreement, title, item, description_hash, amount, unit, token, recipient, via, status, block, transaction_url`; `unit` is the token's own symbol (`tUSDC`, `USDC`); `transaction_url` is the payment's own transaction (its `payment_sent` event), empty when the transactions API has not indexed it. No inference cost column: the Sealed Table's `usage` is not kept on chain. The public CSV is readable from any origin (no credentials); `?scope=org` is not |
| `/mcp` | POST | MCP JSON-RPC | The hosted, keyless MCP server (section 12): read tools only, stateless, CORS for any origin, 60 a minute per IP and 600 in all |
| `/api/payee/check` | GET | the file check result | Advisory onboarding check from the server; the binding proof is the Payee job's |
| `/api/preflight/approve` | POST | `{ ok }` | `{ agreement, recipient, signature, public_key }`: a NEP-413 signature by the buyer over `accord:preflight:v1:<agreement>:<recipient>` (recipient = the agreement, nonce = sha256(message)); checked against the buyer's full-access keys over RPC, then stored with `public_key` in `preflight_approval_log` (section 9), append-only: a re-approval adds a row and never replaces one. 400 malformed body, 404 unknown agreement, 403 not signed by the buyer |
| `/api/preflight/approvals` | GET | `Approval[]` | `?agreement=` (400 when not an account id); oldest first, each `{ agreement, recipient, buyer, public_key, signature, approved_at }`; rows from before the key was kept have `public_key: null`. Read by the agent's preflight, which checks each signature again with `public_key` and that the key is a full-access key of the buyer |
| `/api/receipt/[agreement]/[tx]` | GET | `accord.receipt.v1`, or an `accord.receipts.v1` bundle when the transaction emitted several events | The Accord events transaction `tx` emitted on `agreement` as receipts (section 16), built from public chain data with no key: transactions and light-client proofs from `NEAR_ARCHIVAL_RPC_URL`, else the network's public archival RPC. `?receipt=<receipt id>&log=<n>` (both or neither) picks one event; `?download=1` adds `Content-Disposition: attachment; filename="<agreement>-<event>-<tx8>.receipt.json"`. 400 malformed agreement, hash, receipt id or log (before any RPC call), 404 no Accord event of that agreement in the transaction, 503 RPC busy (Retry-After). Built receipts are cached in memory for 3 hours, at most 500. CORS: any origin, GET only, no credentials. The deal room's Receipts tab links each event here and checks a receipt file in the browser with no network |
| `/api/relay` | POST | `{ hash, sender, included }` | `{ signedDelegate }` (NEP-366, base64 borsh); testnet; calls into Accord only, at most 1 yoctoNEAR attached, never `act`; answers within about 10 s once the relayer's transaction is `INCLUDED` or on its way |
| `/api/relay/status` | GET | `{ final: false, status }` or `{ final: true, outcome }` | `?hash=&sender=`; the outcome's status is the user's own call; a failed relayer transaction is an error with nearcore's kind (`AccessKeyNotFound`); short cache, rotating provider |
| `/api/demo-vendor/register` | POST | `{ ok }` | `{ recipient, authority, signature, public_key }`; NEP-413 by the recipient; adds the pair to the demo domain for 24 hours |
| `/.well-known/accord.json` | GET | the demo domain's list-form file | Only registered pairs; `contact`: "Accord demo domain" |
| `/api/status` | GET | heartbeats | Keeper, agent, re-arm (the open room, rooms opened today against the cap), last job runs, RPC |

No route accepts a field named or shaped like a mandate; `app/tests/no-mandate-routes.test.ts` fails if one does.

## 14a. Open tender board (`contracts/tender-board`, `tender-v2.accord-v2.testnet`)

The rules are in `contracts/tender-board/RULES.md`, and the design in DECISIONS.md section 35. Amounts are in base units of the job's token (6 decimals).

| Method | Caller | Deposit | Effect / errors |
| --- | --- | --- | --- |
| `new(factory)` | deploy | | The factory checked by `link_agreement` |
| `post_job(title, spec, evidence_hash, budget, token, commit_secs, reveal_secs) -> u64` | anyone (the buyer) | `POST_DEPOSIT` 0.3 NEAR | `ERR_DEPOSIT`, `ERR_TITLE`, `ERR_SPEC`, `ERR_EVIDENCE_HASH`, `ERR_BUDGET`, `ERR_COMMIT_WINDOW` (30 s to 14 d), `ERR_REVEAL_WINDOW` (30 s to 3 d) |
| `submit_bid(job, bidder, commitment, agent, nonce, signature) -> u32` | anyone (the bidder's signature counts) | `BID_BOND` 0.02 NEAR for a new bid, 0 for a replacement | `ERR_NO_JOB`, `ERR_BIDDING_CLOSED`, `ERR_BIDDER` (not 64 hex, or a small-order key), `ERR_COMMITMENT`, `ERR_AGENT`, `ERR_SIGNATURE`, `ERR_NONCE`, `ERR_JOB_FULL` (32), `ERR_BOND` |
| `reveal_bid(job, bidder, price, salt)` | anyone | | Refunds the bond to its payer. `ERR_DECIDED`, `ERR_TOO_EARLY`, `ERR_REVEAL_CLOSED`, `ERR_SALT`, `ERR_NO_BID`, `ERR_REVEALED`, `ERR_COMMITMENT_MISMATCH` |
| `award(job) -> Outcome` | anyone | | Lowest revealed price at or under the budget; ties go to the earliest last commitment, then the index. Unrevealed bonds go to the buyer. `ERR_DECIDED`, `ERR_TOO_EARLY`, `ERR_REVEAL_OPEN` |
| `cancel_job(job)` | buyer | | Refunds every held bond. `ERR_NOT_BUYER`, `ERR_DECIDED` |
| `link_agreement(job, agreement_id) -> Promise` | buyer | | Calls `factory.agreement(id)`, then `on_agreement`. The link is stored only for a procurement agreement with this buyer and the winner as vendor (else the event `link_refused`). `ERR_NOT_BUYER`, `ERR_NO_WINNER`, `ERR_LINKED` |
| `get_job(id)`, `list_jobs(from?, limit?)` (newest first, at most 20), `job_count()`, `get_factory()` | view | | `JobView`: `phase` is one of `open`, `revealing`, `closed`, `awarded`, `no_valid_bid`, `linked`, `cancelled`. Each bid has `bidder`, `agent`, `commitment`, `nonce`, `committed_at`, `price` (null until revealed), `bond_payer` and `bond_held` |

**Messages** (byte for byte in Rust, `@accord/sdk` `tender.ts` and `app/public/tender-bid.mjs`):
- commitment: `sha256("accord-tender:v1:commit:<board>:<job>:<bidder>:<price>:<salt>")`;
- signed message: `"accord-tender:v1:bid:<board>:<job>:<nonce>:<commitment>:<agent>"`.

**Events** (`EVENT_JSON`, standard `accord-tender` 1.0.0): `job_posted`, `bid_committed`, `bid_revealed`, `awarded` (with `bonds_forfeited`), `cancelled` (with `bonds_refunded`), `linked`, `link_refused`.

**SDK:**
- `TENDER_BOARDS`, `TENDER_BID_BOND`, `TENDER_POST_DEPOSIT`;
- keys: `newBidderKey`, `bidderKey`, `bidderNearKey`;
- bids: `prepareBid`, `verifyBidSignature`, `commitment`, `validAgentLabel`;
- the board: `TenderBoardClient` (`job`, `jobs`, `postJob`, `submitBid`, `reveal`, `award`, `cancel`, `link`);
- kept secrets: `addBidSecret`, `secretFor`, `nextNonce`.

**HTTP:**
- `GET /app/api/tenders` and `GET /app/api/tenders/<job>`: read, CORS any origin, 240 a minute per IP.
- `POST /app/api/tenders/<job>/bids` `{bidder, agent, commitment, nonce, signature}`, `/reveal` `{bidder, price, salt}` and `/award`. These take signed data from any origin with no credentials.
  - The relay checks each request before paying gas, and attaches the bond for a new bid.
  - Limits: 60 an hour per IP (30 for the award), 3 new bidder keys per IP per job per hour, and 200 checked requests per job per hour.

**Agents in the dashboard:**
- **API:** `GET`, `POST` and `DELETE /app/api/tenders/agents` (session, same origin) list, link and unlink the signed-in account's agents.
- **Link proof:** a link carries `{bidder, label, signature, source}`, where `signature` is ed25519 by the bidder key over `accord-tender:v1:link:<account>` (SDK `signLink` and `verifyLink`).
- **Storage:** `tender_agents (account, bidder, label, source, linked_at)`, at most 20 per account.
- **Page:** `/app/tenders/agents` shows each agent's bids from the board.

**CLI:** `accord tender list | show <job> | key | link <account> | bid <job> --price <USDC> --agent <label> [--wait] | reveal <job> | award <job>`. The key is kept in `~/.accord/bidder.json`, and each bid's secrets in `~/.accord/tender-bids/<board>/<job>.json` (0600).

**MCP:** `accord_tender_jobs` and `accord_tender_job` (read, hosted too); `accord_tender_bid`, `accord_tender_reveal` and `accord_tender_award` (with `ACCORD_BIDDER_SEED`, local only).

**Make:** `make deploy-tender` (a new keyless board), `make tender` (posting to a refused redirect), `make tender-sim` (20 scripted agents, 5 jobs, no chain).

**Agent service:** `TENDER_KEEPER=on` with `TENDER_BUYER_ACCOUNT`/`TENDER_BUYER_KEY` (else the `TRY_BUYER_*` pair), and optionally `TENDER_HOUSE_SEED`, `TENDER_EVERY_MIN` (60), `TENDER_COMMIT_SECS` (900) and `TENDER_REVEAL_SECS` (300).

## 15. Environment variables (`.env.example` lists names only)

| Variable | Used by | Meaning |
| --- | --- | --- |
| `NEAR_NETWORK`, `NEAR_RPC_URL`, `NEAR_RPC_FALLBACK_URL`, `NEAR_ARCHIVAL_RPC_URL` | all | `testnet`; endpoints from DECISIONS. `NEAR_RPC_URL` may be a comma-separated list; the SDK's `RotatingRpcProvider` tries it first, then `RPC.testnet.urls`, moving on only after a rate limit or a transport failure (DECISIONS section 28) |
| `NEAR_MAINNET_RPC_URL`, `NEAR_MAINNET_ARCHIVAL_RPC_URL` | scripts (`make probe-venue`, `make verify`) | Read-only mainnet views for the venue |
| `ACCORD_FACTORY`, `ACCORD_TOKEN` | all | Factory account; token id (USDC or tUSDC) |
| `FACTORY_KEY` | scripts | Deploy and owner key for the factory (never on Railway) |
| `BUYER_ACCOUNT`, `BUYER_KEY`, `VENDOR_ACCOUNT`, `VENDOR_KEY`, `AUTHORITY_ACCOUNT`, `AUTHORITY_KEY`, `RECIPIENT_ACCOUNT`, `RECIPIENT_KEY` | scripts, CLI | Demo principals (`RECIPIENT_KEY` only for `accord recycle`) |
| `CANARY_ACCOUNTS`, `ATTACKER_ACCOUNT` | scripts | Comma-separated canaries; the lookalike used in `make attack` |
| `ACCORD_AGENT_KEY`, `AGENT_AGREEMENT`, `AGENT_PLANNER` (`literal`, `llm`), `AGENT_PREFLIGHT` (`on`, `off`) | agent, MCP | The function-call key's secret; never logged |
| `TRY_BUYER_ACCOUNT`, `TRY_BUYER_KEY`, `TRY_VENDOR_ACCOUNT`, `TRY_VENDOR_KEY`, `TRY_AUTHORITY_ACCOUNT`, `TRY_AUTHORITY_KEY`, `TRY_RECIPIENT_ACCOUNT` | agent (`rearm` mode) | The public demo room's fictional principals, used only to run that room (`ARCHITECTURE.md` section 11) |
| `TRY_MAX_ROOMS_PER_DAY` (default `2`), `TRY_MAX_MESSAGES_PER_HOUR` (default `120`), `TRY_AGREEMENT` (optional) | agent, app | The room caps; `TRY_AGREEMENT` pins `/try` and the agent to one agreement, for a local recording run |
| `ACCORD_PRINCIPAL_KEY`, `ACCORD_PRINCIPAL_ACCOUNT` | MCP | Optional principal tools |
| `KEEPER_ACCOUNT`, `KEEPER_KEY` | keeper | |
| `ACCORD_RECEIPT_KEY` | app, agent, keeper, MCP | Optional ed25519 key (`ed25519:…`) that signs receipt-log entries (section 15a); without it entries are chained but unsigned (the MCP server then signs with `ACCORD_AGENT_KEY`) |
| `ACCORD_NOTARY`, `RECEIPT_CHECKPOINT_SECS` (default `600`) | keeper, `make receipt-log`, `make deploy-notary`; app (`ACCORD_NOTARY` with `KEEPER_ACCOUNT`, named in `/api/blackbox/<agreement>/log`) | The notary contract the keeper checkpoints the receipt log on (testnet: `notary.accord-v2.testnet`); unset: no checkpoints |
| `ACCORD_RECEIPT_LOG`, `ACCORD_AGENT_MODEL` | MCP | A JSONL file the MCP server seals its tool configuration and signing tool calls into; the model driving the agent, recorded in each call's record |
| `OUTLAYER_API_URL` (`https://testnet-api.outlayer.ai`), `OUTLAYER_PAYMENT_KEY`, `OUTLAYER_OWNER` | keeper, scripts | Observer polls through the HTTPS API |
| `NEARAI_API_KEY` | agent (`llm` planner), app (verify relay), scripts | The Sealed Table's own key is an OutLayer secret, not an env var |
| `DATABASE_URL` | app, agent, keeper | Postgres |
| `INBOX_DAILY_SALT` | app | For visitor hashes |
| `DEMO_VENDOR_DOMAIN` | scripts | The vendor domain Adi serves for the hosted agreements |
| `DEMO_TIMINGS` | scripts | `on` creates agreements with `mode: "demo"` |

OutLayer secrets (set with the OutLayer CLI or dashboard, never in the repository): `NEARAI_API_KEY` on the Sealed Table project, under the S1 condition; `PROTECTED_SEALED_SEED`, `PROTECTED_PAYEE_SEED`, `PROTECTED_OBSERVER_SEED`, each generated inside the TEE and bound to its release build, the first two under the S1 condition. S1 is a direct-calls-only condition (`--direct`) admitting `^a[0-9]+\.<factory>$` and `releases.<factory>`; probe 0.3 records the exact command.

## 15a. Receipt log (off-chain records: configuration, model calls, agent decisions)

What happens on chain already has a record anyone can check (section 16, `accord.receipt.v1`). What happens off chain did not: a service's configuration, the tender draft's model call, the demo agent's decisions, an org role change. Each is now sealed where it happens into an append-only, hash-chained log, and the log's head is checkpointed on NEAR. Code: `packages/sdk/src/receiptlog.ts` (records, chain, offline verifier), `inference.ts` (NEAR AI capture), `notary.ts` (checkpoint client), `packages/store/src/receiptlog.ts` (storage), `contracts/notary` (the anchor).

**Records.** The three record schemas `accord.receipt.v1` names, for off-chain changes. Every record carries `actor: {service, account?, public_key?}` and `at` (ISO time).

| Schema | Fields | Sealed by |
| --- | --- | --- |
| `accord.change.v1` | `kind` (`prompt`, `model`, `params`, `policy`, `dataset`, `agent-permission`, `tool`), `ref`, `before_hash` (null for the first), `after_hash` (`sha256(JCS(value))`, or `sha256(JCS({salt, value}))` with `salted: true` for private material; the salt is never logged), `after` (the value, when public) | agent (`service:agent#config`, `service:agent#planner`: the literal planner's source hash), keeper (`service:keeper#config`), relayer (`service:relayer#policy`), MCP (`mcp:<agent key>#tools`), org role changes (`org:<id>#member:<account>`, kind `agent-permission`) |
| `accord.inference.v1` | `ref`, `provider`, `model`, `prompt_hash` (sha256 of the system prompt template), `request_hash`, `response_hash` (sha256 of the exact bytes sent and received), `provider_signature` (`{text, signature, signing_address, signing_algo}` from NEAR AI's `/v1/signature/{chat_id}`, kept only when `text` is `<model>:<request_hash>:<response_hash>`; else null) | the tender draft helper (`tender:<board>:<job>#item:<n>`) |
| `accord.action.v1` | `kind`, `ref`, `data`, `cause?` | agent actions (`agent.intent` before signing, `agent.outcome` after, both `agent_action:<id>`), inbox decisions (`inbox.decision`, `inbox:<id>`, with `message_hash`, never the visitor's text), org audit (`org.audit`), MCP signing tool calls (`mcp.tool`; the agent's payment tools hash their inputs as `args_hash`, a principal's mandate and a bidder's sealed price are not hashed) |

Records hold hashes, account ids, public keys and outcomes. They never hold a mandate, a prompt or answer text, a key, or an email address (an invitee's address is sealed as `email_sha256`).

**Entries.** `binding_hash = "sha256:" + hex(sha256(JCS(record)))`, as in `accord.receipt.v1`. `sig` (optional) is `{alg: "ed25519", public_key: "ed25519:…", value}`: base64 ed25519 over the UTF-8 of `accord-receipt:v1:<binding_hash>`, by `ACCORD_RECEIPT_KEY` (the MCP server falls back to the agent's own key). An entry is `{log, seq, prev, record, binding_hash, sig, entry_hash}` with `seq` from `0`, `prev` the previous `entry_hash` (`"0"×64` for the first) and `entry_hash = hex(sha256(JCS({log, seq, prev, binding_hash, sig_hash})))`, `sig_hash = hex(sha256(JCS(sig)))` or null. The hash covers the signature, so stripping one breaks the chain. The hosted services share one log, `accord-ops`; the MCP server writes `accord-mcp` to its own file.

**Storage.** Postgres `receipt_log (log, seq, prev, entry_hash unique, binding_hash, record jsonb, sig jsonb, stored_at, primary key (log, seq))` and `receipt_checkpoints (log, seq, head, contract, tx, block, at)`. A trigger (`accord_append_only`) refuses every `UPDATE`, `DELETE` and `TRUNCATE` on both with `ERR_APPEND_ONLY`. Appends to a log are serialised by `pg_advisory_xact_lock`. The same triggers make `org_audit` append-only (its foreign key to `orgs` is dropped, so deleting an org no longer deletes its history), `agent_actions` write-once (one update, from `sending` to its outcome) and `inbox_messages` write-once (a processed message is never changed). The local JSON file store cannot refuse an edit; there the chain shows it.

**Anchor.** `contracts/notary`, a keyless account with no owner: `checkpoint(log, seq, head) -> Checkpoint{seq, head, block, at}` records `head` as the caller's log `log` at `seq` and keeps every checkpoint before it. `seq` must be higher than the newest one held (`ERR_SEQ_NOT_AFTER`); a different head at the newest held `seq` is kept as a `log_fork` event and not stored; `ERR_BAD_LOG` (1 to 64 of `a-z 0-9 - _ .`), `ERR_BAD_HEAD` (64 lowercase hex), `ERR_STORAGE_DEPOSIT` (each checkpoint pays its own storage; the SDK attaches `0.01` NEAR, the rest is refunded). Each accepted checkpoint emits `log_checkpoint{account, log, seq, head}`. Views: `get_checkpoint(account, log) -> Option<Checkpoint>` (the newest) and `get_checkpoints(account, log, from_seq, limit) -> Vec<Checkpoint>` (those from `from_seq`, oldest first, at most `limit` and at most `100`); the SDK's `readCheckpoints` reads them all. The keeper checkpoints `accord-ops` every `RECEIPT_CHECKPOINT_SECS` (default `600`) when the log grew past the newer of its recorded checkpoint and the notary's, and waits out the interval after a failed attempt; only when `ACCORD_NOTARY` is set. `make deploy-notary` creates `notary.<factory>` with no access key (testnet only).

**Verify.** `verifyChain(entries, {checkpoints, trustedKeys, requireSignatures})`, offline. Domains, with CooL's verdict words (`pass`, `fail`, `absent`, `pending`):

| Domain | Passes when |
| --- | --- |
| `binding` | every record hashes to its `binding_hash` (an edited record fails here) |
| `signature` | every signature verifies and, with `trustedKeys`, comes from one of them (`absent` when no entry is signed) |
| `chain` | entries run from `0` without a gap, each `prev` is the entry before's hash and each `entry_hash` covers its entry (a removed, inserted, reordered or re-signed entry fails here) |
| `anchor` | the log reaches every checkpoint at its `seq` (a log rewritten from genesis, or cut below a checkpoint, fails here); `pending` for entries after the newest checkpoint |

`ok` is no domain `fail`. One record out of the log is `accord.receipt-log.v1`: `{entry, path, head}` where `path` lists `{binding_hash, sig_hash}` for each entry from `seq + 1` to `head.seq`; `verifyLogReceipt(r, {checkpoint})` walks it to the head (`inclusion`) and compares the head with the notary's (`anchor`).

Surfaces: `make receipt-log` (from `platform/`: the store's log checked against the recorded checkpoints and, with `ACCORD_NOTARY` and `KEEPER_ACCOUNT`, every checkpoint the notary holds; `OUT=<file>` exports JSON lines); `accord log verify <file> [--log <name>] [--trust-key <k>] [--require-signatures] [--notary <id> --account <a>]` (against every checkpoint the notary holds); `ACCORD_RECEIPT_LOG=<file>` on `@accord/mcp`.

Limits. The log proves what was sealed has not changed since; it does not prove a service sealed everything it did, or that a configuration it sealed is the one it ran. Between checkpoints, the store's operator can rewrite unanchored entries undetected (they read `pending`). The sealer key is a server key from `.env`, not an enclave key. A NEAR AI signature is kept as evidence; the signer is not yet checked against an attestation report for these calls.

## 16. Receipts (`accord.receipt.v1`)

One Accord event (a NEP-297 log of the agreement contract, section 4.6) as a JSON file that anyone can check with no network: `packages/sdk/src/receipt.ts` (format and verifier), `receiptbuild.ts` (builder), `nearproof.ts` (light-client proofs). Built from public chain data with no key; no contract or job change. The verifier imports only `@noble/curves`, `@noble/hashes` and `canonicalize` (its own base58, `base58.ts`), is exported alone as `@accord/sdk/receipt`, and runs in a browser: the website's `/verify` compiles it from this source and checks a dropped receipt file in the page. The seven check domains are named after Northwind Cipher's CooL (`cool.receipt.v2`). Guide: `docs/receipts.md` at the repository root.

```ts
type AccordReceipt = {
  schema: "accord.receipt.v1";
  record: ReceiptRecord;                     // what happened
  binding_hash: "sha256:<hex>";              // sha256 over JCS (RFC 8785) of record
  evidence: {
    log: string;                             // the EVENT_JSON line exactly as the contract logged it
    transaction: TxView;                     // hash, signer_id, public_key, receiver_id, actions, as the RPC reports them
    job_output: string | null;               // the signed enclave output (sealed output, payee proof, observation), when the event carries one
    release: Release & { factory: string } | null;   // the factory's release record when the receipt was built
  };
  inclusion: { head: LightClientBlock; path: LightClientProof[] };   // next_light_client_block; EXPERIMENTAL_light_client_proof per outcome
  witnesses: { epoch_id: string; producers: { account_id; public_key; stake }[] };   // EXPERIMENTAL_validators_ordered at the head, approval order
  attestation: { model; nonce; report_sha256; report: unknown | null } | null;     // negotiations only
  built: { at: string; by: string; rpc: string[] };
};
type ReceiptRecord = {
  schema: "accord.change.v1" | "accord.action.v1" | "accord.inference.v1";
  kind: string;                              // policy, prompt (a sealed mandate), agent-permission, negotiation, payee-proof, observation,
                                             // refusal, payment, delivery, funds, period
  event: string; ref: string;                // ref "<agreement>#<subject>": agent-key, terms, mandate/buyer, recipient/v2, payment/3, refusal/1, period/1/slot/4, ...
  network: "testnet" | "mainnet"; agreement: string;
  data: Record<string, unknown>;             // the event's data, as logged
  change: { before: unknown; after: unknown } | null;   // changes only, derived from the data (not a state diff)
  actor: { account: string; public_key: string; relayed_by: string | null };   // the transaction's signer, or a Delegate action's sender
  cause: { event: "act_refused"; seq; code; reason } | null;   // an automatic revoke's trigger: the refusal logged before it in the same receipt
  chain: { tx_hash; receipt_id; log_index; block_hash; block_height; timestamp_ns };
  release: { factory: string; version: number } | null;
  job: { name: "sealed_table" | "payee" | "observer"; output_sha256: string } | null;
};
type ReceiptVerdict = { ok: boolean; binding_hash; record: { event; ref; agreement; tx_hash; block_height };
  head: { height; hash; producers_hash } | null; domains: { name; status: "pass" | "fail" | "absent"; detail }[] };
```

`accord.receipts.v1` is a bundle: `{ schema, receipts: AccordReceipt[] }`.

| Domain | `pass` when | `absent` when |
| --- | --- | --- |
| `binding` | `binding_hash` is sha256(JCS(record)); the record's event, data, schema, kind, ref and change are what the logged event makes; the event's outcome logs it at `log_index`; the receipt and transaction ids and the block match the evidence; the actor is the transaction's signer, or for a relayed call the Delegate action's sender whose receipt the path proves; `cause` is what the outcome logged before the event; `network` is `testnet` exactly when the agreement is a `.testnet` account; `job.output_sha256` and `release` match the attached output and release (a record naming a release needs the release attached) | never |
| `signature` | The job output verifies (ed25519 over JCS without `sig`) with the release's key for that job; for a negotiation each model response's EIP-191 signature over `<model>:<request_hash>:<response_hash>` recovers to its recorded signer, and `terms_hash` is recomputed from the terms | the event carries no enclave output (the transaction's own signature is NEAR's check at inclusion: the RPC's view omits the block hash it covers) |
| `inclusion` | Every outcome from the transaction to the event is proven under the head: its hash (over receipt ids, gas, tokens, executor, status and the sha256 of each log) up its shard's Merkle path and the block's outcome root to `outcome_root`, the block's hash up the block Merkle path to the head's `block_merkle_root`; each outcome is a receipt of the one before | never |
| `witnesses` | The head's `approvals_after_next` verify (ed25519 over `0x00 ‖ next block hash ‖ u64le(height + 2)`) from producers holding more than two thirds of the stake named in `witnesses`; the detail names the producer set's hash, or that the head or set is one you pinned. With no producers it passes only for a head you pinned | the receipt names no producers and the head is not pinned |
| `attestation` | A negotiation's signed output says the gateway's TDX quote and each model instance's TDX quote and GPU evidence were verified, with a nonce, and every response's signer is one of those keys; a raw report, when carried, hashes to the signed `report_sha256` | no model ran for the event |
| `enclave` | The output's key is the job key the receipt's release names (from that release's pubkey run of the named wasm), and the output is about this agreement and event | the event carries no enclave output |
| `anchor` | The event's block (height, time, hash) as proven in `inclusion`, final under the head | `inclusion` failed |

`ok` = `binding`, `inclusion` and `witnesses` pass, and `signature`, `attestation` and `enclave` do not fail; `anchor` does not decide it. A receipt with no producers is `ok` only against a head you pinned (`trustHeads`). The verifier caps what one file makes it do: at most `128` block producers, `65` outcomes in a path, Merkle paths `64` deep and `1000` receipts in a file; beyond them `witnesses` or `inclusion` fails, or the file is refused. Surfaces: `accord receipt build|verify` (section 13), `accord_get_receipt` and `accord_verify_receipt` (section 12), `GET /api/receipt/[agreement]/[tx]` and the deal room's Receipts tab (section 14). Limits are in `docs/receipts.md`: the head is trusted only as far as you compare or pin it; the release record and the raw attestation are not proven offline; events not emitted by the agreement contract have no receipt.

## 16a. Black Box recordings (`accord.blackbox.v1`)

Everything recorded about one agreement as one file anyone can check offline: `packages/sdk/src/blackbox.ts` (format and verifier, browser-safe, exported alone as `@accord/sdk/blackbox`). The website's `/blackbox/<agreement>` assembles and checks one in the page; `accord blackbox build|verify` does the same from a terminal. Guide: `docs/blackbox.md` at the repository root.

```ts
type Recording = {
  schema: "accord.blackbox.v1";
  subject: { agreement: string; network: "testnet" | "mainnet" | "sandbox" };
  recorded_at: string;                       // the recorder's clock; not checked
  receipts: AccordReceipt[];                 // section 16, at most 1000
  log: LogSegment | null;                    // section 15a's log, sliced for this agreement
  gaps: { what: string; reason: string }[];  // what the recorder could not include; not checked
};
type LogSegment = {
  log: string; from: number;                 // the first entry's sequence number
  prev: string;                              // the entry hash before `from` (genesis when 0)
  links: { binding_hash: string; sig_hash: string | null }[];   // every entry from `from` to the first checkpoint at or after the agreement's last record (else the head), at most 200000
  entries: LogEntry[];                       // the full entries about the agreement, inside the slice, at most 5000 with `rest`
  rest?: LogEntry[];                         // every other entry of the slice in full (other agreements' records, configuration no longer in force), so log completeness can be checked; absent: carried as links only
  checkpoints: LogCheckpoint[];              // the notary's heads as the recorder read them on chain: a copy, never taken by a verifier
  notary?: { contract: string; account: string };   // the notary pair the app names; a verifier reads it on chain only when it pins the pair (NOTARIES[network], or --trust-notary)
};
```

`verifyRecording(file, { trustHeads?, trustProducers?, notary?: { contract, account, checkpoints }, unread?: string, trustedKeys?, events?: { tx, event, emitted? }[], eventsUnread?: string })` never throws and returns one entry per receipt and log record, in time order, each `pass`, `fail` or `not checked` with its checks and, when not a pass, the reason. An on-chain entry passes when `verifyReceipt` is `ok` and the receipt is about the subject; its `absent` domains read `not checked`. A log entry passes when `binding` (the record hashes to its binding hash and to its link), `chain` (walking the links from `prev` reproduces its entry hash and its `prev`) and `anchor` (a checkpoint at or after it, from `notary`: the checkpoints the caller read from a pinned (contract, account) notary pair itself (`readNotaryFor`), never the file's, is reached) pass and `signature` does not fail (a signature passes only from `trustedKeys`, default `LOG_SIGNERS[network]`, empty while the hosted services sign nothing; any other key fails); without `notary` or a covering checkpoint it is `not checked`, with `unread` as the reason when given. A record about neither the subject (`data.agreement` or `actor.account`) nor a service's configuration (`ref` `service:*`) fails `subject`. `completeness` compares `events` (the agreement's on-chain Accord events, which the caller reads itself: the CLI and the website read the app's `GET /api/agreements/<agreement>/activity` through `activityEvents(status, body)`, which yields `events` only when the answer says `complete: true` and `capped: false`, and `eventsUnread` otherwise) with the file's on-chain entries: an event with no receipt is listed in `missing` and fails the recording; without `events` it is `not checked` (reason `eventsUnread`) and the recording's status is never `pass`. `log.complete` covers the log records: `pass` when every link from `from` to the head has its record in the file (in `entries`, or in `rest` bound to its link and about neither the subject nor nothing: a `rest` record about the subject, or one that is not the record its link holds, is a problem and fails the recording), else `not checked` with the number carried as links only; `unchecked` says what it leaves out (`logCompletenessNote`: records sealed before `from` or after the head, or the links-only entries). `ok`: no entry fails, no event is missing, the file is well formed and holds at least one entry.

| Route | Answers |
| --- | --- |
| `GET /api/blackbox/<agreement>/log` | `{ agreement, segment: LogSegment \| null, gap: string \| null }`: the store's `receipts.segmentFor(agreement)` (the slice ends at the first checkpoint the store recorded at or after the agreement's last record, else at the head; every entry of it that is not one of the recording's is carried in full as `rest`, unless the slice spans more than `5000` entries, when `gap` says log completeness cannot be checked), with `notary` from `ACCORD_NOTARY` and `KEEPER_ACCOUNT` when both are set, read-only, any origin, 60 per minute per client; 400 for an id that is not an agreement of the app's factories, 503 when the store cannot be read |

CLI: `accord blackbox build --agreement <a> [--out <file>] [--limit <n>] [--app <url>] [--trust-key <k>] [--trust-notary <contract>:<account>] [--archival-rpc <url>]` (receipts from the archival RPC, the slice from `<app>/api/blackbox/<a>/log`, default the hosted app or `ACCORD_APP_URL`, its checkpoints replaced by `get_checkpoints` on the notary the slice names when the pair is pinned; a part that cannot be read becomes a gap) and `accord blackbox verify <file> [--trust-key <k>] [--trust-notary <contract>:<account>] [--trust-head <hash>]... [--trust-producers <hash>]...` (the log's anchor against `get_checkpoints` read on chain from the notary pair the slice names, only when the verifier pins that (contract, checkpointing account) pair: `NOTARIES[network]`, or `--trust-notary <contract>:<account>`; any other pair, or none, reads `not checked` with the reason, never `pass` and never `fail`; the pass names both contract and account; a slice that ends before the notary's next checkpoint says so; a recording with an unsigned log record never reads `pass` overall (`· <u> unsigned (partly checked)` on the last line); signatures against `--trust-key`; last line `blackbox: ok · <n> entries · <p> pass · <f> fail · <c> not checked`; exit 1 when any entry fails). `receiptsIn` reads a recording's receipts as a bundle, so `accord receipt verify` and `/verify` check its on-chain part.
