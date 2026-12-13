//! Each job's optional post-quantum key (release 8): ML-DSA-65 (FIPS 204, the RustCrypto `ml-dsa` crate),
//! derived from the job's own `PROTECTED_<JOB>_SEED` like its ed25519 key:
//! `xi = HKDF-SHA256(ikm = seed, salt = none, info = "accord/<job>/sign-pq/v1")`, 32 bytes, then
//! `ML-DSA.KeyGen_internal(xi)` (FIPS 204 Algorithm 6). No key is configured anywhere: the seed is bound to the
//! release's build, so the build holds both keys.
//!
//! A hybrid output carries both signatures. `sig_pq` is ML-DSA-65's deterministic signature (FIPS 204 Algorithm 2,
//! empty context) over `JCS(output without "sig" and "sig_pq")`; `sig` is then the ed25519 signature over
//! `JCS(output without "sig")`, which covers `sig_pq`. So the contracts, which verify only `sig` (NEAR has no
//! ML-DSA host function), keep their check unchanged, and an off-chain reader checks `sig_pq` with the public key
//! whose sha256 the job's attested `pubkey` run announced (`pq_pubkey_sha256`).
//!
//! The public key (1,952 bytes) does not travel in every output: it would add 2.6 KB to an output the agreement
//! stores. Its sha256 does, in the `pubkey` output and in each signed output, and the key itself is in the run's
//! evidence and in `fixtures/releases/`.

use accord_core::hash::{jcs, sha256};
use base64::{engine::general_purpose::STANDARD, Engine};
use hkdf::Hkdf;
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, Keypair, MlDsa65, Signature, SigningKey, VerifyingKey,
};
use serde_json::{json, Value};
use sha2::Sha256;

pub const SEALED_TABLE_PQ_INFO: &str = "accord/sealed-table/sign-pq/v1";
pub const PAYEE_PQ_INFO: &str = "accord/payee/sign-pq/v1";
pub const OBSERVER_PQ_INFO: &str = "accord/observer/sign-pq/v1";
/// FIPS 204 sizes for ML-DSA-65.
pub const PUBKEY_BYTES: usize = 1952;
pub const SIGNATURE_BYTES: usize = 3309;

pub type PqSigningKey = SigningKey<MlDsa65>;
pub type PqVerifyingKey = VerifyingKey<MlDsa65>;

pub fn pq_signing_key(seed: &[u8; 32], info: &str) -> PqSigningKey {
    let mut xi = [0u8; 32];
    Hkdf::<Sha256>::new(None, seed)
        .expand(info.as_bytes(), &mut xi)
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    SigningKey::<MlDsa65>::from_seed(&xi.into())
}

/// The encoded public key (1,952 bytes).
pub fn pq_pubkey_bytes(key: &PqSigningKey) -> Vec<u8> {
    key.verifying_key().encode().to_vec()
}

/// `hex(sha256(encoded public key))`: what the `pubkey` output and every hybrid output announce.
pub fn pq_pubkey_sha256(key: &PqSigningKey) -> String {
    hex::encode(sha256(&pq_pubkey_bytes(key)))
}

/// The `pubkey` mode's answer with the ML-DSA-65 key named (release 8): `{mode, job, signing_pubkey,
/// pq_pubkey_sha256}` signed by the ed25519 key it announces, as the factory's `store_pubkey` checks.
pub fn pubkey_output(job: &str, ed: &crate::keys::SigningKey, pq: &PqSigningKey) -> Value {
    crate::keys::sign(
        json!({"mode": "pubkey", "job": job, "signing_pubkey": crate::keys::pubkey_string(&ed.verifying_key()),
               "pq_pubkey_sha256": pq_pubkey_sha256(pq)}),
        ed,
    )
}

