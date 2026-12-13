//! Adversarial review of the factory (griefing and unbounded growth, I16). `FINDING` tests assert the fixed
//! behaviour, so they fail at HEAD 1196775; comments say what HEAD does.

use super::*;
use near_sdk::test_utils::VMContextBuilder;
use near_sdk::testing_env;
use near_sdk::PromiseResult;

fn acc(s: &str) -> AccountId {
    s.parse().unwrap()
}
const FACTORY: &str = "accord-v1.testnet";
const KEY: &str = "ed25519:6E8sCci9badyRkXb3JoRpBj5p8C6Tw41ELDZoiihKEtp";

fn ctx(pred: &str, deposit: NearToken, results: Vec<PromiseResult>) {
    let mut b = VMContextBuilder::new();
    b.current_account_id(acc(FACTORY))
        .predecessor_account_id(acc(pred))
        .signer_account_id(acc(pred))
        .attached_deposit(deposit)
        .account_balance(NearToken::from_near(100))
        .prepaid_gas(Gas::from_tgas(300));
    testing_env!(
        b.build(),
        near_sdk::test_vm_config(),
        near_sdk::RuntimeFeesConfig::test(),
        Default::default(),
        results
    );
}

fn jr() -> JobRelease {
    JobRelease {
        project: "p".into(),
        wasm_hash: "w".into(),
        signing_pubkey: KEY.parse().unwrap(),
        pubkey_task_id: 1,
    }
}

fn factory() -> Factory {
    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    let mut f = Factory::new(
        Config {
            owner: acc("owner.testnet"),
            token: acc("usdc.testnet"),
            outlayer: acc("outlayer.testnet"),
            keeper: acc("keeper.testnet"),
            create_deposit: U128(2 * 10u128.pow(24)),
            demo_allowed: true,
        },
        Base64VecU8(vec![]),
    );
    f.releases.insert(
        1,
        Release {
            version: 1,
            mode: ReleaseMode::Global,
            code_hash: Base58CryptoHash::from([0u8; 32]),
            sealed_table: jr(),
            payee: jr(),
            observer: jr(),
            mandate_pubkey: "02".repeat(33),
            model: "m".into(),
            published_at: 0,
        },
    );
    f.current = Some(1);
    f
}

fn demo_params() -> serde_json::Value {
    json!({
        "mode": "demo", "timelock_secs": 120, "claim_delay_secs": 120, "grace_secs": 600,
        "min_acceptance_window_secs": 60, "max_acceptance_window_secs": 604800, "require_two_sided": true,
        "observation_grace_secs": 60, "refusal_limit": 5, "refusal_window_secs": 3600,
        "agent_allowance": "500000000000000000000000",
    })
}

fn valid_args(vendor: &str) -> CreateArgs {
    CreateArgs {
        params: demo_params(),
        ..args(vendor)
    }
}

fn args(vendor: &str) -> CreateArgs {
    CreateArgs {
        kind: "procurement".into(),
        title: "x".repeat(120),
        vendor: acc(vendor),
        vendor_authority: acc("auth.testnet"),
        canaries: (0..8).map(|i| acc(&format!("canary{i}.testnet"))).collect(),
        // Below the live minimums.
        params: json!({"mode": "live", "timelock_secs": 1}),
    }
}

/// Fixed (was a finding, I16): a creation with bad parameters is refused before its record is written, so failing
/// creations on purpose cannot grow the factory's storage.
#[test]
fn review_failed_creations_grow_factory_storage_at_its_expense() {
    let mut f = factory();
    let before = env::storage_usage();
    let deposit = NearToken::from_near(2);
    for _ in 0..20 {
        ctx("griefer.testnet", deposit, vec![]);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            f.create_agreement(args("vendor.testnet"))
        }));
        assert!(r.is_err(), "bad params are refused before the batch");
    }
    assert_eq!(f.agreements.len(), 0);
    assert_eq!(env::storage_usage(), before, "no record was written");
}

