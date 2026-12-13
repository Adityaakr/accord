# The receipt log: off-chain changes and model calls, sealed and anchored on NEAR

What an agent may do inside an agreement is enforced and recorded on chain; [`receipts.md`](receipts.md) (`accord.receipt.v1`) turns any of those events into a file anyone can check. Some changes happen off chain: how Accord's own agent and keeper are configured, what the relayer will pay gas for, which model and prompt answered the tender draft, what the demo agent decided for each message, who changed a member's role. The receipt log records those where they happen.

Format and fields: [`platform/INTERFACES.md`](../platform/INTERFACES.md) section 15a. Why it is built this way: [`platform/DECISIONS.md`](../platform/DECISIONS.md) section 42.

## How it works

1. **Seal where it happens.** Each service turns the change into a record (`accord.change.v1`, `accord.inference.v1` or `accord.action.v1`) holding hashes, account ids and outcomes, never a mandate, a prompt, a key, a visitor's message or an email address. `binding_hash` is sha256 over its JCS form, as in `accord.receipt.v1`; with `ACCORD_RECEIPT_KEY` set the service signs it (ed25519).
2. **Chain it.** Each entry carries the hash of the entry before it, and its own hash covers its record and signature. In Postgres a trigger refuses any update, delete or truncate of the log (`ERR_APPEND_ONLY`), and the same triggers stop `org_audit`, finished `agent_actions` and processed inbox messages from being rewritten.
3. **Anchor it.** Every `RECEIPT_CHECKPOINT_SECS` (default 600), when the log grew, the keeper writes the newest entry hash to the notary contract (`contracts/notary`, no access key, no owner; on testnet `notary.accord-v2.testnet`). The contract keeps every checkpoint, accepts only a later position, and keeps a second head at the newest held position as a `log_fork` event.

| Sealed | Where | Record |
| --- | --- | --- |
| The agent's configuration (planner, `AGENT_PREFLIGHT`, its key, the `/try` re-arm and tender settings) and the literal planner's source hash | `services/agent` at boot, when changed | `accord.change.v1`, `params` and `prompt` |
| The keeper's configuration and the notary it checkpoints on | `services/keeper` at boot, when changed | `accord.change.v1`, `params` |
| What the relayer will carry | `app/src/server/relay.ts`, when changed | `accord.change.v1`, `policy` |
| The tender draft's NEAR AI call: model, prompt template hash, request and response hashes, NEAR AI's signature over them | `app/src/server/tenderdraft.ts`, every call | `accord.inference.v1` |
| The demo agent's intent before it signs and the outcome after | `@accord/store` agent actions | `accord.action.v1` |
| The agent's decision for each inbox message, with the message's hash | `@accord/store` inbox | `accord.action.v1` |
| Org role changes (`agent-permission`, before and after) and other org audit entries | `@accord/store` orgs | `accord.change.v1`, `accord.action.v1` |
| The MCP server's tool set, agent key and model, and each call to a tool that signs (the agent's payment inputs hashed; a mandate or sealed bid price is not) | `@accord/mcp` with `ACCORD_RECEIPT_LOG=<file>` | `accord.change.v1`, `accord.action.v1` |

## Check it

From `platform/`, with `DATABASE_URL` set (or the local JSON store):

```bash
make receipt-log
```

prints `binding`, `signature`, `chain` and `anchor` and ends `receipt-log: ok · <n> entries · head <hash>…`. With `ACCORD_NOTARY` and `KEEPER_ACCOUNT` set (the hosted keeper: `ACCORD_NOTARY=notary.accord-v2.testnet KEEPER_ACCOUNT=accord-keeper.testnet`) it also reads every checkpoint the notary holds for the keeper. `OUT=ops.jsonl make receipt-log` exports the log; anyone can then check it offline:

```bash
accord log verify ops.jsonl --trust-key ed25519:<sealer key> --notary <notary account> --account <keeper account>
```

An edited record fails `binding` at its position; a removed, inserted or reordered entry fails `chain`; a log rewritten from the first entry fails `anchor` at the first checkpoint it no longer reaches. The notary keeps every checkpoint and both commands check the log against all of them, so a rewrite that a later checkpoint then covered still fails at the older ones.

## Limits

- It proves that what was sealed has not changed since it was checkpointed. It does not prove a service sealed everything it did, or ran the configuration it sealed.
- Entries after the newest checkpoint read `pending`: whoever runs the store could rewrite them until the next checkpoint.
- The sealing key is a server key from `.env`, not a key held in an enclave.
- NEAR AI's signature on a tender draft is kept as evidence; its signer is not yet checked against an attestation report for these calls (the Sealed Table's own calls are, inside the enclave).
- The notary runs on NEAR testnet only, at `notary.accord-v2.testnet` (deployed 13 Dec 2026 by `make deploy-notary`, [transaction](https://testnet.nearblocks.io/txns/8Ve7Tp2QL8CXTuuLmoGe4Tq7KEqn5c4bdqFP9uJ1AZGu); no access key; code sha256 `2486de83…`). The hosted keeper (`accord-keeper.testnet`) checkpoints on it: its first checkpoint, `accord-ops` at seq 2, landed on 13 Dec 2026 ([transaction](https://testnet.nearblocks.io/txns/8xs1ga7ozMqdUEvjdTVF2x8jeUeoxA64UAzfZdkBhhYx)), and `make receipt-log` against the hosted store printed `anchor    pass · checkpoint at 2 on notary.accord-v2.testnet (1 checked)` and `receipt-log: ok · 3 entries`. The hosted services set no `ACCORD_RECEIPT_KEY` yet, so `signature` reads `absent`: entries are chained and anchored but not signed.
