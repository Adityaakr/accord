Verify

# Verify an agreement.

Check any Accord agreement from public data, or one event from a receipt file. No account, no keys.

Examples

Agreement [a6.accord-v2.testnet](https://testnet.nearblocks.io/address/a6.accord-v2.testnet)

Verdict 7 ok · 7 checks, recorded for a6.accord-v2.testnet

Quick reads from testnet 5 of 5 reads ok

- 01 Agreement [a6.accord-v2.testnet](https://testnet.nearblocks.io/address/a6.accord-v2.testnet) · by [accord-v2.testnet](https://testnet.nearblocks.io/address/accord-v2.testnet) ok

- 02 Contract code [Release 3](https://testnet.nearblocks.io/txns/7m8pj7u2D5aAXJ3RPbPWkhShKpJxwWHhPSpRrKr9nPVh) · [8wMuMRre…](https://testnet.nearblocks.io/address/a6.accord-v2.testnet?tab=contract) ok

- 03 Access keys [None; the agent is revoked](https://testnet.nearblocks.io/address/a6.accord-v2.testnet?tab=accesskeys) ok

- 04 Recipient [halcyon-mm.testnet](https://testnet.nearblocks.io/address/halcyon-mm.testnet) · [v1 proof](https://testnet.nearblocks.io/txns/FBQnqtKXs5B5zn1A4F1yCDUmACYMqsi2zM2uez6YxDis) ok

- 05 Record Executing · [16.50 of 35.50 paid](https://testnet.nearblocks.io/txns/2k57zg7iE44muCGRbcc2JTVmy5uGHHyCePXNPmcWCKEQ) · [1 refusal](https://testnet.nearblocks.io/txns/AB9HLnWvkzNL418ygx8AVArinPnAK3jqxt4haAjsk8fs) ok

Sealed outcome, model attestation and release attestation are checked by make verify and in the app. [Open in the app](/app/verify/a6.accord-v2.testnet)[The command](/docs/cli)

Full check · make verify Recorded for a6.accord-v2.testnet

[make verify DEAL=a6.accord-v2.testnet](/docs/cli)

- 01 Contract code [Matches the published release](https://testnet.nearblocks.io/txns/7m8pj7u2D5aAXJ3RPbPWkhShKpJxwWHhPSpRrKr9nPVh) ok

- 02 Agreement keys [No full-access key](https://testnet.nearblocks.io/address/a6.accord-v2.testnet?tab=accesskeys) ok

- 03 Sealed outcome [Signed inside the enclave](https://testnet.nearblocks.io/txns/GfX5qKq35rvtUVkp9nBPgw3kkzDSXx6hfY2H5cb3wfHW) ok

- 04 Enclave release [The three job runs, proven by outlayer-verify](https://github.com/out-layer/outlayer-verify) ok

- 05 Model attestation [TDX quotes and GPU evidence verified now, with a fresh nonce; the run was signed with a key verified there](https://testnet-api.outlayer.ai/attestations/by-request/13596) ok

- 06 Recipient [Proven on the vendor's domain](https://testnet.nearblocks.io/txns/6koRbw5QDYTgVU52Fe1vH755QGLPwZabQhF1kTk5rup6) ok

- 07 Record [Payments match the receipts](https://testnet.nearblocks.io/txns/2k57zg7iE44muCGRbcc2JTVmy5uGHHyCePXNPmcWCKEQ) ok

7 ok [a6.accord-v2.testnet](https://testnet.nearblocks.io/address/a6.accord-v2.testnet) recorded Show raw output accord verify · a6.accord-v2.testnet code code hash 8wMuMRre… = release 3 (global by hash) · no deploy method · ok keys 0 keys · none · no full access · ok sealed outcome signature ok · commitments match · agreement matches · ok release sealed-table run 13682 = task 28492 · wasm 7c832ce9… · outlayer-verify proven · payee run 13672 = task 28478 · wasm 24071443… · outlayer-verify proven · observer run 13683 = task 28493 · wasm 8240179a… · outlayer-verify proven · ok model z-ai/glm-5.3-flash · attestation report fetched with fresh nonce b8b1d06f… · TDX quote verified for the gateway and 3 model instances (Intel collateral, TCB UpToDate, not debug, signer and nonce bound, compose and RTMR3 match) · GPU evidence accepted by NVIDIA NRAS for each · the run's responses were signed by 0x3b75…fa0c, a key verified here · the report is the model as served now; the run's own attestation is bound in the signed outcome (sealed check) · ok payee halcyon-mm.testnet · proof accordweb-production.up.railway.app signed by the release's payee key · authority approved · buyer accepted · active · ok record 1 payment · 1 refusal (1 in the log) · 0 exceptions · 0 set aside · 0 observation conflicts · receipts match paid · ok verify: 7 checks ok

Receipt checked in this browser · the file is not sent

Drop a receipt file, or choose one One event of an agreement as an `accord.receipt.v1` file, from `accord receipt build` or a deal room's Receipts tab, or a whole Black Box recording.

Samples a13 agent key revoked a6 negotiation, all seven

A pass means the file is consistent with itself: the event, its transaction and the proofs up to a head block approved by the block producers the file names. Whether that head is NEAR's own is what you trust: compare its hash with any NEAR node or explorer. [What each check proves](https://github.com/Adityaakr/accord/blob/main/docs/receipts.md)