/// FINDING (I16, integrity): a registered agreement reports every `PayeeMismatch` / `Canary` refusal's recipient, and
/// the factory keeps one `reports` entry per distinct account with no bound on the number of accounts. An agreement
/// whose buyer controls the agent (reinstalling keys after each refusal-limit revoke) can grow the factory's state
/// without limit and make any account show up as "reported". Fixed behaviour: a per-agreement cap.
#[test]
fn review_one_agreement_can_report_unbounded_distinct_accounts() {
    let mut f = factory();
    let agreement = acc(&format!("a1.{FACTORY}"));
    f.registry.insert(agreement.clone(), 1);
    let before = env::storage_usage();
    for i in 0..200u64 {
        ctx(agreement.as_str(), NearToken::from_near(0), vec![]);
        f.report_recipient(acc(&format!("victim{i}.testnet")), i);
    }
    f.reports.flush();
    let reported = (0..200u64)
        .filter(|i| !f.reports(acc(&format!("victim{i}.testnet"))).is_empty())
        .count();
    eprintln!(
        "one agreement reported {reported} accounts, +{} bytes",
        env::storage_usage() - before
    );
    assert!(
        reported <= MAX_REPORTS_PER_AGREEMENT as usize,
        "one agreement filed {reported} reports"
    );
}

/// What held: ids are never reused after a failed creation, and only the releases account can store a pubkey.
#[test]
fn review_ids_not_reused_and_store_pubkey_gated() {
    let mut f = factory();
    ctx("buyer.testnet", NearToken::from_near(2), vec![]);
    let _ = f.create_agreement(valid_args("vendor.testnet"));
    ctx(
        FACTORY,
        NearToken::from_near(0),
        vec![PromiseResult::Failed],
    );
    let _ = f.on_agreement_created(1, U128(2 * 10u128.pow(24)));
    ctx("buyer.testnet", NearToken::from_near(2), vec![]);
    let _ = f.create_agreement(valid_args("vendor.testnet"));
    assert_eq!(f.agreements.len(), 2);
    assert_eq!(
        f.agreements.get(1).unwrap().account.as_str(),
        "a2.accord-v1.testnet"
    );
    assert!(f.agreement(1).is_none(), "a failed id is not listed");

    ctx("mallory.testnet", NearToken::from_near(0), vec![]);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        f.store_pubkey("payee".into(), "p".into(), "w".into(), "{}".into())
    }));
    assert!(r.is_err());
    ctx("mallory.testnet", NearToken::from_near(0), vec![]);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        f.report_recipient(acc("x.testnet"), 1)
    }));
    assert!(r.is_err(), "only registered agreements report");
}

// ---------------------------------------------------------------------------------------------------------------
// Security review fixes (9 Nov 2026, DECISIONS.md section 25). Each asserts the fixed behaviour.
// ---------------------------------------------------------------------------------------------------------------

/// The actions of the receipts the last call scheduled.
fn actions() -> Vec<near_sdk::mock::MockAction> {
    near_sdk::test_utils::get_created_receipts()
        .into_iter()
        .flat_map(|r| r.actions)
        .collect()
}

/// L2-5 (finding 9): the settlement authority must be a different key from the vendor ("a change by one key alone"
/// is ruled out, ARCHITECTURE.md sections 3 and 12). The factory never checked it.
#[test]
fn audit_the_vendor_may_not_be_its_own_authority() {
    let mut f = factory();
    ctx("buyer.testnet", NearToken::from_near(2), vec![]);
    let mut a = valid_args("vendor.testnet");
    a.vendor_authority = acc("vendor.testnet");
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.create_agreement(a)));
    assert!(r.is_err(), "vendor == vendor_authority was accepted");
}

/// L3-F1 (finding 9): `params` was forwarded raw to `new`, so unknown padding passed the factory's typed check and
/// could make `new` (30 Tgas) run out of gas after the record was written. Fixed: the typed params are forwarded.
#[test]
fn audit_only_the_typed_params_reach_the_agreement() {
    let mut f = factory();
    ctx("buyer.testnet", NearToken::from_near(2), vec![]);
    let mut a = valid_args("vendor.testnet");
    a.params["pad"] = json!(vec![0u8; 1000]);
    let _ = f.create_agreement(a);
    let init = actions()
        .into_iter()
        .find_map(|a| match a {
            near_sdk::mock::MockAction::FunctionCallWeight {
                method_name, args, ..
            } if method_name == b"new" => Some(String::from_utf8(args).unwrap()),
            _ => None,
        })
        .expect("new is called");
    assert!(!init.contains("pad"), "unknown params were forwarded");
    assert!(init.contains("\"refusal_limit\":5"));
}

