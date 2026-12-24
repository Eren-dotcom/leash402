//! Leash402 — a pre-funded, capped payment mandate for an AI agent.
//!
//! The owner funds this contract once. The named agent can then pay only
//! allowlisted merchants, within a per-call cap and a total cap, until the
//! mandate expires or the owner revokes it. The agent never holds the
//! owner's key and can never spend more than what was deposited.
//! Every successful payment emits a `Payment` event and stores a receipt
//! keyed by `request_id`, which doubles as replay protection.
#![no_std]
// events().publish is deprecated in favour of #[contractevent], but its
// topic/data layout is the stable wire format the merchant verifier reads.
#![allow(deprecated)]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env,
    String, Symbol, Vec,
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
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_call_cap: i128,
    pub total_cap: i128,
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
    pub balance: i128,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Spent,
    Revoked,
    Receipt(String),
}

const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 500_000;

#[contract]
pub struct Leash402;

#[contractimpl]
impl Leash402 {
    /// Create the mandate. Callable once; the owner is the authority for
    /// deposit/revoke/withdraw, the agent is the only caller of `pay`.
    pub fn init(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_call_cap: i128,
        total_cap: i128,
        allowlist: Vec<Address>,
        expiry: u64,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(Error::AlreadyInitialized);
        }
        if per_call_cap <= 0 || total_cap <= 0 || per_call_cap > total_cap {
            return Err(Error::InvalidCap);
        }
        if allowlist.is_empty() {
            return Err(Error::EmptyAllowlist);
        }
        if expiry <= env.ledger().timestamp() {
            return Err(Error::InvalidExpiry);
        }
        owner.require_auth();
        let config = Config {
            owner,
            agent,
            token,
            per_call_cap,
            total_cap,
            allowlist,
            expiry,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::Spent, &0i128);
        env.storage().instance().set(&DataKey::Revoked, &false);
        Self::bump(&env);
        Ok(())
    }

    /// Owner pre-funds the mandate. This deposit is the maximum the agent
    /// can ever spend (further bounded by the caps).
    pub fn deposit(env: Env, amount: i128) -> Result<(), Error> {
        let config = Self::config_of(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        config.owner.require_auth();
        token::Client::new(&env, &config.token).transfer(
            &config.owner,
            &env.current_contract_address(),
            &amount,
        );
        Self::bump(&env);
        env.events()
            .publish((symbol_short!("Deposit"),), (amount,));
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
        let receipt_key = DataKey::Receipt(request_id.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(Error::ReplayRequest);
        }
        let token_client = token::Client::new(&env, &config.token);
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientBalance);
        }

        token_client.transfer(&env.current_contract_address(), &merchant, &amount);
        env.storage().instance().set(&DataKey::Spent, &new_spent);
        let receipt = Receipt {
            merchant: merchant.clone(),
            amount,
            spent_total: new_spent,
        };
        env.storage().persistent().set(&receipt_key, &receipt);
        env.storage()
            .persistent()
            .extend_ttl(&receipt_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::bump(&env);
        // Payment event: topics ("Payment", merchant),
        // data (token, amount, request_id, spent_total).
        env.events().publish(
            (Symbol::new(&env, "Payment"), merchant),
            (config.token.clone(), amount, request_id, new_spent),
        );
        Ok(receipt)
    }

    /// Owner kills the mandate. No further payments; funds stay withdrawable.
    pub fn revoke(env: Env) -> Result<(), Error> {
        let config = Self::config_of(&env)?;
        config.owner.require_auth();
        env.storage().instance().set(&DataKey::Revoked, &true);
        Self::bump(&env);
        env.events().publish((symbol_short!("Revoked"),), ());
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
        env.events()
            .publish((symbol_short!("Withdraw"),), (balance,));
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

    fn bump(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};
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

    // per_call_cap = 100, total_cap = 250, funded with 1_000.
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
        let contract_id = env.register(Leash402, ());
        let client = Leash402Client::new(&env, &contract_id);
        let expiry = 1_000 + 86_400;
        client.init(
            &owner,
            &agent,
            &token_id,
            &100,
            &250,
            &vec![&env, merchant.clone()],
            &expiry,
        );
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
    fn init_validation() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| li.timestamp = 1_000);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(owner.clone())
            .address();
        let allow = vec![&env, merchant.clone()];

        let bad = |per_call: i128, total: i128, list: Vec<Address>, expiry: u64| {
            let id = env.register(Leash402, ());
            Leash402Client::new(&env, &id)
                .try_init(&owner, &agent, &token_id, &per_call, &total, &list, &expiry)
        };
        assert_eq!(bad(0, 250, allow.clone(), 2_000), Err(Ok(Error::InvalidCap)));
        assert_eq!(bad(100, 0, allow.clone(), 2_000), Err(Ok(Error::InvalidCap)));
        assert_eq!(bad(300, 250, allow.clone(), 2_000), Err(Ok(Error::InvalidCap)));
        assert_eq!(
            bad(100, 250, vec![&env], 2_000),
            Err(Ok(Error::EmptyAllowlist))
        );
        assert_eq!(
            bad(100, 250, allow.clone(), 1_000),
            Err(Ok(Error::InvalidExpiry))
        );
        assert_eq!(bad(100, 250, allow, 2_000), Ok(Ok(())));
    }

    #[test]
    fn double_init_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_init(
                &f.owner,
                &f.agent,
                &f.token_id,
                &100,
                &250,
                &vec![&f.env, f.merchant.clone()],
                &(f.expiry + 1),
            ),
            Err(Ok(Error::AlreadyInitialized))
        );
    }

    #[test]
    fn uninitialized_calls_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(Leash402, ());
        let client = Leash402Client::new(&env, &id);
        let merchant = Address::generate(&env);
        assert_eq!(client.try_deposit(&10), Err(Ok(Error::NotInitialized)));
        assert_eq!(
            client.try_pay(&merchant, &10, &rid(&env, "r")),
            Err(Ok(Error::NotInitialized))
        );
        assert_eq!(client.try_revoke(), Err(Ok(Error::NotInitialized)));
        assert_eq!(client.try_withdraw(), Err(Ok(Error::NotInitialized)));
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
    fn config_and_status_views() {
        let f = setup();
        let cfg = f.client.config();
        assert_eq!(cfg.owner, f.owner);
        assert_eq!(cfg.agent, f.agent);
        assert_eq!(cfg.per_call_cap, 100);
        assert_eq!(cfg.total_cap, 250);
        assert_eq!(cfg.allowlist, vec![&f.env, f.merchant.clone()]);
        let st = f.client.status();
        assert_eq!(st.spent, 0);
        assert_eq!(st.balance, 1_000);
        assert!(!st.revoked);
        let _ = &f.stranger;
    }
}
