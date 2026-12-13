//! The run's evidence file (release 8, `accord.evidence.v1`, INTERFACES.md 7.1): everything the attestation checks
//! read, so they can be run again later without NEAR AI, Intel's PCCS or NVIDIA answering, and after NEAR AI has
//! moved to other instances.
//!
//! - `report`: NEAR AI's report, the exact bytes the job verified (`sha256(report) == model.report_sha256`);
//! - `collateral`: the Intel collateral each quote verified with (signed by Intel, so it can come from anywhere);
//! - `nras`: NVIDIA's answer for each model instance (`instance`: its index in `model_attestations`), with the
//!   published key that verified its token;
//! - `pq_pubkey`: the Sealed Table's ML-DSA-65 public key, whose sha256 the output's `pq_pubkey_sha256` names.
//!
//! The file is too large for the signed output (NEAR AI's report alone is about 450 KB) and for chain state, so the
//! output carries `model.evidence_sha256`, the sha256 of the file's exact bytes, under both signatures. The bytes
//! go to a content-addressed store (`EVIDENCE_STORE`) that needs no trust: anyone serving bytes with that sha256
//! serves this run's evidence, and anything else is refused by the hash. Storing is best effort: a run whose
//! upload fails still binds the hash, and its evidence is then lost (the verifier says `absent`, never `ok`).
//!
//! The store accepts a file only with the job's ed25519 signature over `accord-evidence-v1:<sha256>`, checked
//! against the releases' Sealed Table keys, so it holds nothing but files a Sealed Table build made.

use crate::attest::{Attestation, Evidence};
use crate::host::{post, Host};
use accord_core::hash::sha256;
use accord_jobkit::keys::{pubkey_string, SigningKey};
use base64::{engine::general_purpose::STANDARD, Engine};
use dcap_qvl::QuoteCollateralV3;
use ed25519_dalek::Signer;
use serde_json::{json, Map, Value};

pub const SCHEMA: &str = "accord.evidence.v1";
/// The content-addressed store, compiled in like every other endpoint the job calls.
pub const EVIDENCE_STORE: &str = "https://useaccord.tech/app/api/evidence";
/// The store's own cap (the app refuses more); the job never sends more.
pub const MAX_EVIDENCE: usize = 4 << 20;
/// No upload starts after this much of the run: OutLayer stops the job at 100 s, and a late upload must never cost
/// the run its answer.
pub const UPLOAD_DEADLINE_MS: u64 = 60_000;

/// Where the file goes: always [`EVIDENCE_STORE`] inside OutLayer; the native local runner may point it elsewhere
/// with `ACCORD_EVIDENCE_STORE` (a local app), since the store is not trusted either way.
pub fn store_url() -> String {
    #[cfg(not(all(target_arch = "wasm32", target_os = "wasi")))]
    if let Ok(u) = std::env::var("ACCORD_EVIDENCE_STORE") {
        if !u.trim().is_empty() {
            return u.trim().to_string();
        }
    }
    EVIDENCE_STORE.to_string()
}

pub struct Sidecar {
    pub bytes: Vec<u8>,
    pub sha256: String,
}

/// What the store's signature covers.
pub fn upload_message(sha256_hex: &str) -> String {
    format!("accord-evidence-v1:{sha256_hex}")
}

fn collateral_json(c: &QuoteCollateralV3) -> Value {
    json!({
        "pck_crl_issuer_chain": c.pck_crl_issuer_chain,
        "root_ca_crl": hex::encode(&c.root_ca_crl),
        "pck_crl": hex::encode(&c.pck_crl),
        "tcb_info_issuer_chain": c.tcb_info_issuer_chain,
        "tcb_info": c.tcb_info,
        "tcb_info_signature": hex::encode(&c.tcb_info_signature),
        "qe_identity_issuer_chain": c.qe_identity_issuer_chain,
        "qe_identity": c.qe_identity,
        "qe_identity_signature": hex::encode(&c.qe_identity_signature),
    })
}

pub struct Run<'a> {
    pub agreement: &'a str,
    pub request_nonce: &'a str,
    pub release: u64,
    pub model: &'a str,
    pub fetched_at: u64,
}

/// The evidence file for one run, or `None` when the attestation kept nothing (the local stand-in).
pub fn build(run: &Run, a: &Attestation, pq_pubkey: &[u8]) -> Option<Sidecar> {
    let ev: &Evidence = a.evidence.as_ref()?;
    let mut m = Map::new();
    m.insert("schema".into(), json!(SCHEMA));
    m.insert("job".into(), json!("sealed_table"));
    m.insert("agreement".into(), json!(run.agreement));
    m.insert("request_nonce".into(), json!(run.request_nonce));
    m.insert("release".into(), json!(run.release));
    m.insert("model".into(), json!(run.model));
    m.insert("nonce".into(), json!(a.nonce));
    m.insert("fetched_at".into(), json!(run.fetched_at));
    m.insert("report_sha256".into(), json!(a.report_sha256));
    match std::str::from_utf8(&ev.report) {
        Ok(text) => m.insert("report".into(), json!(text)),
        Err(_) => m.insert("report_base64".into(), json!(STANDARD.encode(&ev.report))),
    };
    let collateral: Map<String, Value> = ev
        .collateral
        .iter()
        .map(|(k, c)| (k.clone(), collateral_json(c)))
        .collect();
    m.insert("collateral".into(), Value::Object(collateral));
    let nras: Vec<Value> = ev
        .nras
        .iter()
        .map(|n| json!({"instance": n.instance, "signing_address": n.signing_address, "answer": n.answer, "jwk": n.jwk}))
        .collect();
    m.insert("nras".into(), json!(nras));
    m.insert("pq_pubkey".into(), json!(STANDARD.encode(pq_pubkey)));
    let bytes = serde_json::to_vec(&Value::Object(m)).ok()?;
    let sha = hex::encode(sha256(&bytes));
    Some(Sidecar { bytes, sha256: sha })
}

/// Sends the file to the store, signed by the job's key. Best effort: the caller ignores the result beyond logging.
pub fn upload(host: &dyn Host, url: &str, key: &SigningKey, sc: &Sidecar) -> Result<(), String> {
    if sc.bytes.len() > MAX_EVIDENCE {
        return Err(format!(
            "evidence is {} bytes, over the store's cap",
            sc.bytes.len()
        ));
    }
    let sig = STANDARD.encode(key.sign(upload_message(&sc.sha256).as_bytes()).to_bytes());
    let signer = pubkey_string(&key.verifying_key());
    let r = host.send(&post(
        url,
        &[
            ("Content-Type", "application/json"),
            ("x-accord-evidence-signer", &signer),
            ("x-accord-evidence-signature", &sig),
            ("x-accord-evidence-sha256", &sc.sha256),
        ],
        sc.bytes.clone(),
        4096,
    ))?;
    match r.status {
        200 | 201 => Ok(()),
        s => Err(format!("evidence store HTTP {s}")),
    }
}
