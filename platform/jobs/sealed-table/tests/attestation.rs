//! NEAR AI attestation verification, offline, from a real report recorded with its Intel collateral and NVIDIA
//! verdict (`tests/live.rs record_attestation`), plus tamper cases: each check must catch its own change.
//! Also the response-signature check with a synthetic signer (no test holds NEAR AI's model key).

mod common;

use accord_sealed_table::attest;
use accord_sealed_table::host::HttpResponse;
use accord_sealed_table::nearai;
use common::*;
use k256::ecdsa::SigningKey;
use serde_json::{json, Value};
use sha3::{Digest, Keccak256};

fn recording() -> Value {
    serde_json::from_slice(&std::fs::read(fixture_path("attestation.recorded.json")).unwrap())
        .unwrap()
}

fn replay_with(edit: impl Fn(&mut Value) + 'static) -> attest::Attestation {
    let rec = recording();
    let mut host = Replay::new(&rec);
    host.edit = Box::new(move |url, body| {
        if !url.contains("/attestation/report") {
            return body;
        }
        let mut v: Value = serde_json::from_slice(&body).unwrap();
        edit(&mut v);
        serde_json::to_vec(&v).unwrap()
    });
    attest::attest(&host, "unused", rec["model"].as_str().unwrap()).unwrap()
}

#[test]
fn the_recorded_report_verifies_offline() {
    let a = replay_with(|_| {});
    assert!(a.gateway.tdx_ok, "{:?}", a.gateway.failures);
    assert_eq!(a.gateway.compose_hash.len(), 64);
    // recorded 13 Dec 2026: NEAR AI served the model from two instances sharing one signing key
    assert_eq!(a.candidates.len(), 2);
    for c in &a.candidates {
        assert!(c.verified_model(), "{:?}", c.failures);
        assert_eq!(c.gpu_ok, Some(true));
        assert!(
            c.signing_public_key.is_some(),
            "the E2EE key hashes to the attested address"
        );
    }
    let c = &a.candidates[0];
    assert_eq!(a.verified_signers(), vec![c.signing_address.clone()]);
}

#[test]
fn the_run_keeps_what_it_checked() {
    let a = replay_with(|_| {});
    let ev = a
        .evidence
        .as_ref()
        .expect("a fetched report keeps its evidence");
    assert_eq!(
        hex::encode(accord_core::hash::sha256(&ev.report)),
        a.report_sha256,
        "the kept bytes are the bytes the hash names"
    );
    assert_eq!(ev.nras.len(), 2, "one NVIDIA answer per model instance");
    for n in &ev.nras {
        assert_eq!(n.jwk["crv"], "P-384");
        let jwt = n.answer[0][1].as_str().unwrap();
        let claims =
            attest::verify_es384(jwt, &n.jwk).expect("the kept key verifies the kept token");
        assert_eq!(claims["x-nvidia-overall-att-result"], true);
        assert_eq!(claims["eat_nonce"].as_str().unwrap(), a.nonce);
    }
    assert!(!ev.collateral.is_empty());
    for c in ev.collateral.values() {
        assert!(
            c.pck_certificate_chain.is_none(),
            "the PCK chain travels in each quote"
        );
        assert!(!c.tcb_info.is_empty());
    }
}

/// The recording with NRAS's answer for the first model instance edited.
fn replay_nras(edit: impl Fn(&mut Value) + 'static) -> attest::Attestation {
    let rec = recording();
    let mut host = Replay::new(&rec);
    let seen = std::cell::Cell::new(false);
    host.edit = Box::new(move |url, body| {
        if !url.contains("nras.attestation.nvidia.com/v3/attest") || seen.replace(true) {
            return body;
        }
        let mut v: Value = serde_json::from_slice(&body).unwrap();
        edit(&mut v);
        serde_json::to_vec(&v).unwrap()
    });
    attest::attest(&host, "unused", rec["model"].as_str().unwrap()).unwrap()
}

fn jwt_parts(v: &Value) -> Vec<String> {
    v[0][1]
        .as_str()
        .unwrap()
        .split('.')
        .map(String::from)
        .collect()
}

fn b64(v: &Value) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(v).unwrap())
}

