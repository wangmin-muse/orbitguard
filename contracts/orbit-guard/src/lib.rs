#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN, Env,
};

const INSTANCE_TTL_THRESHOLD: u32 = 100_000;
const INSTANCE_TTL_EXTEND_TO: u32 = 200_000;
const RECEIPT_TTL_THRESHOLD: u32 = 100_000;
const RECEIPT_TTL_EXTEND_TO: u32 = 200_000;

pub const REASON_OK: u32 = 0;
pub const REASON_INVALID_AMOUNT: u32 = 1;
pub const REASON_PAUSED: u32 = 2;
pub const REASON_EXPIRED: u32 = 3;
pub const REASON_RECIPIENT_NOT_ALLOWED: u32 = 4;
pub const REASON_PER_PAYMENT_CAP: u32 = 5;
pub const REASON_PERIOD_CAP: u32 = 6;
pub const REASON_INSUFFICIENT_BALANCE: u32 = 7;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidPolicy = 1,
    InvalidAmount = 2,
    Paused = 3,
    Expired = 4,
    RecipientNotAllowed = 5,
    PerPaymentCapExceeded = 6,
    PeriodCapExceeded = 7,
    InsufficientBalance = 8,
    Overflow = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_payment_cap: i128,
    pub period_cap: i128,
    pub period_seconds: u64,
    pub period_started_at: u64,
    pub spent_in_period: i128,
    pub expires_at: u64,
    pub paused: bool,
    pub total_spent: i128,
    pub payment_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Decision {
    pub approved: bool,
    pub reason_code: u32,
    pub remaining_in_period: i128,
    pub vault_balance: i128,
    pub period_resets_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub id: u64,
    pub recipient: Address,
    pub amount: i128,
    pub purpose_hash: BytesN<32>,
    pub paid_at: u64,
    pub spent_in_period_after: i128,
    pub total_spent_after: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Config,
    Recipient(Address),
    Receipt(u64),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposit {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub vault_balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    #[topic]
    pub recipient: Address,
    pub receipt_id: u64,
    pub amount: i128,
    pub purpose_hash: BytesN<32>,
    pub total_spent: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    pub per_payment_cap: i128,
    pub period_cap: i128,
    pub period_seconds: u64,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecipientUpdated {
    #[topic]
    pub recipient: Address,
    pub allowed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseUpdated {
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRotated {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawal {
    #[topic]
    pub to: Address,
    pub amount: i128,
    pub vault_balance: i128,
}

#[contract]
pub struct OrbitGuard;

#[contractimpl]
impl OrbitGuard {
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_payment_cap: i128,
        period_cap: i128,
        period_seconds: u64,
        expires_at: u64,
    ) -> Result<(), Error> {
        Self::validate_policy(
            &env,
            per_payment_cap,
            period_cap,
            period_seconds,
            expires_at,
        )?;
        let config = Config {
            owner,
            agent,
            token,
            per_payment_cap,
            period_cap,
            period_seconds,
            period_started_at: env.ledger().timestamp(),
            spent_in_period: 0,
            expires_at,
            paused: false,
            total_spent: 0,
            payment_count: 0,
        };
        Self::save_config(&env, &config);
        Ok(())
    }

    /// Fund the vault. The depositor must authorize the token transfer.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        let config = Self::config(&env);
        Self::token_client(&env, &config).transfer(&from, &env.current_contract_address(), &amount);
        let vault_balance = Self::balance(env.clone());
        Deposit {
            from,
            amount,
            vault_balance,
        }
        .publish(&env);
        Ok(vault_balance)
    }

    /// Read-only policy preflight. This is the same decision logic enforced by `pay`.
    pub fn check(env: Env, recipient: Address, amount: i128) -> Decision {
        let config = Self::config(&env);
        let now = env.ledger().timestamp();
        let spent = Self::effective_spent(&config, now);
        let remaining_in_period = config.period_cap.saturating_sub(spent);
        let vault_balance = Self::balance(env.clone());
        let period_resets_at = Self::period_resets_at(&config, now);

        let reason_code = if amount <= 0 {
            REASON_INVALID_AMOUNT
        } else if config.paused {
            REASON_PAUSED
        } else if now >= config.expires_at {
            REASON_EXPIRED
        } else if !Self::recipient_allowed(env.clone(), recipient) {
            REASON_RECIPIENT_NOT_ALLOWED
        } else if amount > config.per_payment_cap {
            REASON_PER_PAYMENT_CAP
        } else if amount > remaining_in_period {
            REASON_PERIOD_CAP
        } else if amount > vault_balance {
            REASON_INSUFFICIENT_BALANCE
        } else {
            REASON_OK
        };

        Decision {
            approved: reason_code == REASON_OK,
            reason_code,
            remaining_in_period,
            vault_balance,
            period_resets_at,
        }
    }

    /// Pay an allowlisted recipient if and only if every policy rule passes.
    /// `purpose_hash` binds the payment to an off-chain invoice, API request,
    /// task description, or other auditable artifact without storing its text.
    pub fn pay(
        env: Env,
        recipient: Address,
        amount: i128,
        purpose_hash: BytesN<32>,
    ) -> Result<Receipt, Error> {
        let mut config = Self::config(&env);
        config.agent.require_auth();

        let decision = Self::check(env.clone(), recipient.clone(), amount);
        if !decision.approved {
            return Err(match decision.reason_code {
                REASON_INVALID_AMOUNT => Error::InvalidAmount,
                REASON_PAUSED => Error::Paused,
                REASON_EXPIRED => Error::Expired,
                REASON_RECIPIENT_NOT_ALLOWED => Error::RecipientNotAllowed,
                REASON_PER_PAYMENT_CAP => Error::PerPaymentCapExceeded,
                REASON_PERIOD_CAP => Error::PeriodCapExceeded,
                REASON_INSUFFICIENT_BALANCE => Error::InsufficientBalance,
                _ => Error::InvalidPolicy,
            });
        }

        let now = env.ledger().timestamp();
        if Self::period_has_elapsed(&config, now) {
            config.period_started_at = now;
            config.spent_in_period = 0;
        }
        config.spent_in_period = config
            .spent_in_period
            .checked_add(amount)
            .ok_or(Error::Overflow)?;
        config.total_spent = config
            .total_spent
            .checked_add(amount)
            .ok_or(Error::Overflow)?;
        config.payment_count = config.payment_count.checked_add(1).ok_or(Error::Overflow)?;

        Self::token_client(&env, &config).transfer(
            &env.current_contract_address(),
            &recipient,
            &amount,
        );

        let receipt = Receipt {
            id: config.payment_count,
            recipient: recipient.clone(),
            amount,
            purpose_hash: purpose_hash.clone(),
            paid_at: now,
            spent_in_period_after: config.spent_in_period,
            total_spent_after: config.total_spent,
        };
        let receipt_key = DataKey::Receipt(receipt.id);
        env.storage().persistent().set(&receipt_key, &receipt);
        env.storage().persistent().extend_ttl(
            &receipt_key,
            RECEIPT_TTL_THRESHOLD,
            RECEIPT_TTL_EXTEND_TO,
        );
        Self::save_config(&env, &config);

        Payment {
            recipient,
            receipt_id: receipt.id,
            amount,
            purpose_hash,
            total_spent: config.total_spent,
        }
        .publish(&env);
        Ok(receipt)
    }

    pub fn state(env: Env) -> Config {
        Self::config(&env)
    }

    pub fn balance(env: Env) -> i128 {
        let config = Self::config(&env);
        Self::token_client(&env, &config).balance(&env.current_contract_address())
    }

    pub fn recipient_allowed(env: Env, recipient: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Recipient(recipient))
            .unwrap_or(false)
    }

    pub fn get_receipt(env: Env, id: u64) -> Option<Receipt> {
        env.storage().persistent().get(&DataKey::Receipt(id))
    }

    pub fn set_recipient(env: Env, recipient: Address, allowed: bool) {
        let config = Self::config(&env);
        config.owner.require_auth();
        let key = DataKey::Recipient(recipient.clone());
        env.storage().persistent().set(&key, &allowed);
        env.storage()
            .persistent()
            .extend_ttl(&key, RECEIPT_TTL_THRESHOLD, RECEIPT_TTL_EXTEND_TO);
        RecipientUpdated { recipient, allowed }.publish(&env);
    }

    /// Replace the policy and start a fresh spending period. Starting a fresh
    /// period is deliberate: the owner is explicitly issuing a new mandate.
    pub fn set_policy(
        env: Env,
        per_payment_cap: i128,
        period_cap: i128,
        period_seconds: u64,
        expires_at: u64,
    ) -> Result<(), Error> {
        let mut config = Self::config(&env);
        config.owner.require_auth();
        Self::validate_policy(
            &env,
            per_payment_cap,
            period_cap,
            period_seconds,
            expires_at,
        )?;
        config.per_payment_cap = per_payment_cap;
        config.period_cap = period_cap;
        config.period_seconds = period_seconds;
        config.period_started_at = env.ledger().timestamp();
        config.spent_in_period = 0;
        config.expires_at = expires_at;
        Self::save_config(&env, &config);
        PolicyUpdated {
            per_payment_cap,
            period_cap,
            period_seconds,
            expires_at,
        }
        .publish(&env);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) {
        let mut config = Self::config(&env);
        config.owner.require_auth();
        config.paused = paused;
        Self::save_config(&env, &config);
        PauseUpdated { paused }.publish(&env);
    }

    pub fn rotate_agent(env: Env, agent: Address) {
        let mut config = Self::config(&env);
        config.owner.require_auth();
        config.agent = agent.clone();
        Self::save_config(&env, &config);
        AgentRotated { agent }.publish(&env);
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let config = Self::config(&env);
        config.owner.require_auth();
        if amount > Self::balance(env.clone()) {
            return Err(Error::InsufficientBalance);
        }
        Self::token_client(&env, &config).transfer(&env.current_contract_address(), &to, &amount);
        let vault_balance = Self::balance(env.clone());
        Withdrawal {
            to,
            amount,
            vault_balance,
        }
        .publish(&env);
        Ok(vault_balance)
    }

    fn validate_policy(
        env: &Env,
        per_payment_cap: i128,
        period_cap: i128,
        period_seconds: u64,
        expires_at: u64,
    ) -> Result<(), Error> {
        if per_payment_cap <= 0
            || period_cap < per_payment_cap
            || period_seconds == 0
            || expires_at <= env.ledger().timestamp()
        {
            return Err(Error::InvalidPolicy);
        }
        Ok(())
    }

    fn config(env: &Env) -> Config {
        env.storage()
            .instance()
            .get(&DataKey::Config)
            .expect("OrbitGuard is not initialized")
    }

    fn save_config(env: &Env, config: &Config) {
        env.storage().instance().set(&DataKey::Config, config);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
    }

    fn token_client<'a>(env: &'a Env, config: &Config) -> token::TokenClient<'a> {
        token::TokenClient::new(env, &config.token)
    }

    fn period_has_elapsed(config: &Config, now: u64) -> bool {
        now >= config
            .period_started_at
            .saturating_add(config.period_seconds)
    }

    fn effective_spent(config: &Config, now: u64) -> i128 {
        if Self::period_has_elapsed(config, now) {
            0
        } else {
            config.spent_in_period
        }
    }

    fn period_resets_at(config: &Config, now: u64) -> u64 {
        if Self::period_has_elapsed(config, now) {
            now.saturating_add(config.period_seconds)
        } else {
            config
                .period_started_at
                .saturating_add(config.period_seconds)
        }
    }
}

mod test;
