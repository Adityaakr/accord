//! The receipt log's anchor (INTERFACES.md section 15a). Accord's services keep an append-only, hash-chained log of
//! what happens off chain (configuration changes, model calls, agent decisions); this contract records the newest
//! head of each log, per account, so a log rewritten later no longer reaches a head NEAR finalized. It has no owner
//! and no method that changes a checkpoint already recorded: a later checkpoint of the same log must have a higher
//! sequence number, and a different head at a recorded sequence number is kept as a `log_fork` event, never stored.
//! Every accepted checkpoint is a `log_checkpoint` event, so the full history stays in the chain's receipts.

use near_sdk::store::LookupMap;
use near_sdk::{env, near, AccountId, NearToken, Promise};

/// The longest log name: lowercase letters, digits, `-`, `_` and `.`.
pub const MAX_LOG_LEN: usize = 64;

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq)]
pub struct Checkpoint {
    pub seq: u64,
    /// The log's entry hash at `seq`, 64 lowercase hex.
    pub head: String,
    pub block: u64,
    /// Block timestamp, nanoseconds.
    pub at: u64,
}

#[near(contract_state)]
pub struct Notary {
    heads: LookupMap<String, Checkpoint>,
}

impl Default for Notary {
    fn default() -> Self {
        Self {
            heads: LookupMap::new(b"h"),
        }
    }
}

fn key(account: &AccountId, log: &str) -> String {
    format!("{account}|{log}")
}

fn emit(event: &str, data: serde_json::Value) {
    let line = serde_json::json!({"standard": "accord", "version": "1.0.0", "event": event, "data": [data]});
    env::log_str(&format!("EVENT_JSON:{line}"));
}

fn valid_log(log: &str) -> bool {
    !log.is_empty()
        && log.len() <= MAX_LOG_LEN
        && log.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
        })
}

fn valid_head(head: &str) -> bool {
    head.len() == 64
        && head
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[near]
impl Notary {
    /// Records `head` as the caller's log `log` at `seq`. The first checkpoint of a log pays for its storage from the
    /// attached deposit (the rest is refunded); later ones overwrite a record of the same size and need none.
    #[payable]
    pub fn checkpoint(&mut self, log: String, seq: u64, head: String) -> Checkpoint {
        assert!(valid_log(&log), "ERR_BAD_LOG");
        assert!(valid_head(&head), "ERR_BAD_HEAD");
        let account = env::predecessor_account_id();
        let k = key(&account, &log);
        let deposit = env::attached_deposit();
        if let Some(prev) = self.heads.get(&k) {
            if seq == prev.seq && head != prev.head {
                // two heads at one position: the log forked. Kept as evidence; the first head stands.
                emit(
                    "log_fork",
                    serde_json::json!({"account": account, "log": log, "seq": seq, "head": prev.head, "other": head}),
                );
                let prev = prev.clone();
                refund(&account, deposit);
                return prev;
            }
            assert!(seq > prev.seq, "ERR_SEQ_NOT_AFTER");
        }
        let before = env::storage_usage();
        let c = Checkpoint {
            seq,
            head: head.clone(),
            block: env::block_height(),
            at: env::block_timestamp(),
        };
        self.heads.insert(k, c.clone());
        self.heads.flush();
        let grown = env::storage_usage().saturating_sub(before);
        let cost = env::storage_byte_cost().saturating_mul(u128::from(grown));
        assert!(
            deposit >= cost,
            "ERR_STORAGE_DEPOSIT: attach {} yoctoNEAR",
            cost.as_yoctonear()
        );
        refund(&account, deposit.saturating_sub(cost));
        emit(
            "log_checkpoint",
            serde_json::json!({"account": account, "log": log, "seq": seq, "head": head}),
        );
        c
    }

    pub fn get_checkpoint(&self, account: AccountId, log: String) -> Option<Checkpoint> {
        self.heads.get(&key(&account, &log)).cloned()
    }
}

fn refund(to: &AccountId, amount: NearToken) {
    if !amount.is_zero() {
        Promise::new(to.clone()).transfer(amount).detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use near_sdk::test_utils::{get_logs, VMContextBuilder};
    use near_sdk::testing_env;

    const H1: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const H2: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn ctx(who: &str, deposit: NearToken, height: u64) {
        testing_env!(VMContextBuilder::new()
            .predecessor_account_id(who.parse().unwrap())
            .attached_deposit(deposit)
            .block_height(height)
            .build());
    }

    fn enough() -> NearToken {
        NearToken::from_millinear(10)
    }

    #[test]
    fn records_and_advances_a_head() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        let c = n.checkpoint("accord-ops".into(), 4, H1.into());
        assert_eq!((c.seq, c.block), (4, 10));
        assert!(get_logs()[0].contains("\"event\":\"log_checkpoint\""));
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 11);
        n.checkpoint("accord-ops".into(), 9, H2.into());
        let got = n
            .get_checkpoint("keeper.testnet".parse().unwrap(), "accord-ops".into())
            .unwrap();
        assert_eq!((got.seq, got.head.as_str()), (9, H2));
    }

    #[test]
    #[should_panic(expected = "ERR_SEQ_NOT_AFTER")]
    fn refuses_to_go_back() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 9, H1.into());
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 11);
        n.checkpoint("accord-ops".into(), 3, H2.into());
    }

    #[test]
    fn keeps_the_first_head_and_records_a_fork() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 5, H1.into());
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 11);
        let c = n.checkpoint("accord-ops".into(), 5, H2.into());
        assert_eq!(c.head, H1);
        assert!(get_logs()[0].contains("\"event\":\"log_fork\""));
        assert_eq!(
            n.get_checkpoint("keeper.testnet".parse().unwrap(), "accord-ops".into())
                .unwrap()
                .head,
            H1
        );
    }

    #[test]
    fn the_same_position_twice_is_refused() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 5, H1.into());
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 11);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            n.checkpoint("accord-ops".into(), 5, H1.into())
        }));
        assert!(r.is_err(), "the same position twice is not an advance");
    }

    #[test]
    fn logs_are_per_account() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 5, H1.into());
        ctx("mallory.testnet", enough(), 11);
        n.checkpoint("accord-ops".into(), 1, H2.into());
        assert_eq!(
            n.get_checkpoint("keeper.testnet".parse().unwrap(), "accord-ops".into())
                .unwrap()
                .head,
            H1
        );
        assert_eq!(
            n.get_checkpoint("mallory.testnet".parse().unwrap(), "accord-ops".into())
                .unwrap()
                .head,
            H2
        );
    }

    #[test]
    #[should_panic(expected = "ERR_STORAGE_DEPOSIT")]
    fn first_checkpoint_pays_for_storage() {
        let mut n = Notary::default();
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 10);
        n.checkpoint("accord-ops".into(), 0, H1.into());
    }

    #[test]
    #[should_panic(expected = "ERR_BAD_HEAD")]
    fn refuses_a_malformed_head() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 0, "ABC".into());
    }

    #[test]
    #[should_panic(expected = "ERR_BAD_LOG")]
    fn refuses_a_malformed_log_name() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("Accord Ops".into(), 0, H1.into());
    }
}