fn claims_of(p: &str) -> Value {
    use base64::Engine;
    serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(p)
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn a_token_nvidia_did_not_sign_is_refused() {
    // the payload rewritten (overall result false to true would need it; here the nonce), signature kept
    let a = replay_nras(|v| {
        let p = jwt_parts(v);
        let mut claims = claims_of(&p[1]);
        claims["jti"] = json!("edited");
        v[0][1] = json!(format!("{}.{}.{}", p[0], b64(&claims), p[2]));
    });
    let c = &a.candidates[0];
    assert_eq!(c.gpu_ok, Some(false));
    assert!(
        c.failures.iter().any(|f| f.contains("does not verify")),
        "{:?}",
        c.failures
    );
    assert!(a.candidates[1].verified_model());
}

#[test]
fn a_token_naming_an_unpublished_key_is_refused() {
    let a = replay_nras(|v| {
        let p = jwt_parts(v);
        let header = json!({"kid": "nv-eat-kid-made-up", "alg": "ES384"});
        v[0][1] = json!(format!("{}.{}.{}", b64(&header), p[1], p[2]));
    });
    let c = &a.candidates[0];
    assert!(!c.verified_model());
    assert!(
        c.failures
            .iter()
            .any(|f| f.contains("is not one NVIDIA publishes")),
        "{:?}",
        c.failures
    );
}

#[test]
fn a_token_for_another_nonce_or_outside_its_window_is_refused() {
    let claims =
        json!({"iss": attest::NRAS_ISSUER, "eat_nonce": "ab".repeat(32), "nbf": 1000, "exp": 5000});
    assert!(attest::nras_claims_ok(&claims, &"ab".repeat(32), 2000).is_ok());
    assert!(attest::nras_claims_ok(&claims, &"cd".repeat(32), 2000)
        .unwrap_err()
        .contains("nonce"));
    assert!(attest::nras_claims_ok(&claims, &"ab".repeat(32), 9000)
        .unwrap_err()
        .contains("window"));
    assert!(attest::nras_claims_ok(&claims, &"ab".repeat(32), 100)
        .unwrap_err()
        .contains("window"));
    let mut other = claims.clone();
    other["iss"] = json!("https://example.com");
    assert!(attest::nras_claims_ok(&other, &"ab".repeat(32), 2000)
        .unwrap_err()
        .contains("issuer"));
    let mut no_exp = claims.clone();
    no_exp.as_object_mut().unwrap().remove("exp");
    assert!(attest::nras_claims_ok(&no_exp, &"ab".repeat(32), 2000).is_err());
}

fn first_candidate(v: &mut Value) -> &mut Value {
    &mut v["model_attestations"][0]
}

#[test]
fn a_changed_compose_file_fails_mrconfigid() {
    let a = replay_with(|v| {
        let c = first_candidate(v);
        let mut tcb: Value = match &c["info"]["tcb_info"] {
            Value::String(s) => serde_json::from_str(s).unwrap(),
            other => other.clone(),
        };
        tcb["app_compose"] = json!(format!("{} ", tcb["app_compose"].as_str().unwrap()));
        c["info"]["tcb_info"] = tcb;
    });
    let c = &a.candidates[0];
    assert!(!c.verified_model());
    assert!(
        c.failures.iter().any(|f| f.contains("MRCONFIGID")),
        "{:?}",
        c.failures
    );
    assert!(a.verified_signers().is_empty());
}

#[test]
fn a_changed_event_fails_the_rtmr3_replay() {
    let a = replay_with(|v| {
        let c = first_candidate(v);
        let mut log: Value = match &c["event_log"] {
            Value::String(s) => serde_json::from_str(s).unwrap(),
            other => other.clone(),
        };
        let e = log
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|e| e["imr"] == 3)
            .unwrap();
        e["event_payload"] = json!("00");
        e["digest"] = json!("");
        c["event_log"] = log;
    });
    assert!(
        a.candidates[0].failures.iter().any(|f| f.contains("RTMR3")),
        "{:?}",
        a.candidates[0].failures
    );
}

#[test]
fn another_signer_is_not_bound_by_the_quote() {
    let a = replay_with(|v| {
        for c in v["model_attestations"].as_array_mut().unwrap() {
            c["signing_address"] = json!("0x00000000000000000000000000000000000000bb");
        }
        v["gateway_attestation"]["signing_address"] =
            json!("0x00000000000000000000000000000000000000aa");
    });
    assert!(a.candidates[0]
        .failures
        .iter()
        .any(|f| f.contains("report_data")));
    assert!(!a.gateway.tdx_ok);
    assert!(a.verified_signers().is_empty());
}

#[test]
fn a_stale_report_does_not_bind_this_nonce() {
    // The report as recorded, but the job asked with another nonce: the quote binds the recorded one.
    let mut rec = recording();
    rec["log"][0]["random"] = json!("ab".repeat(32));
    let url = rec["log"][1]["http"]["url"].as_str().unwrap().to_string();
    let old = url.split("nonce=").nth(1).unwrap().to_string();
    rec["log"][1]["http"]["url"] = json!(url.replace(&old, &"ab".repeat(32)));
    let host = Replay::new(&rec);
    let a = attest::attest(&host, "unused", rec["model"].as_str().unwrap()).unwrap();
    assert!(!a.gateway.tdx_ok);
    assert!(a
        .gateway
        .failures
        .iter()
        .any(|f| f.contains("report_data") || f.contains("nonce")));
    assert!(!a.candidates[0].verified_model());
}

#[test]
fn a_debug_or_quoteless_part_is_rejected() {
    let a = replay_with(|v| {
        first_candidate(v)
            .as_object_mut()
            .unwrap()
            .remove("intel_quote");
    });
    assert!(!a.candidates[0].tdx_ok);
}

// Response signatures, with a synthetic model key standing in for NEAR AI's.

fn address(key: &SigningKey) -> String {
    let p = key.verifying_key().to_encoded_point(false);
    format!(
        "0x{}",
        hex::encode(&Keccak256::digest(&p.as_bytes()[1..])[12..])
    )
}

