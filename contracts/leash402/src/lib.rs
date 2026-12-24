//! Leash402 — a pre-funded, capped payment mandate for an AI agent.
//!
//! The owner funds this contract once. The named scripted agent client
//! can then pay only
//! allowlisted merchants, within a per-call cap and a total cap, until the
//! mandate expires or the owner revokes it. The agent never holds the
//! owner's key and can never spend more than what was deposited.
//! Every successful payment emits a `Payment` event and stores a receipt
//! keyed by `request_id`, which doubles as replay protection.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidCap = 3,
    InvalidExpiry = 4,
    EmptyAllowlist = 5,
    InvalidAmount = 6,
    Revoked = 7,
    Expired = 8,
    NotAllowlisted = 9,
    PerCallCapExceeded = 10,
    TotalCapExceeded = 11,
    ReplayRequest = 12,
    InsufficientBalance = 13,
    EmptyRequestId = 14,
    AllowlistTooLarge = 15,
    DuplicateMerchant = 16,
    RequestIdTooLong = 17,
    EpochCapExceeded = 18,
    InvalidEpoch = 19,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_call_cap: i128,
    pub total_cap: i128,
    pub epoch_cap: i128,
    pub epoch_seconds: u64,
    pub allowlist: Vec<Address>,
    pub expiry: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub merchant: Address,
    pub amount: i128,
    pub spent_total: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Status {
    pub config: Config,
    pub spent: i128,
    pub epoch_spent: i128,
    pub epoch_start: u64,
    pub balance: i128,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Spent,
    EpochSpent,
    EpochStart,
    Revoked,
    Receipt(String),
}

// Event wire format the merchant verifier reads: Payment topics are
// ("Payment", merchant); data is the vec (token, amount, request_id,
// spent_total). data_format = "vec" preserves that layout.
#[contractevent(topics = ["Payment"], data_format = "vec")]
pub struct PaymentEvent {
    #[topic]
    pub merchant: Address,
    pub token: Address,
    pub amount: i128,
    pub request_id: String,
    pub spent_total: i128,
}

#[contractevent(topics = ["Deposit"], data_format = "vec")]
pub struct DepositEvent {
    pub amount: i128,
}

#[contractevent(topics = ["Revoked"], data_format = "vec")]
pub struct RevokedEvent {}

#[contractevent(topics = ["Withdraw"], data_format = "vec")]
pub struct WithdrawEvent {
    pub amount: i128,
}

const MAX_ALLOWLIST: u32 = 32;
const MAX_REQUEST_ID_LEN: u32 = 128;
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 500_000;

#[contract]
pub struct Leash402;