/// L3-F2 (finding 9): every creation grew the factory's storage at the factory's expense (the whole deposit went
/// to the agreement). Fixed: the factory keeps the stake for what the creation stores, its callback included, and
/// passes the rest on.
#[test]
fn audit_creation_storage_is_paid_by_the_caller() {
    let mut f = factory();
    let before = env::storage_usage();
    let deposit = NearToken::from_near(2);
    ctx("buyer.testnet", deposit, vec![]);
    let _ = f.create_agreement(valid_args("vendor.testnet"));
    let sent = actions()
        .into_iter()
        .find_map(|a| match a {
            near_sdk::mock::MockAction::Transfer { deposit, .. } => Some(deposit),
            _ => None,
        })
        .expect("the batch transfers the deposit");
    ctx(
        FACTORY,
        NearToken::from_near(0),
        vec![PromiseResult::Successful(vec![])],
    );
    let _ = f.on_agreement_created(1, U128(sent.as_yoctonear()));
    f.agreements.flush();
    f.registry.flush();
    f.by_party.flush();
    let grew = u128::from(env::storage_usage() - before);
    let kept = deposit.as_yoctonear() - sent.as_yoctonear();
    assert!(
        kept >= grew * env::storage_byte_cost().as_yoctonear(),
        "factory stored {grew} bytes and kept {kept} yocto"
    );
    assert!(
        sent >= NearToken::from_millinear(1_900),
        "the agreement still gets almost all of it"
    );
}

/// A failed creation refunds what the agreement would have received; the factory keeps the stake for the record
/// it wrote (ids are never reused).
#[test]
fn audit_a_failed_creation_refunds_all_but_the_record_stake() {
    let mut f = factory();
    ctx("buyer.testnet", NearToken::from_near(2), vec![]);
    let _ = f.create_agreement(valid_args("vendor.testnet"));
    let sent = actions()
        .into_iter()
        .find_map(|a| match a {
            near_sdk::mock::MockAction::Transfer { deposit, .. } => Some(deposit),
            _ => None,
        })
        .unwrap();
    ctx(
        FACTORY,
        NearToken::from_near(0),
        vec![PromiseResult::Failed],
    );
    let _ = f.on_agreement_created(1, U128(sent.as_yoctonear()));
    let refund = actions()
        .into_iter()
        .find_map(|a| match a {
            near_sdk::mock::MockAction::Transfer { deposit, .. } => Some(deposit),
            _ => None,
        })
        .unwrap();
    assert_eq!(refund, sent);
}

/// L2-6 / L3-F6 (finding 8): the owner's sensitive methods need exactly 1 yoctoNEAR, which only a full-access key
/// can attach.
#[test]
fn audit_owner_methods_need_one_yocto() {
    let needs =
        |f: &mut dyn FnMut()| match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
            Ok(_) => false,
            Err(e) => e
                .downcast_ref::<String>()
                .is_some_and(|m| m.contains("1 yoctoNEAR")),
        };
    let mut f = factory();
    let cfg = f.config.clone();
    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    assert!(needs(&mut || f.set_config(cfg.clone())));
    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    assert!(needs(
        &mut || f.block_recipient(acc("x.testnet"), "https://e".into())
    ));
    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    assert!(needs(&mut || f.publish_release(
        2,
        ReleaseMode::Global,
        Base58CryptoHash::from([0u8; 32]),
        None,
        TaskIds {
            sealed_table: 1,
            payee: 1,
            observer: 1
        },
        "m".into(),
    )));
    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.set_config(cfg);
}

// ---------------------------------------------------------------------------------------------------------------
// Factory governance on the record (13 Dec 2026, DECISIONS.md section 40). The owner's changes that decide what
// every new agreement runs each emit an event, and each needs a full-access key.
// ---------------------------------------------------------------------------------------------------------------