/// The `pq_pubkey` mode's answer (release 8): the whole ML-DSA-65 public key, `{mode, job, signing_pubkey,
/// pq_pubkey, pq_pubkey_sha256}` signed by the job's ed25519 key. The `pubkey` output names the key only by its
/// sha256 (the releases account pays OutLayer for an answer under 1 KB); this mode publishes the key itself once per
/// release, so a reader can pin it and check `sig_pq` without trusting whoever hands them the key.
pub fn pq_key_output(job: &str, ed: &crate::keys::SigningKey, pq: &PqSigningKey) -> Value {
    use base64::Engine;
    crate::keys::sign(
        json!({"mode": "pq_pubkey", "job": job, "signing_pubkey": crate::keys::pubkey_string(&ed.verifying_key()),
               "pq_pubkey": base64::engine::general_purpose::STANDARD.encode(pq_pubkey_bytes(pq)),
               "pq_pubkey_sha256": pq_pubkey_sha256(pq)}),
        ed,
    )
}

/// The ML-DSA-65 public key a `pq_pubkey` output carries, when it is the right size and hashes to the
/// `pq_pubkey_sha256` the output names.
pub fn pq_key_from_output(output: &Value) -> Option<Vec<u8>> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(output.get("pq_pubkey")?.as_str()?)
        .ok()?;
    let named = output.get("pq_pubkey_sha256")?.as_str()?;
    (bytes.len() == PUBKEY_BYTES
        && accord_core::hash::to_hex(&accord_core::hash::sha256(&bytes)) == named)
        .then_some(bytes)
}

/// The bytes `sig_pq` signs: `JCS(output without "sig" and "sig_pq")`.
pub fn pq_signed_bytes(output: &Value) -> Vec<u8> {
    let mut v = output.clone();
    if let Value::Object(m) = &mut v {
        m.remove("sig");
        m.remove("sig_pq");
    }
    jcs(&v)
}

/// `output` with `pq_pubkey_sha256` and `sig_pq` set, then `sig` (ed25519 over everything but `sig`).
pub fn sign_hybrid(mut output: Value, ed: &crate::keys::SigningKey, pq: &PqSigningKey) -> Value {
    if let Value::Object(m) = &mut output {
        m.insert("pq_pubkey_sha256".into(), json!(pq_pubkey_sha256(pq)));
    }
    let sig = pq
        .expanded_key()
        .sign_deterministic(&pq_signed_bytes(&output), &[])
        .expect("an empty context is valid, and the rejection loop is bounded by the crate");
    if let Value::Object(m) = &mut output {
        m.insert("sig_pq".into(), json!(STANDARD.encode(sig.encode())));
    }
    crate::keys::sign(output, ed)
}

