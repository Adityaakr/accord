# Receipts: one Accord event as a file anyone can check offline

`make verify` and `/app/api/verify` check one agreement as it stands now, by reading the chain. A receipt is narrower and more durable: it proves one event, such as an agent key revoked, the terms the Sealed Table proposed, or a payment refused, as a JSON file that anyone can check with no network, no account and no key. The format is `accord.receipt.v1` (`platform/INTERFACES.md` section 16); the builder and the verifier are in `@accord/sdk` (`packages/sdk/src/receipt.ts`, `receiptbuild.ts`, `nearproof.ts`).

The idea comes from Northwind Cipher's CooL (https://northwindcipher.com/docs), which seals every change to an AI system and every inference as a signed receipt (`cool.receipt.v2`) and checks it offline in seven domains. Accord keeps CooL's seven domain names and answers each with what NEAR and Accord already provide: no new log, no new signer, and no contract change. It works for every agreement already on chain, back to `a6.accord-v2.testnet`.

## Get one, check one

```bash
cd platform && corepack enable && pnpm install
# build (reads the archival RPC; no key)
pnpm --filter @accord/cli dev -- receipt build --agreement a13.accord-v2.testnet \
  --tx 8b8FC1HeiHCTJcUaga87zWuNCg6LTgYGYDzRptdHh2H3 --out a13-revoke.receipt.json
# check (no network)
pnpm --filter @accord/cli dev -- receipt verify a13-revoke.receipt.json
```

The check prints the seven domains. For a13's buyer revoke on 8 Nov 2026 (built from the archival RPC on 13 Dec 2026; the head's height and the producer count change with the head the builder reads):

```
receipt   a13.accord-v2.testnet#agent-key · agent_key_revoked · tx 8b8FC1HeiHCTJcUaga87zWuNCg6LTgYGYDzRptdHh2H3
  binding     pass    sha256:dc99db8c0f7e… = sha256(JCS(record)) · agent_key_revoked at log 0 of receipt 8uSHFgfP… · transaction 8b8FC1He… from northwind-demo.testnet
  signature   absent  no enclave output in this event · the transaction 8b8FC1He… was signed by northwind-demo.testnet with ed25519:GJ3i28pf…; NEAR checked that signature before inclusion (the RPC's transaction view omits the block hash it covers, so it is not checked again here)
  inclusion   pass    2 outcomes (transaction to event) proven under head 46iMhjiw… at height 281949875
  witnesses   pass    17 of 20 block producers (82.8% of stake) approved head 46iMhjiw… · producer set as the receipt names it (producers 642e4be3adf1…): compare head 46iMhjiw… at height 281949875 with any NEAR node, or pin it
  attestation absent  no model ran for this event
  enclave     absent  no enclave job output in this event
  anchor      pass    NEAR testnet block 276840945 (GFMzEoJ5…) at 2026-11-08T23:14:30.626Z · final under head 281949875
receipt: ok · 4 pass · 0 fail · 3 absent
```

For a6's negotiation (`terms_proposed`, release 3) all seven pass: the Sealed Table's output is signed by the release's key, each of the four model responses' EIP-191 signatures recovers to its recorded signer, and that signer is a model key the enclave marked TDX and GPU verified for the run.

The same file can be checked on the site's [/verify](https://accordweb-production.up.railway.app/verify#receipt) (drop it, or load one of two samples; the check runs in the browser and the file is not sent), in the deal room (the Receipts tab: download a receipt per event, or drop a file to check it in the browser), from an agent (`accord_get_receipt`, `accord_verify_receipt` in `@accord/mcp`), over HTTP (`GET /app/api/receipt/<agreement>/<tx>`) or from code:

```ts
import { ReceiptBuilder, verifyReceipt } from "@accord/sdk";
const [r] = await new ReceiptBuilder({ network: "testnet" }).forTransaction("a13.accord-v2.testnet", "8b8FC1He…");
verifyReceipt(r).ok; // true; pure, no network
```

An outside app, a browser app included, can import the verifier alone: `import { verifyReceipt, receiptsIn } from "@accord/sdk/receipt";`. That entry point is browser-safe: it imports only `@noble/curves`, `@noble/hashes` and `canonicalize`, no near-api-js and no Node built-ins.

## What a receipt holds

