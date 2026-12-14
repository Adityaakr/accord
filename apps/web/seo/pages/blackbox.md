Black Box · a flight recorder for AI agents

# Know what your AI agent actually did.

Black Box is a flight recorder for AI agents. It replays every step your agent took in an Accord deal, in order, and checks each step in your browser against public records on the NEAR blockchain. If a step was edited or reordered, it shows up red.

[Open app](/blackbox/app) [Watch a real replay](/blackbox/a153.accord-v2.testnet)

You let an AI agent negotiate or pay for you. Afterwards, how do you know what it did, and that nobody changed the story?

/blackbox/a153.accord-v2.testnet

Deal [a153.accord-v2.testnet](https://testnet.nearblocks.io/address/a153.accord-v2.testnet) A real "Try a deal" room on NEAR testnet, 13 Dec 2026: 33 steps from opening to settlement.

Edited or reordered? All 33 steps checked. None was edited or reordered. 33 entries · 33 pass · 0 fail · 0 not checked

- 01 Room created 17:31:14 UTC [tx](https://testnet.nearblocks.io/txns/8meZp8cuGf4pu9HQCEA19HUntQdvz7PP1E52fiLv2dwN) checked

- 02 Terms proposed by the Sealed Table 17:32:08 UTC 32.00 tUSDC · 3 items [tx](https://testnet.nearblocks.io/txns/Fju89ncGdpncb7NgJHa6PNekHxx47R2kQYebim6rvK42) checked

- 03 Agent key installed 17:32:46 UTC [tx](https://testnet.nearblocks.io/txns/QbXdjXpiWgqu1udLT5ZabvPTaGYDAsoR6VqGaYxfxui) checked

- 04 Agent paid item 1 17:33:17 UTC 11.00 tUSDC [tx](https://testnet.nearblocks.io/txns/ExURhrofwCkjr1zDzWDMpzMBdTa39PcR5N76TN13cipd) checked

- 05 Redirected payment refused 17:34:11 UTC ERR_PAYEE_MISMATCH [tx](https://testnet.nearblocks.io/txns/BgPhxGZUQhYgJD7os4bpQPY3FWs48vjyR7Rs4haNtJUV) checked The record matches its fingerprint binding checked The transaction is in the block it names inclusion checked NEAR's block producers approved that block witnesses checked The block is final on NEAR anchor · block 281,982,912 checked

- 06 Agent key revoked 17:34:24 UTC [tx](https://testnet.nearblocks.io/txns/GqWMqrxiaZiCTbmKtB48QbCLtQW5GpB4weKxsbnRfjni) checked

- 07 Settled 17:34:45 UTC 32.00 tUSDC paid [tx](https://testnet.nearblocks.io/txns/GNTN3iYG5DnyRcRr5UgxS42Zecxc2bazF2SrQcGYpYfe) checked

7 of 33 steps shown. The contract refused the redirected payment, then the buyer revoked the agent's key. [Open the full replay](/blackbox/a153.accord-v2.testnet)

How it works

## Three steps. No account.

- 01 Pick a deal Open the app and paste a deal's id, or pick a recent one. No account, no wallet, nothing to install.

- 02 Watch the replay Every step appears in the order it happened: the deal opened, the terms agreed, each payment, any payment the contract refused, the agent's key switched off.

- 03 See the verdict Each step gets a color, and you can open it to see why. checked It matches the public record it names. failed It does not match, for example it was edited or reordered. couldn't check It could not be checked here yet. The step says why.

Who it's for

## For anyone who has to trust what an agent did.

- People who use AI agents See what your agent did for you, step by step, and check it yourself in your browser instead of taking its word for it.

- Businesses that hire agents Send a client or partner one file. They can check it on their own computer, even offline, with no account.

- Auditors and disputes When a payment is questioned, replay the deal: which payments went out, which were refused and why, in the order it happened.

What a pass proves

## What a green check means, and what it cannot tell you.

### A green check means

- The step really happened on NEAR, in the block it names, and says exactly what the blockchain says.

- The agent's notes (what it meant to do, what came back) are the ones sealed at the time, once a public checkpoint on NEAR covers them. Change or reorder one and it fails.

- The check ran on your own device: no account, no key, nothing uploaded.

### It cannot tell you

- Whether the file holds every step. A missing on-chain step is named when the blockchain can be read; a missing agent note is not caught.

- Whether a service recorded everything it did. Only that what it recorded has not changed since.

- Anything private. The deal's limits, instructions and negotiation stay out of the recording, which holds only fingerprints (hashes) of them.

- That the check starts from NEAR's own block. Compare that block's hash with any NEAR explorer to be sure.

Check one yourself

## Don't take our word for it.

### In your browser

Open any deal's recording. Every step is checked on your device as it loads.

[Open app](/blackbox/app)

### With a file

Export a recording from its page and send it to anyone. Dropped on a recording page or on [/verify](/verify#receipt), it is checked there and never uploaded. Change one byte and that step fails.

### From the command line

From platform/ in the repository, with no key:

accord blackbox build --agreement a153.accord-v2.testnet --out a153.json accord blackbox verify a153.json

On the example's file the last line reads blackbox: ok · 33 entries · 33 pass · 0 fail · 0 not checked. Edit one byte of a record and that entry fails and the command exits 1.

Technical details for developers receipts, the receipt log, notary checkpoints, attestation

What a recording holds accord.blackbox.v1

- 01 On-chain events Every event the agreement contract emitted, each an accord.receipt.v1: the event, its transaction and NEAR light-client proofs to a head approved by the block producers the receipt names checked

- 02 Agent records What the demo agent read and meant to do before it signed, what came back, its decision for each inbox message, and the configuration Accord's services ran under, from the hash-chained receipt log checked

- 03 Notary checkpoints The log's head, written on NEAR by Accord's keeper on notary.accord-v2.testnet. Whoever checks a recording reads them from there at that moment, never from the file or the app, so a rewritten log shows. Without that read, or for a record sealed after the newest checkpoint, the anchor reads not checked checked

- 04 Attestation evidence For a negotiation: the model keys the enclave verified (TDX and GPU) in the output it signed, and the sha256 of NEAR AI's report. From release 8 the signed output also binds the sha256 of the run's evidence file (the report, Intel's collateral, NVIDIA's answers), linked from the entry: make verify re-runs those checks from the file, the browser does not partial

What a pass proves

- 01 Each on-chain entry is in a NEAR block approved by the block producers its receipt names, and says what the chain says: change one byte of its record and its binding check fails.

- 02 Each agent record hashes to the binding hash its log entry holds, and the entries chain to a head the notary holds on NEAR: an edited or reordered record the file holds fails, even one re-sealed and re-chained, once a checkpoint read from the notary covers it.

- 03 A left-out record is caught by the completeness checks: the agreement's on-chain events are read and each one without a receipt in the file is named as missing, and when every entry of the log slice has its record in the file, a log record left out inside the slice is caught. Offline the on-chain check reads not checked; other rooms' entries, served as links only, and records outside the slice are not covered.

- 04 Every check runs in your browser, or with the CLI: no account, no key, nothing uploaded. The only reads are the notary's checkpoints, a view call to NEAR, and the agreement's event list from the app.

What it does not prove

- 01 That the head is NEAR's own: compare its block hash with any NEAR node or explorer, or pin it with --trust-head.

- 02 That the file holds every record: whoever made it chose which receipts and log records to include, and only a record it holds can fail. The completeness checks catch a left-out on-chain receipt when they can read the chain, and a left-out log record only inside a log slice whose every entry has its record.

- 03 That a service sealed everything it did, or ran the configuration it sealed. The log proves only that what was sealed has not changed since.

- 04 That the log was not rewritten before a notary checkpoint covered it: a record sealed after the newest checkpoint, or checked with no notary read, reads not checked. Checkpoints copied inside a file are never taken as the notary's word.

- 05 Anything about a mandate's limits, the instructions or the negotiation transcript: a recording carries commitments and hashes, never those.

The claims and their limits are the same as everywhere else on this site.[Security](/security)[The format](https://github.com/Adityaakr/accord/blob/main/docs/blackbox.md)

Replay a deal and check it yourself.

[Open app](/blackbox/app)