/// `sig_pq` verifies under the encoded public key `pubkey`, over `JCS(output without "sig" and "sig_pq")`, and the
/// output's `pq_pubkey_sha256` names that key.
pub fn verify_pq(output: &Value, pubkey: &[u8]) -> bool {
    if output.get("pq_pubkey_sha256").and_then(Value::as_str)
        != Some(hex::encode(sha256(pubkey)).as_str())
    {
        return false;
    }
    let Ok(enc) = EncodedVerifyingKey::<MlDsa65>::try_from(pubkey) else {
        return false;
    };
    let vk = VerifyingKey::<MlDsa65>::decode(&enc);
    let Some(sig) = output
        .get("sig_pq")
        .and_then(Value::as_str)
        .and_then(|s| STANDARD.decode(s).ok())
        .and_then(|b| EncodedSignature::<MlDsa65>::try_from(b.as_slice()).ok())
        .and_then(|e| Signature::<MlDsa65>::decode(&e))
    else {
        return false;
    };
    vk.verify_with_context(&pq_signed_bytes(output), &[], &sig)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{signing_key, verify, PAYEE_SIGN_INFO};

    const SEED: [u8; 32] = [7; 32];

    #[test]
    fn derivation_is_deterministic_and_separated() {
        let a = pq_signing_key(&SEED, PAYEE_PQ_INFO);
        assert_eq!(
            pq_pubkey_bytes(&a),
            pq_pubkey_bytes(&pq_signing_key(&SEED, PAYEE_PQ_INFO))
        );
        assert_ne!(
            pq_pubkey_bytes(&a),
            pq_pubkey_bytes(&pq_signing_key(&SEED, OBSERVER_PQ_INFO))
        );
        assert_ne!(
            pq_pubkey_bytes(&a),
            pq_pubkey_bytes(&pq_signing_key(&[8; 32], PAYEE_PQ_INFO))
        );
        assert_eq!(pq_pubkey_bytes(&a).len(), PUBKEY_BYTES);
    }

    #[test]
    fn hybrid_output_verifies_both_ways_and_tamper_breaks_both() {
        let ed = signing_key(&SEED, PAYEE_SIGN_INFO);
        let pq = pq_signing_key(&SEED, PAYEE_PQ_INFO);
        let pk = pq_pubkey_bytes(&pq);
        let out = sign_hybrid(
            json!({"mode": "prove", "domain": "example.com", "n": 1}),
            &ed,
            &pq,
        );
        assert_eq!(
            STANDARD
                .decode(out["sig_pq"].as_str().unwrap())
                .unwrap()
                .len(),
            SIGNATURE_BYTES
        );
        assert!(
            verify(&out, &ed.verifying_key()),
            "ed25519 covers sig_pq too"
        );
        assert!(verify_pq(&out, &pk));
        // deterministic: the same output signs to the same bytes
        assert_eq!(
            out,
            sign_hybrid(
                json!({"mode": "prove", "domain": "example.com", "n": 1}),
                &ed,
                &pq
            )
        );
        let mut changed = out.clone();
        changed["n"] = json!(2);
        assert!(!verify(&changed, &ed.verifying_key()));
        assert!(!verify_pq(&changed, &pk));
        // a sig_pq swapped in from another output breaks the ed25519 signature
        let other = sign_hybrid(
            json!({"mode": "prove", "domain": "example.org", "n": 1}),
            &ed,
            &pq,
        );
        let mut swapped = out.clone();
        swapped["sig_pq"] = other["sig_pq"].clone();
        assert!(!verify(&swapped, &ed.verifying_key()));
        assert!(!verify_pq(&swapped, &pk));
        // another key, or a key the output does not name, does not verify
        let foreign = pq_pubkey_bytes(&pq_signing_key(&[9; 32], PAYEE_PQ_INFO));
        assert!(!verify_pq(&out, &foreign));
        assert!(!verify_pq(&out, &pk[..100]));
    }

    /// The vector `@accord/sdk` checks with another ML-DSA-65 implementation (`@noble/post-quantum`), so the
    /// enclave's signatures and the readers' checks agree on FIPS 204 and on the signed bytes. It is deterministic;
    /// `ACCORD_WRITE_PQ_VECTOR=1` rewrites it.
    #[test]
    fn the_cross_implementation_vector_is_current() {
        use base64::Engine;
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let ed = signing_key(&SEED, PAYEE_SIGN_INFO);
        let pq = pq_signing_key(&SEED, PAYEE_PQ_INFO);
        let out = sign_hybrid(
            json!({"mode": "prove", "agreement": "a1.accord-v2.testnet", "rating": "allow", "n": 1}),
            &ed,
            &pq,
        );
        let vector = json!({
            "about": "ML-DSA-65 (FIPS 204, empty context, deterministic) hybrid output from accord-jobkit::pq; seed [7; 32], payee keys",
            "pq_pubkey": b64(&pq_pubkey_bytes(&pq)),
            "signing_pubkey": crate::keys::pubkey_string(&ed.verifying_key()),
            "output": out,
            "pq_key_output": pq_key_output("payee", &ed, &pq),
        });
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/jobs/pq/vector.json"
        );
        let text = serde_json::to_string_pretty(&vector).unwrap() + "\n";
        if std::env::var("ACCORD_WRITE_PQ_VECTOR").is_ok() {
            std::fs::create_dir_all(std::path::Path::new(path).parent().unwrap()).unwrap();
            std::fs::write(path, &text).unwrap();
        }
        // compared as JSON values: key order follows serde_json's `preserve_order`, which another workspace crate
        // turns on, so the text differs between `cargo test -p accord-jobkit` and `cargo test --workspace`
        let kept: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(path).expect("run with ACCORD_WRITE_PQ_VECTOR=1"),
        )
        .unwrap();
        assert_eq!(kept, vector);
    }
}