/// The `data` of every `accord` event the last call logged with this name.
fn events(name: &str) -> Vec<Value> {
    near_sdk::test_utils::get_logs()
        .iter()
        .filter_map(|l| l.strip_prefix("EVENT_JSON:"))
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|e| e["standard"] == "accord" && e["event"] == name)
        .map(|e| e["data"][0].clone())
        .collect()
}

fn one_yocto_refused(f: &mut dyn FnMut()) -> bool {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(_) => false,
        Err(e) => e
            .downcast_ref::<String>()
            .is_some_and(|m| m.contains("1 yoctoNEAR")),
    }
}

fn panics(f: &mut dyn FnMut()) -> bool {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err()
}

fn release(version: u32, model: &str) -> Release {
    Release {
        version,
        mode: ReleaseMode::Global,
        code_hash: Base58CryptoHash::from([version as u8; 32]),
        sealed_table: JobRelease {
            project: "owner/accord-sealed-table".into(),
            wasm_hash: format!("sealed{version}"),
            signing_pubkey: KEY.parse().unwrap(),
            pubkey_task_id: 10,
        },
        payee: jr(),
        observer: jr(),
        mandate_pubkey: "03".repeat(33),
        model: model.into(),
        published_at: 0,
    }
}

/// Switching the current release is the one place the model and the job builds change for every new agreement.
/// It was silent and needed no deposit; it now takes exactly 1 yoctoNEAR and emits `current_release_set` with the
/// whole release and the version it replaced.
#[test]
fn governance_set_current_release_needs_one_yocto_and_emits_the_release() {
    let mut f = factory();
    f.releases.insert(2, release(2, "z-ai/glm-next"));

    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    assert!(one_yocto_refused(&mut || f.set_current_release(2)));
    assert_eq!(
        f.current,
        Some(1),
        "a call without the deposit changed nothing"
    );

    ctx("mallory.testnet", NearToken::from_yoctonear(1), vec![]);
    assert!(panics(&mut || f.set_current_release(2)), "only the owner");

    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    assert!(panics(&mut || f.set_current_release(9)), "unknown release");

    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.set_current_release(2);
    assert_eq!(f.current, Some(2));
    let ev = events("current_release_set");
    assert_eq!(ev.len(), 1);
    let e = &ev[0];
    assert_eq!(e["version"], 2);
    assert_eq!(e["previous"], 1);
    assert_eq!(e["model"], "z-ai/glm-next");
    assert_eq!(e["mode"], "Global");
    assert_eq!(
        e["code_hash"],
        json!(Base58CryptoHash::from([2u8; 32])),
        "the agreement code new deals get"
    );
    assert_eq!(e["mandate_pubkey"], "03".repeat(33));
    assert_eq!(e["sealed_table"]["wasm_hash"], "sealed2");
    assert_eq!(e["sealed_table"]["project"], "owner/accord-sealed-table");
    assert_eq!(e["sealed_table"]["signing_pubkey"], KEY);
    assert_eq!(e["sealed_table"]["pubkey_task_id"], 10);
    assert_eq!(e["payee"]["wasm_hash"], "w");
    assert_eq!(e["observer"]["wasm_hash"], "w");

    // The first switch on a fresh factory names no previous release.
    f.current = None;
    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.set_current_release(1);
    assert_eq!(events("current_release_set")[0]["previous"], Value::Null);
}

/// The keeper, the OutLayer account, the token, the creation deposit and the demo switch decide who drives and runs
/// every new agreement. `set_config` changed them with no event; it now emits `config_set` with the config before
/// and after.
#[test]
fn governance_set_config_emits_before_and_after() {
    let mut f = factory();
    let before = f.config.clone();
    let mut after = before.clone();
    after.keeper = acc("keeper2.testnet");
    after.outlayer = acc("outlayer2.testnet");
    after.demo_allowed = false;

    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.set_config(after.clone());
    let ev = events("config_set");
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0]["before"], json!(before));
    assert_eq!(ev[0]["after"], json!(after));
    assert_eq!(ev[0]["before"]["keeper"], "keeper.testnet");
    assert_eq!(ev[0]["after"]["keeper"], "keeper2.testnet");
    assert_eq!(ev[0]["after"]["outlayer"], "outlayer2.testnet");
    assert_eq!(ev[0]["after"]["demo_allowed"], false);
    assert_eq!(f.config.keeper, acc("keeper2.testnet"));

    // A refused change leaves no event.
    let mut stolen = after.clone();
    stolen.owner = acc("mallory.testnet");
    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    assert!(panics(&mut || f.set_config(stolen.clone())), "owner fixed");
    ctx("mallory.testnet", NearToken::from_yoctonear(1), vec![]);
    assert!(
        panics(&mut || f.set_config(after.clone())),
        "only the owner"
    );
}