#[contractimpl]
impl Leash402 {
    /// Create the mandate atomically at deploy time. There is no
    /// separate init step, so nobody can front-run initialization of a
    /// freshly deployed contract. The owner is the authority for
    /// deposit/revoke/withdraw; the agent is the only caller of `pay`.
    ///
    /// Deliberate owner right: the owner may withdraw before expiry.
    /// Funds in the contract are the owner's; the mandate only bounds
    /// the agent. Deposit after revoke/expiry is rejected.
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_call_cap: i128,
        total_cap: i128,
        epoch_cap: i128,
        epoch_seconds: u64,
        allowlist: Vec<Address>,
        expiry: u64,
    ) -> Result<(), Error> {
        Self::validate_config(
            &env,
            per_call_cap,
            total_cap,
            epoch_cap,
            epoch_seconds,
            &allowlist,
            expiry,
        )?;
        owner.require_auth();
        let config = Config {
            owner,
            agent,
            token,
            per_call_cap,
            total_cap,
            epoch_cap,
            epoch_seconds,
            allowlist,
            expiry,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::Spent, &0i128);
        env.storage().instance().set(&DataKey::EpochSpent, &0i128);
        env.storage()
            .instance()
            .set(&DataKey::EpochStart, &env.ledger().timestamp());
        env.storage().instance().set(&DataKey::Revoked, &false);
        Self::bump(&env);
        Ok(())
    }

    fn validate_config(
        env: &Env,
        per_call_cap: i128,
        total_cap: i128,
        epoch_cap: i128,
        epoch_seconds: u64,
        allowlist: &Vec<Address>,
        expiry: u64,
    ) -> Result<(), Error> {
        if per_call_cap <= 0 || total_cap <= 0 || per_call_cap > total_cap {
            return Err(Error::InvalidCap);
        }
        if epoch_cap <= 0 || epoch_cap > total_cap || epoch_seconds == 0 {
            return Err(Error::InvalidEpoch);
        }
        if allowlist.is_empty() {
            return Err(Error::EmptyAllowlist);
        }
        if allowlist.len() > MAX_ALLOWLIST {
            return Err(Error::AllowlistTooLarge);
        }
        for i in 0..allowlist.len() {
            for j in (i + 1)..allowlist.len() {
                if allowlist.get(i) == allowlist.get(j) {
                    return Err(Error::DuplicateMerchant);
                }
            }
        }
        if expiry <= env.ledger().timestamp() {
            return Err(Error::InvalidExpiry);
        }
        Ok(())
    }

    /// Owner pre-funds the mandate. This deposit is the maximum the agent
    /// can ever spend (further bounded by the caps).
    pub fn deposit(env: Env, amount: i128) -> Result<(), Error> {
        let config = Self::config_of(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if Self::is_revoked(&env) {
            return Err(Error::Revoked);
        }
        if env.ledger().timestamp() >= config.expiry {
            return Err(Error::Expired);
        }
        config.owner.require_auth();
        token::Client::new(&env, &config.token).transfer(
            &config.owner,
            &env.current_contract_address(),
            &amount,
        );
        Self::bump(&env);
        env.events().publish_event(&DepositEvent { amount });
        Ok(())
    }

    /// Agent pays an allowlisted merchant. All mandate rules are enforced
    /// here, on-chain; a rejected payment reverts with a distinct error.
    pub fn pay(
        env: Env,
        merchant: Address,
        amount: i128,
        request_id: String,
    ) -> Result<Receipt, Error> {
        let config = Self::config_of(&env)?;
        config.agent.require_auth();
        if request_id.is_empty() {
            return Err(Error::EmptyRequestId);
        }
        if request_id.len() > MAX_REQUEST_ID_LEN {
            return Err(Error::RequestIdTooLong);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if Self::is_revoked(&env) {
            return Err(Error::Revoked);
        }
        if env.ledger().timestamp() >= config.expiry {
            return Err(Error::Expired);
        }
        if !config.allowlist.contains(&merchant) {
            return Err(Error::NotAllowlisted);
        }
        if amount > config.per_call_cap {
            return Err(Error::PerCallCapExceeded);
        }
        let spent: i128 = env.storage().instance().get(&DataKey::Spent).unwrap_or(0);
        let new_spent = spent.checked_add(amount).ok_or(Error::TotalCapExceeded)?;
        if new_spent > config.total_cap {
            return Err(Error::TotalCapExceeded);
        }
        // Rolling epoch cap: a fixed window starting at deploy (or at
        // the first payment after the previous window elapsed).
        let now = env.ledger().timestamp();
        let mut epoch_start: u64 = env
            .storage()
            .instance()
            .get(&DataKey::EpochStart)
            .unwrap_or(now);
        let mut epoch_spent: i128 = env
            .storage()
            .instance()
            .get(&DataKey::EpochSpent)
            .unwrap_or(0);
        if now >= epoch_start.saturating_add(config.epoch_seconds) {
            epoch_start = now;
            epoch_spent = 0;
        }
        let new_epoch_spent = epoch_spent
            .checked_add(amount)
            .ok_or(Error::EpochCapExceeded)?;
        if new_epoch_spent > config.epoch_cap {
            return Err(Error::EpochCapExceeded);
        }
        let receipt_key = DataKey::Receipt(request_id.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(Error::ReplayRequest);
        }
        let token_client = token::Client::new(&env, &config.token);
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientBalance);
        }

        // Checks-effects-interactions: record spent + receipt before the
        // token transfer, so a hostile token contract cannot re-enter
        // against stale accounting. If the transfer fails, the whole
        // transaction reverts and this state is rolled back.
        env.storage().instance().set(&DataKey::Spent, &new_spent);
        env.storage()
            .instance()
            .set(&DataKey::EpochSpent, &new_epoch_spent);
        env.storage()
            .instance()
            .set(&DataKey::EpochStart, &epoch_start);
        let receipt = Receipt {
            merchant: merchant.clone(),
            amount,
            spent_total: new_spent,
        };
        env.storage().persistent().set(&receipt_key, &receipt);
        Self::bump_receipt(&env, &receipt_key, config.expiry);
        Self::bump(&env);
        token_client.transfer(&env.current_contract_address(), &merchant, &amount);
        env.events().publish_event(&PaymentEvent {
            merchant,
            token: config.token.clone(),
            amount,
            request_id,
            spent_total: new_spent,
        });
        Ok(receipt)
    }

    /// Owner kills the mandate. No further payments; funds stay withdrawable.
    pub fn revoke(env: Env) -> Result<(), Error> {
        let config = Self::config_of(&env)?;
        config.owner.require_auth();
        env.storage().instance().set(&DataKey::Revoked, &true);
        Self::bump(&env);
        env.events().publish_event(&RevokedEvent {});
        Ok(())
    }

    /// Owner withdraws the entire unspent balance. Returns the amount.
    pub fn withdraw(env: Env) -> Result<i128, Error> {
        let config = Self::config_of(&env)?;
        config.owner.require_auth();
        let token_client = token::Client::new(&env, &config.token);
        let balance = token_client.balance(&env.current_contract_address());
        if balance > 0 {
            token_client.transfer(&env.current_contract_address(), &config.owner, &balance);
        }
        Self::bump(&env);
        env.events().publish_event(&WithdrawEvent { amount: balance });
        Ok(balance)
    }

    pub fn config(env: Env) -> Result<Config, Error> {
        Self::config_of(&env)
    }

    pub fn spent(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Spent).unwrap_or(0)
    }

    pub fn status(env: Env) -> Result<Status, Error> {
        let config = Self::config_of(&env)?;
        let balance =
            token::Client::new(&env, &config.token).balance(&env.current_contract_address());
        Ok(Status {
            config,
            spent: Self::spent(env.clone()),
            epoch_spent: env
                .storage()
                .instance()
                .get(&DataKey::EpochSpent)
                .unwrap_or(0),
            epoch_start: env
                .storage()
                .instance()
                .get(&DataKey::EpochStart)
                .unwrap_or(0),
            balance,
            revoked: Self::is_revoked(&env),
        })
    }

    /// Receipt for a paid request_id, if any. Merchants can cross-check
    /// this against the Payment event in the transaction they were given.
    pub fn receipt(env: Env, request_id: String) -> Option<Receipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Receipt(request_id))
    }

    fn config_of(env: &Env) -> Result<Config, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Config)
            .ok_or(Error::NotInitialized)
    }

    fn is_revoked(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Revoked)
            .unwrap_or(false)
    }

    /// Receipt TTL is clamped to the mandate expiry: replay evidence is
    /// needed until expiry, not for a fixed ~500k ledgers past it.
    /// Ledger close time is ~5s, so remaining ledgers are estimated from
    /// remaining seconds; the estimate only sizes the TTL extension.
    fn bump_receipt(env: &Env, key: &DataKey, expiry: u64) {
        let remaining_secs = expiry.saturating_sub(env.ledger().timestamp());
        let remaining_ledgers = (remaining_secs / 5).min(u32::MAX as u64) as u32;
        let extend_to = remaining_ledgers.clamp(1_000, TTL_EXTEND_TO);
        let threshold = TTL_THRESHOLD.min(extend_to.saturating_sub(1).max(1));
        env.storage()
            .persistent()
            .extend_ttl(key, threshold, extend_to);
    }

    fn bump(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
    use soroban_sdk::xdr::{ContractEventBody, ScVal};
    use soroban_sdk::vec;

    struct Fixture {
        env: Env,
        client: Leash402Client<'static>,
        owner: Address,
        agent: Address,
        merchant: Address,
        stranger: Address,
        token_id: Address,
        expiry: u64,
    }

    // per_call_cap = 100, total_cap = 250, epoch_cap = 150 per hour,
    // funded with 1_000.
    fn setup() -> Fixture {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| li.timestamp = 1_000);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let stranger = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        token::StellarAssetClient::new(&env, &token_id).mint(&owner, &10_000);
        let expiry = 1_000 + 86_400;
        let contract_id = env.register(
            Leash402,
            (
                &owner,
                &agent,
                &token_id,
                &100i128,
                &250i128,
                &150i128,
                &3_600u64,
                &vec![&env, merchant.clone()],
                &expiry,
            ),
        );
        let client = Leash402Client::new(&env, &contract_id);
        client.deposit(&1_000);
        Fixture {
            env,
            client,
            owner,
            agent,
            merchant,
            stranger,
            token_id,
            expiry,
        }
    }

    fn rid(env: &Env, s: &str) -> String {
        String::from_str(env, s)
    }

    fn balance(f: &Fixture, who: &Address) -> i128 {
        token::Client::new(&f.env, &f.token_id).balance(who)
    }

    #[test]
    fn happy_pay_moves_funds_and_stores_receipt() {
        let f = setup();
        let receipt = f.client.pay(&f.merchant, &60, &rid(&f.env, "req-1"));
        assert_eq!(receipt.amount, 60);
        assert_eq!(receipt.spent_total, 60);
        assert_eq!(balance(&f, &f.merchant), 60);
        assert_eq!(f.client.spent(), 60);
        assert_eq!(f.client.status().balance, 940);
        assert_eq!(
            f.client.receipt(&rid(&f.env, "req-1")).unwrap().merchant,
            f.merchant
        );
        assert!(f.client.receipt(&rid(&f.env, "nope")).is_none());
    }

    #[test]
    fn over_per_call_cap_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_pay(&f.merchant, &101, &rid(&f.env, "r")),
            Err(Ok(Error::PerCallCapExceeded))
        );
    }

    #[test]
    fn over_total_cap_rejected() {
        let f = setup();
        f.client.pay(&f.merchant, &100, &rid(&f.env, "a"));
        // Next epoch window, so the epoch cap does not bind first.
        f.env.ledger().with_mut(|li| li.timestamp += 3_600);
        f.client.pay(&f.merchant, &100, &rid(&f.env, "b"));
        assert_eq!(
            f.client.try_pay(&f.merchant, &51, &rid(&f.env, "c")),
            Err(Ok(Error::TotalCapExceeded))
        );
        // Exactly at the cap is allowed.
        f.client.pay(&f.merchant, &50, &rid(&f.env, "c"));
        assert_eq!(f.client.spent(), 250);
    }

    #[test]
    fn non_allowlisted_merchant_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_pay(&f.stranger, &10, &rid(&f.env, "r")),
            Err(Ok(Error::NotAllowlisted))
        );
    }

    #[test]
    fn expired_mandate_rejected() {
        let f = setup();
        f.env.ledger().with_mut(|li| li.timestamp = f.expiry);
        assert_eq!(
            f.client.try_pay(&f.merchant, &10, &rid(&f.env, "r")),
            Err(Ok(Error::Expired))
        );
    }

    #[test]
    fn revoked_mandate_rejected_and_owner_withdraws_unspent() {
        let f = setup();
        f.client.pay(&f.merchant, &40, &rid(&f.env, "a"));
        f.client.revoke();
        assert!(f.client.status().revoked);
        assert_eq!(
            f.client.try_pay(&f.merchant, &10, &rid(&f.env, "b")),
            Err(Ok(Error::Revoked))
        );
        let before = balance(&f, &f.owner);
        assert_eq!(f.client.withdraw(), 960);
        assert_eq!(balance(&f, &f.owner), before + 960);
        assert_eq!(f.client.status().balance, 0);
    }

    #[test]
    fn replayed_request_id_rejected() {
        let f = setup();
        f.client.pay(&f.merchant, &10, &rid(&f.env, "same"));
        assert_eq!(
            f.client.try_pay(&f.merchant, &10, &rid(&f.env, "same")),
            Err(Ok(Error::ReplayRequest))
        );
        assert_eq!(f.client.spent(), 10);
    }

    #[test]
    fn zero_and_negative_amounts_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_pay(&f.merchant, &0, &rid(&f.env, "z")),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client.try_pay(&f.merchant, &-5, &rid(&f.env, "n")),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client.try_deposit(&0),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client.try_pay(&f.merchant, &10, &rid(&f.env, "")),
            Err(Ok(Error::EmptyRequestId))
        );
    }

    #[test]
    fn insufficient_balance_rejected() {
        let f = setup();
        // Drain most of the funding back to the owner, leaving 30 < cap.
        f.client.withdraw();
        f.client.deposit(&30);
        assert_eq!(
            f.client.try_pay(&f.merchant, &50, &rid(&f.env, "r")),
            Err(Ok(Error::InsufficientBalance))
        );
    }

    #[test]
    fn constructor_validation() {
        let env = Env::default();
        env.ledger().with_mut(|li| li.timestamp = 1_000);
        let merchant = Address::generate(&env);
        let allow = vec![&env, merchant.clone()];
        let check = |per_call: i128, total: i128, list: Vec<Address>, expiry: u64| {
            Leash402::validate_config(&env, per_call, total, 150, 3_600, &list, expiry)
        };
        assert_eq!(check(0, 250, allow.clone(), 2_000), Err(Error::InvalidCap));
        assert_eq!(check(100, 0, allow.clone(), 2_000), Err(Error::InvalidCap));
        assert_eq!(check(300, 250, allow.clone(), 2_000), Err(Error::InvalidCap));
        assert_eq!(check(100, 250, vec![&env], 2_000), Err(Error::EmptyAllowlist));
        assert_eq!(check(100, 250, allow.clone(), 1_000), Err(Error::InvalidExpiry));
        assert_eq!(
            check(100, 250, vec![&env, merchant.clone(), merchant.clone()], 2_000),
            Err(Error::DuplicateMerchant)
        );
        let mut big = vec![&env];
        for _ in 0..(MAX_ALLOWLIST + 1) {
            big.push_back(Address::generate(&env));
        }
        assert_eq!(check(100, 250, big, 2_000), Err(Error::AllowlistTooLarge));
        assert_eq!(check(100, 250, allow.clone(), 2_000), Ok(()));
        assert_eq!(
            Leash402::validate_config(&env, 100, 250, 0, 3_600, &allow, 2_000),
            Err(Error::InvalidEpoch)
        );
        assert_eq!(
            Leash402::validate_config(&env, 100, 250, 300, 3_600, &allow, 2_000),
            Err(Error::InvalidEpoch)
        );
        assert_eq!(
            Leash402::validate_config(&env, 100, 250, 150, 0, &allow, 2_000),
            Err(Error::InvalidEpoch)
        );
    }

    #[test]
    #[should_panic]
    fn constructor_rejects_invalid_config_at_deploy() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| li.timestamp = 1_000);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        // per_call_cap > total_cap: deployment itself must fail, leaving
        // no uninitialized contract behind to front-run.
        env.register(
            Leash402,
            (
                &owner,
                &agent,
                &token_id,
                &300i128,
                &250i128,
                &150i128,
                &3_600u64,
                &vec![&env, merchant],
                &2_000u64,
            ),
        );
    }

    #[test]
    fn request_id_too_long_rejected() {
        let f = setup();
        let long = "x".repeat((MAX_REQUEST_ID_LEN + 1) as usize);
        assert_eq!(
            f.client.try_pay(&f.merchant, &10, &rid(&f.env, &long)),
            Err(Ok(Error::RequestIdTooLong))
        );
    }

    // Auth: with no mocked auths, require_auth must fail for agent-only
    // `pay` and owner-only deposit/revoke/withdraw. This is the on-chain
    // equivalent of a stranger (non-agent / non-owner) calling them.
    #[test]
    fn pay_requires_agent_auth() {
        let f = setup();
        f.env.mock_auths(&[]);
        assert!(f
            .client
            .try_pay(&f.merchant, &10, &rid(&f.env, "r"))
            .is_err());
    }

    #[test]
    fn deposit_revoke_withdraw_require_owner_auth() {
        let f = setup();
        f.env.mock_auths(&[]);
        assert!(f.client.try_deposit(&10).is_err());
        assert!(f.client.try_revoke().is_err());
        assert!(f.client.try_withdraw().is_err());
    }

    #[test]
    fn epoch_cap_rejected_then_window_rolls() {
        let f = setup();
        f.client.pay(&f.merchant, &100, &rid(&f.env, "a"));
        // 100 + 51 > epoch_cap 150, even though total cap allows it.
        assert_eq!(
            f.client.try_pay(&f.merchant, &51, &rid(&f.env, "b")),
            Err(Ok(Error::EpochCapExceeded))
        );
        assert_eq!(f.client.status().epoch_spent, 100);
        // After the epoch window elapses, spending resumes.
        f.env.ledger().with_mut(|li| li.timestamp += 3_600);
        f.client.pay(&f.merchant, &51, &rid(&f.env, "b"));
        assert_eq!(f.client.status().epoch_spent, 51);
        assert_eq!(f.client.spent(), 151);
    }

    #[test]
    fn deposit_after_revoke_or_expiry_rejected() {
        let f = setup();
        f.client.revoke();
        assert_eq!(f.client.try_deposit(&10), Err(Ok(Error::Revoked)));

        let g = setup();
        g.env.ledger().with_mut(|li| li.timestamp = g.expiry);
        assert_eq!(g.client.try_deposit(&10), Err(Ok(Error::Expired)));
    }

    #[test]
    fn payment_event_wire_shape() {
        // The merchant verifier reads topics ("Payment", merchant) and
        // data vec (token, amount, request_id, spent_total). Lock that
        // layout so the contractevent migration cannot silently break it.
        let f = setup();
        f.client.pay(&f.merchant, &60, &rid(&f.env, "req-evt"));
        let events = f.env.events().all().filter_by_contract(&f.client.address);
        let payment = events
            .events()
            .iter()
            .find_map(|e| match &e.body {
                ContractEventBody::V0(v0)
                    if matches!(&v0.topics[0], ScVal::Symbol(sym) if sym.to_utf8_string().as_deref() == Ok("Payment")) =>
                {
                    Some(v0)
                }
                _ => None,
            })
            .expect("Payment event emitted");
        assert_eq!(payment.topics.len(), 2);
        match &payment.data {
            ScVal::Vec(Some(data)) => assert_eq!(data.len(), 4),
            other => panic!("Payment data must be a vec, got {other:?}"),
        }
    }

    #[test]
    fn config_and_status_views() {
        let f = setup();
        let cfg = f.client.config();
        assert_eq!(cfg.owner, f.owner);
        assert_eq!(cfg.agent, f.agent);
        assert_eq!(cfg.per_call_cap, 100);
        assert_eq!(cfg.total_cap, 250);
        assert_eq!(cfg.epoch_cap, 150);
        assert_eq!(cfg.epoch_seconds, 3_600);
        assert_eq!(cfg.allowlist, vec![&f.env, f.merchant.clone()]);
        let st = f.client.status();
        assert_eq!(st.spent, 0);
        assert_eq!(st.balance, 1_000);
        assert!(!st.revoked);
        let _ = &f.stranger;
    }
}