fn eip191(key: &SigningKey, text: &str) -> String {
    let d = Keccak256::new()
        .chain_update(format!("\x19Ethereum Signed Message:\n{}", text.len()))
        .chain_update(text.as_bytes());
    let (sig, rid) = key.sign_digest_recoverable(d).unwrap();
    let mut b = sig.to_bytes().to_vec();
    b.push(27 + rid.to_byte());
    format!("0x{}", hex::encode(b))
}

/// A NEAR AI stand-in: answers the completion, then signs `model:sha256(req):sha256(resp)` with `key`.
fn signing_host(key: SigningKey, kind: &'static str, tamper_response: bool) -> TestHost {
    let resp_body = br#"{"id":"chatcmpl-x1","choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":9,"completion_tokens":3}}"#.to_vec();
    let state = std::cell::RefCell::new(String::new());
    TestHost::new(move |req| {
        if req.url.ends_with("/chat/completions") {
            let rh = hex::encode(accord_core::hash::sha256(req.body.as_ref().unwrap()));
            let mut served = resp_body.clone();
            let sh = hex::encode(accord_core::hash::sha256(&served));
            *state.borrow_mut() = format!("z-ai/glm-5.3-flash:{rh}:{sh}");
            if tamper_response {
                served.push(b' ');
            }
            return Ok(HttpResponse {
                status: 200,
                headers: vec![],
                body: served,
            });
        }
        let text = state.borrow().clone();
        Ok(json_response(
            200,
            &json!({"text": text, "signature": eip191(&key, &text),
            "signing_address": address(&key), "signing_algo": "ecdsa", "signature_kind": kind}),
        ))
    })
}

#[test]
fn a_signed_response_is_accepted_only_from_a_verified_signer_over_the_exact_bytes() {
    let key = SigningKey::from_bytes(&[5u8; 32].into()).unwrap();
    let addr = address(&key);
    let body = b"{\"model\":\"z-ai/glm-5.3-flash\"}".to_vec();
    let ok = nearai::complete(
        &signing_host(key.clone(), "provider_tee", false),
        "k",
        "z-ai/glm-5.3-flash",
        body.clone(),
        std::slice::from_ref(&addr),
    )
    .unwrap();
    assert_eq!(ok.record.signer, addr);
    assert_eq!(ok.content, "{\"ok\":true}");
    assert_eq!((ok.prompt_tokens, ok.completion_tokens), (9, 3));
    // Several verified instances share the signing key: the report lists the address once per instance.
    let shared = nearai::complete(
        &signing_host(key.clone(), "provider_tee", false),
        "k",
        "z-ai/glm-5.3-flash",
        body.clone(),
        &[addr.clone(), addr.clone(), addr.clone()],
    )
    .unwrap();
    assert_eq!(shared.record.signer, addr);
    // Not a verified candidate.
    let e = nearai::complete(
        &signing_host(key.clone(), "provider_tee", false),
        "k",
        "z-ai/glm-5.3-flash",
        body.clone(),
        &["0x00000000000000000000000000000000000000cc".into()],
    );
    assert!(e.unwrap_err().contains("verified model key"));
    // Signed by the gateway, not the model.
    let e = nearai::complete(
        &signing_host(key.clone(), "gateway", false),
        "k",
        "z-ai/glm-5.3-flash",
        body.clone(),
        std::slice::from_ref(&addr),
    );
    assert!(e.unwrap_err().contains("kind"));
    // The bytes received differ from the bytes signed.
    let e = nearai::complete(
        &signing_host(key, "provider_tee", true),
        "k",
        "z-ai/glm-5.3-flash",
        body,
        &[addr],
    );
    assert!(e.unwrap_err().contains("exact bytes"));
}

/// One signing key on several instances counts once when all of them verified, and not at all when an instance
/// that did not verify reports it too.
#[test]
fn a_signing_key_shared_by_instances_counts_only_when_all_of_them_verified() {
    let part = |addr: &str, ok: bool| attest::PartResult {
        signing_address: addr.into(),
        tdx_ok: ok,
        gpu_ok: Some(true),
        compose_hash: String::new(),
        signing_public_key: None,
        failures: Vec::new(),
    };
    let report = |candidates: Vec<attest::PartResult>| attest::Attestation {
        nonce: String::new(),
        report_sha256: String::new(),
        gateway: part("0xgateway", true),
        candidates,
        local: false,
        evidence: None,
    };
    let all = report(vec![
        part("0xAA", true),
        part("0xaa", true),
        part("0xaa", true),
    ]);
    assert_eq!(all.verified_signers(), vec!["0xaa".to_string()]);
    let two_keys = report(vec![
        part("0xaa", true),
        part("0xbb", true),
        part("0xaa", true),
    ]);
    assert_eq!(
        two_keys.verified_signers(),
        vec!["0xaa".to_string(), "0xbb".to_string()]
    );
    let one_unverified = report(vec![
        part("0xaa", true),
        part("0xaa", false),
        part("0xbb", true),
    ]);
    assert_eq!(one_unverified.verified_signers(), vec!["0xbb".to_string()]);
}