| Part | What | From |
| --- | --- | --- |
| `record` | The event (`schema`: `accord.change.v1`, `accord.action.v1` or `accord.inference.v1`; `kind`, `ref`, the event's data as logged, `change` before and after, the `actor`, the `cause` of an automatic change, the block, the release, the job output's sha256) | The NEP-297 log and the transaction |
| `binding_hash` | `sha256:` over JCS (RFC 8785) of `record`, the same canonical form as `terms_hash` and the job signatures | Computed |
| `evidence` | The `EVENT_JSON` line exactly as logged, the transaction as the RPC reports it, the signed job output when the event carries one, the release record | Archival RPC and view calls |
| `inclusion` | A head (a final block's light header with the approvals of the block two after it) and a light-client proof per outcome, from the transaction's own to the receipt that logged the event | `next_light_client_block`, `EXPERIMENTAL_light_client_proof` |
| `witnesses` | The head epoch's block producers with their keys and stake, in approval order | `EXPERIMENTAL_validators_ordered` |
| `attestation` | For a negotiation: the model, the nonce, and the sha256 of NEAR AI's report that the enclave signed | The signed outcome |

A receipt carries only what the chain already shows: commitments and hashes, never a mandate's limits, its instructions or the transcript (claim 5 in `platform/GOAL.md`).

## The seven domains

| Domain | CooL | Accord | `pass` means |
| --- | --- | --- | --- |
| `binding` | sha256 over deterministic CBOR of the record core | sha256 over JCS of the record | The hash matches, and the record is what the evidence says: the logged event and data, the receipt and transaction ids, the block, the actor (for a relayed call, the Delegate action's sender, whose receipt the path proves), the refusal behind an automatic revoke, the attached job output and release |
| `signature` | ML-DSA-65 and Ed25519 by the sealer | The enclave job's ed25519 signature over JCS of its output, against the release's key; each model response's EIP-191 signature recovered; `terms_hash` recomputed | Every signature the file carries verifies. `absent` when the event has no enclave output: the transaction's own signature was checked by NEAR's validators at inclusion and cannot be checked again from the RPC's view (it omits the block hash the signature covers) |
| `inclusion` | RFC 6962 audit path to a signed tree head | NEAR light-client proofs: each outcome's Merkle path to its block's outcome root (the outcome hash covers the logs), and the block's path to the head's block Merkle root | Every outcome from the transaction to the event is in a block under the head, and each is a receipt of the one before |
| `witnesses` | One or more co-signatures on the tree head | The head's approvals by its epoch's block producers, ed25519, more than two thirds of the stake | The approvals verify against the producers the receipt names. Pin the head (`--trust-head`) or the producer set (`--trust-producers`) to trust it without comparing it yourself. `absent` when the receipt names no producers and the head is not pinned |
| `attestation` | An Intel TDX quote whose `report_data` commits to the sealer's key | For a negotiation: the run's gateway and model instances as the Sealed Table verified them (TDX and NVIDIA GPU), in the output the enclave signed; every response's signer is one of those keys | The signed summary says the keys were verified and every response's signer is one of them. `absent` for events where no model ran |
| `enclave` | The quote's measurement pinned, the key derived from it | The output's key is the job key the agreement's release names, from that release's `pubkey` run of the named wasm | The key matches and the output is about this agreement and this event (`terms_hash` and `transcript_hash`, the payee's account and domain, the observation's period and slot) |
| `anchor` | OpenTimestamps in Bitcoin, about hourly | The NEAR block that commits the event, final under the head | The block's height and time come from the proven header |

`ok` is `binding`, `inclusion` and `witnesses` passing with `signature`, `attestation` and `enclave` not failing. A receipt whose head has no producers is not `ok` unless you pinned that head; one whose approvals do not verify is never `ok`, pinned or not. `anchor` does not decide `ok`, as in CooL.

## Limits

- **Trust starts at the head.** A receipt is consistent with itself offline. Whether its head is NEAR's own is what you trust: compare the head's hash at its height with any NEAR node or explorer, or pin it. A forger who made up a head would also have to make up producers with two thirds of the stake and sign its approvals with their keys, since a head with no producers or with approvals that do not verify is not `ok`; the producer set's hash (`producers …` in the witnesses line) shows which set signed, and pinning the set (`--trust-producers`) rules made-up producers out.
- **The release record is read, not proven.** The job keys come from the factory's state when the receipt was built (`evidence.release`). Proving that state offline would need a NEAR state proof, which the receipt does not carry. `make verify` checks the same release online and runs `outlayer-verify` on its `pubkey` runs.
- **A receipt does not carry the run's raw attestation.** Before release 8 only the sha256 of NEAR AI's report is in the signed output. Release 8 runs also bind an evidence file (the report, Intel's collateral and NVIDIA's signed answers; `platform/DECISIONS.md` section 43) that `make verify` fetches by hash and checks offline. A receipt still carries the summary the enclave verified and signed, not the Intel quotes and NVIDIA evidence themselves. A receipt can carry the raw report (`attestation.report`), and the verifier then checks it against the signed sha256; keeping the bytes needs a job change (a release 8 decision).
- **Only events emitted by the agreement contract.** Receipts v1 cover the agreement contract's events. The factory's governance events (`current_release_set`, `config_set`, on accord-v2.testnet since 13 Dec 2026, DECISIONS 40) are logged by the factory account, not an agreement, so v1 builds no receipt for them yet. OutLayer seed rebinding and NEAR AI's own infrastructure changes emit no event, so they have no receipt. The off-chain configuration of Accord's own agent, keeper, relayer and MCP server, and the tender draft's model call, emit no event either; they are sealed into the receipt log instead ([`receipt-log.md`](receipt-log.md)), whose records use the same schema names and binding hash.
- **The transaction's own signature** is NEAR's check at inclusion, not the verifier's (see `signature`). The actor's key is as the RPC reports it.
- **The network is read from the account's name.** `binding` checks that a `testnet` record names a `.testnet` agreement and the reverse; it cannot tell mainnet from a local node, and the head's chain is whatever you compare or pin it against.
- **Caps.** The verifier checks at most `128` block producers, `65` outcomes from a transaction to its event, Merkle paths `64` deep and `1000` receipts in one file: past them `witnesses` or `inclusion` fails, or the file is refused.
- **Building needs an archival RPC for older events.** The builder asks the regular RPCs first, which keep about the last day and a half of transactions and proofs, and an archival node only for what they no longer keep. FastNEAR's public archival RPC lets a keyless caller about `30` requests before it refuses for minutes, and near.org's is deprecated (it answers `-429` to every request on 14 Dec 2026); `NEAR_ARCHIVAL_RPC_URL` or `--archival-rpc` takes your own. The app builds each receipt once and keeps it (in Postgres when it has one), so a slow archive is paid for once per event.
- **No post-quantum signature.** CooL signs with ML-DSA-65 and Ed25519. Accord's signatures are NEAR's ed25519, the jobs' ed25519 and NEAR AI's secp256k1; NEAR has no ML-DSA host function.
- **Not a `cool.receipt.v2`.** The CooL format needs its own sealer key, CBOR encoding and log format; an exporter is a separate decision.
