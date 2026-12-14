Black Box

# Open a recording.

Paste a deal's id, or pick one below, to replay every step its AI agent took. Each step is checked in your browser: green is checked, red failed, grey could not be checked here.

Example [a153 33 events, one refused payment, 13 Dec 2026](/blackbox/a153.accord-v2.testnet)

Recent agreements the app did not answer

The app's list of agreements could not be read from this page right now. Type an agreement id above, or open the example.

Opening one records it live: its transactions, one receipt each, and the receipt log's records about it, read from the app's public routes and checked here as they arrive.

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

The claims and their limits are the same as everywhere else on this site.[About Black Box](/blackbox)[Security](/security)[The format](https://github.com/Adityaakr/accord/blob/main/docs/blackbox.md)

Check it yourself from platform/, no key

accord blackbox build --agreement a153.accord-v2.testnet --out a153.json

accord blackbox verify a153.json

On the example's file (export it from its page) the last line reads blackbox: ok · 33 entries · 33 pass · 0 fail · 0 not checked. Edit one byte of a record and that entry fails and the command exits 1. The same file opens on [/verify](/verify#receipt)

Show it on your site static, links to the recording

<a href="https://accordweb-production.up.railway.app/blackbox/a153.accord-v2.testnet" title="Replay and check this agent's recording"><img src="https://accordweb-production.up.railway.app/blackbox/badge.svg" alt="Recorded by Accord Black Box" width="214" height="28"></a>

[![Recorded by Accord Black Box](https://accordweb-production.up.railway.app/blackbox/badge.svg)](https://accordweb-production.up.railway.app/blackbox/a153.accord-v2.testnet)

The badge is a fixed picture: it never shows a result. It links to /blackbox/a153.accord-v2.testnet, where the recording is checked in the visitor's own browser.
