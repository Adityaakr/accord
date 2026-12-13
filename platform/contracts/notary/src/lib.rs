//! The receipt log's anchor (INTERFACES.md section 15a). Accord's services keep an append-only, hash-chained log of
//! what happens off chain (configuration changes, model calls, agent decisions); this contract keeps every head each
//! account checkpoints for each of its logs, so a log rewritten later no longer reaches a head NEAR finalized, however
//! many checkpoints came after it. It has no owner and no method that changes a checkpoint already recorded: a later
//! checkpoint of the same log must have a higher sequence number, and a different head at the newest recorded
//! sequence number is kept as a `log_fork` event, never stored. Every accepted checkpoint is also a `log_checkpoint`
//! event.

use near_sdk::store::LookupMap;
use near_sdk::{env, near, AccountId, NearToken, Promise};

/// The longest log name: lowercase letters, digits, `-`, `_` and `.`.
pub const MAX_LOG_LEN: usize = 64;
/// The most checkpoints one `get_checkpoints` call returns.
pub const MAX_PAGE: u32 = 100;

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
    /// How many checkpoints each `account|log` holds.
    counts: LookupMap<String, u64>,
    /// The checkpoints of `account|log`, by position (`account|log#i`), in increasing `seq`.
    checkpoints: LookupMap<String, Checkpoint>,
}

impl Default for Notary {
    fn default() -> Self {
        Self {
            counts: LookupMap::new(b"n"),
            checkpoints: LookupMap::new(b"c"),
        }
    }
}

fn key(account: &AccountId, log: &str) -> String {
    format!("{account}|{log}")
}

fn at(k: &str, i: u64) -> String {
    format!("{k}#{i}")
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
    /// Records `head` as the caller's log `log` at `seq`, after every checkpoint before it. Each checkpoint pays for its
    /// own storage from the attached deposit; the rest is refunded.
    #[payable]
    pub fn checkpoint(&mut self, log: String, seq: u64, head: String) -> Checkpoint {
        assert!(valid_log(&log), "ERR_BAD_LOG");
        assert!(valid_head(&head), "ERR_BAD_HEAD");
        let account = env::predecessor_account_id();
        let k = key(&account, &log);
        let deposit = env::attached_deposit();
        let n = self.counts.get(&k).copied().unwrap_or(0);
        if let Some(prev) = n
            .checked_sub(1)
            .and_then(|i| self.checkpoints.get(&at(&k, i)))
        {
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
        self.checkpoints.insert(at(&k, n), c.clone());
        self.counts.insert(k, n + 1);
        self.checkpoints.flush();
        self.counts.flush();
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

    /// The newest checkpoint of `account`'s log `log`.
    pub fn get_checkpoint(&self, account: AccountId, log: String) -> Option<Checkpoint> {
        let k = key(&account, &log);
        let n = self.counts.get(&k).copied().unwrap_or(0);
        n.checked_sub(1)
            .and_then(|i| self.checkpoints.get(&at(&k, i)))
            .cloned()
    }

    /// Every checkpoint of `account`'s log `log` from sequence number `from_seq`, oldest first, at most `limit` (and
    /// at most `MAX_PAGE`). The next page starts after the last one returned.
    pub fn get_checkpoints(
        &self,
        account: AccountId,
        log: String,
        from_seq: u64,
        limit: u32,
    ) -> Vec<Checkpoint> {
        let k = key(&account, &log);
        let n = self.counts.get(&k).copied().unwrap_or(0);
        let seq_at = |i: u64| self.checkpoints.get(&at(&k, i)).map_or(u64::MAX, |c| c.seq);
        // the first position whose seq is at least from_seq (seqs increase with position)
        let (mut lo, mut hi) = (0u64, n);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if seq_at(mid) < from_seq {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let take = u64::from(limit.min(MAX_PAGE));
        (lo..n.min(lo.saturating_add(take)))
            .filter_map(|i| self.checkpoints.get(&at(&k, i)).cloned())
            .collect()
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
        ctx("keeper.testnet", enough(), 11);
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

    #[test]
    fn keeps_every_checkpoint_and_pages_them_in_order() {
        let mut n = Notary::default();
        for (i, seq) in [2u64, 5, 9, 14, 20].iter().enumerate() {
            ctx("keeper.testnet", enough(), 10 + i as u64);
            let head = format!("{:064x}", seq);
            n.checkpoint("accord-ops".into(), *seq, head);
        }
        let who: AccountId = "keeper.testnet".parse().unwrap();
        let all = n.get_checkpoints(who.clone(), "accord-ops".into(), 0, 100);
        assert_eq!(
            all.iter().map(|c| c.seq).collect::<Vec<_>>(),
            vec![2, 5, 9, 14, 20]
        );
        assert_eq!(all[1].head, format!("{:064x}", 5));
        assert_eq!(all[1].block, 11);
        let page = n.get_checkpoints(who.clone(), "accord-ops".into(), 3, 2);
        assert_eq!(page.iter().map(|c| c.seq).collect::<Vec<_>>(), vec![5, 9]);
        let next = n.get_checkpoints(who.clone(), "accord-ops".into(), 10, 2);
        assert_eq!(next.iter().map(|c| c.seq).collect::<Vec<_>>(), vec![14, 20]);
        assert!(n
            .get_checkpoints(who.clone(), "accord-ops".into(), 21, 10)
            .is_empty());
        assert!(n
            .get_checkpoints(who.clone(), "other".into(), 0, 10)
            .is_empty());
        assert_eq!(n.get_checkpoint(who, "accord-ops".into()).unwrap().seq, 20);
    }

    #[test]
    fn a_page_is_capped() {
        let mut n = Notary::default();
        for seq in 0..(u64::from(MAX_PAGE) + 5) {
            ctx("keeper.testnet", enough(), 10 + seq);
            n.checkpoint("accord-ops".into(), seq, H1.into());
        }
        let page = n.get_checkpoints(
            "keeper.testnet".parse().unwrap(),
            "accord-ops".into(),
            0,
            u32::MAX,
        );
        assert_eq!(page.len(), MAX_PAGE as usize);
        assert_eq!(page.last().unwrap().seq, u64::from(MAX_PAGE) - 1);
    }

    #[test]
    #[should_panic(expected = "ERR_STORAGE_DEPOSIT")]
    fn every_checkpoint_pays_for_its_storage() {
        let mut n = Notary::default();
        ctx("keeper.testnet", enough(), 10);
        n.checkpoint("accord-ops".into(), 0, H1.into());
        ctx("keeper.testnet", NearToken::from_yoctonear(0), 11);
        n.checkpoint("accord-ops".into(), 1, H2.into());
    }
}