/// Unblocking an account takes it off the curated list every agreement's buyer reads; it now needs a full-access key,
/// like `block_recipient`.
#[test]
fn governance_unblock_recipient_needs_one_yocto() {
    let mut f = factory();
    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.block_recipient(acc("scam.testnet"), "https://evidence".into());
    assert!(f.blocked(acc("scam.testnet")).is_some());

    ctx("owner.testnet", NearToken::from_near(0), vec![]);
    assert!(one_yocto_refused(
        &mut || f.unblock_recipient(acc("scam.testnet"))
    ));
    assert!(f.blocked(acc("scam.testnet")).is_some(), "still blocked");

    ctx("mallory.testnet", NearToken::from_yoctonear(1), vec![]);
    assert!(panics(&mut || f.unblock_recipient(acc("scam.testnet"))));

    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.unblock_recipient(acc("scam.testnet"));
    assert!(f.blocked(acc("scam.testnet")).is_none());
    assert_eq!(events("recipient_unblocked")[0]["account"], "scam.testnet");
}

/// `release_published` named only the version, mode and code hash; the model and the job builds were readable from
/// state alone. It now carries the model, the mandate key and each job's project, wasm hash, signing key and
/// `pubkey` task id, the same data as `release(version)`.
#[test]
fn governance_release_published_names_the_model_and_job_builds() {
    let mut f = factory();
    for (job, wasm_hash, mandate) in [
        ("sealed_table", "aa11", Some("02".repeat(33))),
        ("payee", "bb22", None),
        ("observer", "cc33", None),
    ] {
        f.pending.insert(
            job.into(),
            PendingJob {
                project: format!("owner/accord-{job}"),
                wasm_hash: wasm_hash.into(),
                signing_pubkey: KEY.parse().unwrap(),
                mandate_pubkey: mandate,
                output: "{}".into(),
            },
        );
    }
    ctx("owner.testnet", NearToken::from_yoctonear(1), vec![]);
    f.publish_release(
        2,
        ReleaseMode::Global,
        Base58CryptoHash::from([7u8; 32]),
        None,
        TaskIds {
            sealed_table: 101,
            payee: 102,
            observer: 103,
        },
        "z-ai/glm-5.3-flash".into(),
    );
    let ev = events("release_published");
    assert_eq!(ev.len(), 1);
    let e = &ev[0];
    assert_eq!(e["version"], 2);
    assert_eq!(e["mode"], "Global");
    assert_eq!(e["code_hash"], json!(Base58CryptoHash::from([7u8; 32])));
    assert_eq!(e["model"], "z-ai/glm-5.3-flash");
    assert_eq!(e["mandate_pubkey"], "02".repeat(33));
    for (job, wasm_hash, task) in [
        ("sealed_table", "aa11", 101),
        ("payee", "bb22", 102),
        ("observer", "cc33", 103),
    ] {
        assert_eq!(e[job]["project"], format!("owner/accord-{job}"));
        assert_eq!(e[job]["wasm_hash"], wasm_hash);
        assert_eq!(e[job]["signing_pubkey"], KEY);
        assert_eq!(e[job]["pubkey_task_id"], task);
    }
    // The event is the stored release, field for field (bar `published_at`, which the event's block gives).
    let mut stored = json!(f.release(2).unwrap());
    stored.as_object_mut().unwrap().remove("published_at");
    assert_eq!(e, &stored);
    assert!(
        events("current_release_set").is_empty(),
        "publishing does not switch"
    );
    assert_eq!(f.current, Some(1));
}
