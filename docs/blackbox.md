# Black Box: a flight recorder for AI agents

Black Box replays what an agent did in an Accord agreement, in order, from Accord's own sealed records, and checks every entry the file holds. One file holds the recording (`accord.blackbox.v1`), and anyone can check it offline. It is Accord's own work, built on [`receipts.md`](receipts.md) and [`receipt-log.md`](receipt-log.md), with no other product's code or SDK.

- **See one:** [/blackbox/a153.accord-v2.testnet](https://accordweb-production.up.railway.app/blackbox/a153.accord-v2.testnet), a "Try a deal" room run on 13 Dec 2026 from opening to settlement: 33 on-chain events, one redirected payment refused with `ERR_PAYEE_MISMATCH`, the agent's key revoked. Every entry reads `pass`.
- **Open any agreement:** [/blackbox/app](https://accordweb-production.up.railway.app/blackbox/app) lists the app's recent agreements; opening one records it live in your browser. [/blackbox](https://accordweb-production.up.railway.app/blackbox) is the landing page, in plain words, with a live check of a153. The site shows each result in plain words (`checked`, `failed`, `couldn't check` for `pass`, `fail`, `not checked`), the technical name on hover and in each entry's checks.
- **Show it:** each recording page has a static "Recorded by Accord Black Box" badge (`/blackbox/badge.svg`) with an HTML and a Markdown snippet linking to the recording. The badge is a fixed picture and never shows a result: the check runs on the recording's page, in the visitor's browser.

## What a recording holds

| Part | From | Checked as |
| --- | --- | --- |
| `receipts`: every event the agreement contract emitted, each an `accord.receipt.v1` | the chain, through an archival RPC (`ReceiptBuilder.forAgreement`, or the app's `GET /app/api/receipt/<agreement>/<tx>`) | the seven receipt domains (`binding`, `signature`, `inclusion`, `witnesses`, `attestation`, `enclave`, `anchor`), [`receipts.md`](receipts.md) |
| `log`: the receipt log's records about the agreement (the demo agent's intents and outcomes, its inbox decisions), the services' configuration in force when the first of them was sealed and every change after, the chain's links from there to the first notary checkpoint at or after the agreement's last record (the log's head when none reaches that far yet), and the notary checkpoints the recorder read | the app's `GET /app/api/blackbox/<agreement>/log`; the recorder reads the checkpoints from the notary contract on NEAR (`notary.accord-v2.testnet`, account `accord-keeper.testnet`), never from the app. They are a copy: whoever checks the file reads the notary again | `binding`, `signature`, `chain`, `anchor`, [`receipt-log.md`](receipt-log.md) |
| `gaps`: what the recorder knew of and could not include, with the reason | the recorder | not checked: shown as gaps |
| `subject`, `recorded_at` | the recorder | `subject` is checked against every entry; `recorded_at` is not checked |

Every entry reads `pass`, `fail` or `not checked`, never upgraded:

- An on-chain entry passes when its receipt is `ok` (`binding`, `inclusion` and `witnesses` pass; `signature`, `attestation` and `enclave` do not fail) and it is about the recording's agreement and network. A receipt domain that has nothing to check (`absent`) reads `not checked` with its reason.
- A log entry passes when its record hashes to its binding hash and to the link at its position, its signature (if any) verifies and comes from a key the checker trusts, walking the links reproduces its entry hash, and a checkpoint the checker read from the notary on NEAR at or after it is reached. The checkpoints inside the file are never taken: without a notary read (offline, or NEAR unreachable) `anchor` reads `not checked: needs a notary read`, and with no checkpoint covering the entry it reads `not checked` too, since until one is written whoever keeps the log could rewrite it. A signature passes only from a pinned key (`--trust-key`, or the keys Accord publishes; the hosted services publish none yet, and sign nothing), never from the key the entry names: a signature by any other key fails. An unsigned entry's `signature` reads `not checked` and does not hold the entry back. The notary read is the pair the slice names (`notary`: contract and keeper account, from the app's `ACCORD_NOTARY` and `KEEPER_ACCOUNT`), and only when the checker pins that pair: `notary.accord-v2.testnet` with `accord-keeper.testnet`, or a pair given with `blackbox verify --trust-notary <contract>:<account>` (the browser pins only the hosted pair). Any other pair reads `not checked: checkpointed by <account> on <contract>, not a pinned Accord notary`, and a slice that names none, such as a self-hosted app's log, reads `not checked: this log is not the one notary.accord-v2.testnet checkpoints`; never `pass`, never `fail`. A recording with any unsigned log record never reads `pass` overall: it is partly checked, and the CLI's last line ends `· <n> unsigned (partly checked)`. A slice that ends before the notary's next checkpoint reads `not checked` and says the file does not carry the links to it.
- An entry about another agreement fails `subject`.
- **Completeness.** A check can only fail a record the file holds, so the checker also reads the agreement's on-chain Accord events (the app's `GET /app/api/agreements/<agreement>/activity`, read from the agreement account's own transactions) and names each one with no receipt in the file as missing: `complete  fail · 1 of the agreement's on-chain events has no receipt in the file: act_refused (tx …)`, the recording reads `fail`, the CLI's last line ends `· <n> missing` and the command exits `1`. With every event held it reads `complete  pass`. Events are matched by transaction, event and the receipt and log line that emitted them. Offline, when the app cannot list every transaction, or when the app says its listing reached the `200` transactions it reads per agreement (`capped: true`; the list may be cut short), or when the app does not say whether it did (no `capped` field: an app from before 14 Dec 2026, so completeness on the hosted site reads `not checked` until its app is redeployed), it reads `complete  not checked · needs a chain read: …` and the recording never reads `pass` overall. Log records are not covered: the log's links do not say which agreement each entry is about, so the report notes `log completeness: not checked` and a log record left out of the file is not caught.

## Build and check one

From `platform/` (Node 22, `corepack enable && pnpm install`):

```bash
# build: the chain (archival RPC, no key) and the app's log slice
pnpm --filter @accord/cli dev -- blackbox build --agreement a153.accord-v2.testnet --out a153.json
# check: one view call to the notary (for the log's anchor) and one read of the agreement's event list from the app
# (for completeness); without them each reads not checked
pnpm --filter @accord/cli dev -- blackbox verify a153.json [--trust-key ed25519:…]
```

`blackbox verify` prints one line per entry (and each check that did not pass, under an entry that did not pass) and ends:

```
blackbox: ok · 33 entries · 33 pass · 0 fail · 0 not checked
```

for the file the site serves (`apps/web/public/blackbox/a153.accord-v2.testnet.recording.json`). Change one byte of a record (a refusal's code, an amount) and that entry fails `binding`, the line reads `not ok · … 1 fail`, and the command exits `1`. The same file opens on [/verify](https://accordweb-production.up.railway.app/verify#receipt) (its on-chain receipts are checked there, and the page links to the replay) and with `accord receipt verify`, which reads a recording's receipts as a bundle.

From code: `import { verifyRecording } from "@accord/sdk/blackbox"` (browser-safe: `@noble/curves`, `@noble/hashes` and `canonicalize`, no near-api-js).

## What a pass proves, and what it does not

It proves that each on-chain entry the file holds is in a NEAR block approved by the block producers its receipt names and says what the chain says, that each agent record the file holds is the one its log entry sealed and chains to a head the notary held on NEAR when it was checked (so an edited or reordered record fails), and that every check ran in the checker's browser or CLI, from the file, the notary's checkpoints and the agreement's event list. A record left out of the file is caught only by the completeness check, and only for on-chain receipts.

It does not prove:

- that the file holds every record: whoever made it chose which receipts and log records to include, and only a record it holds can fail. The completeness check catches a left-out on-chain receipt when it can read the agreement's events; offline it reads `not checked`, and nothing catches a left-out log record;
- that a receipt's head is NEAR's own: compare the head's hash with any NEAR node or explorer, or pin it (`--trust-head`, `--trust-producers`);
- that a service sealed everything it did, or ran the configuration it sealed (the receipt log's limit);
- that the log was not rewritten before a notary checkpoint covered it. The hosted log is checkpointed by `accord-keeper.testnet` on `notary.accord-v2.testnet` (the first checkpoint, entry `2`, is transaction `8xs1ga7ozMqdUEvjdTVF2x8jeUeoxA64UAzfZdkBhhYx` on 13 Dec 2026), at most every `RECEIPT_CHECKPOINT_SECS`: a record sealed after the newest checkpoint reads `not checked` until the next one, and so does every record checked with no notary read. A forger can rewrite a file's records, links and checkpoints so they agree with each other; only the checkpoints read from the notary catch that;
- anything about a mandate's limits, the instructions or the negotiation transcript: a recording carries commitments and hashes, never those (claim 5 in `platform/GOAL.md`).

## Limits today

- **Attestation evidence.** A negotiation's receipt carries the model keys the enclave verified (TDX and GPU) in the output it signed and the sha256 of NEAR AI's report, not the report itself; each entry says `sha256 only`. From release 8 the signed output also binds the sha256 of the run's evidence file (`accord.evidence.v1`: the report, Intel's collateral, NVIDIA's answers; `platform/DECISIONS.md` 43), which the entry shows with a link to the app's evidence store. The recording does not carry the file, and the browser does not re-run its quote checks: `make verify` does, from the file. a153's file is not in the store (`GET /app/api/evidence/a0270919…` answers `404` on 14 Dec 2026), so its recording shows only the hash.
- **The log slice needs the app.** Off-chain records live in the app's store. Until the app serves `/api/blackbox/<agreement>/log`, a recording has no log part and says so in `gaps`. Agreements that ran before the receipt log (13 Dec 2026), or in which no agent of this app acted, have no log records.
- **Live recording is slow.** The page asks the app for one receipt per transaction, and the app builds each from an archival RPC that rate-limits keyless callers: a long agreement can take minutes. What cannot be read becomes a gap with its reason.
- **Size.** About 25 KB per on-chain event (each receipt carries its own proofs and producer set): a153 is about 0.8 MB.
