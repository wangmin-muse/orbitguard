#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

const NOW: u64 = 1_800_000_000;
const XLM: i128 = 10_000_000;

struct Fixture {
    env: Env,
    owner: Address,
    agent: Address,
    provider: Address,
    stranger: Address,
    token: Address,
    vault: Address,
}

fn fixture() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| ledger.timestamp = NOW);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let provider = Address::generate(&env);
    let stranger = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token = sac.address();
    StellarAssetClient::new(&env, &token).mint(&owner, &(1_000 * XLM));

    let vault = env.register(
        OrbitGuard,
        (
            owner.clone(),
            agent.clone(),
            token.clone(),
            5 * XLM,
            12 * XLM,
            86_400_u64,
            NOW + 30 * 86_400,
        ),
    );
    let client = OrbitGuardClient::new(&env, &vault);
    client.set_recipient(&provider, &true);
    client.deposit(&owner, &(100 * XLM));

    Fixture {
        env,
        owner,
        agent,
        provider,
        stranger,
        token,
        vault,
    }
}

fn purpose(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn pays_allowlisted_recipient_and_stores_receipt() {
    let f = fixture();
    let client = OrbitGuardClient::new(&f.env, &f.vault);
    let token = TokenClient::new(&f.env, &f.token);

    let decision = client.check(&f.provider, &(3 * XLM));
    assert!(decision.approved);
    assert_eq!(decision.reason_code, REASON_OK);
    assert_eq!(decision.remaining_in_period, 12 * XLM);

    let receipt = client.pay(&f.provider, &(3 * XLM), &purpose(&f.env, 7));
    assert_eq!(receipt.id, 1);
    assert_eq!(receipt.amount, 3 * XLM);
    assert_eq!(token.balance(&f.provider), 3 * XLM);
    assert_eq!(client.balance(), 97 * XLM);
    assert_eq!(client.get_receipt(&1), Some(receipt));
    assert_eq!(client.state().spent_in_period, 3 * XLM);
}

#[test]
fn rejects_recipient_cap_period_pause_and_expiry() {
    let f = fixture();
    let client = OrbitGuardClient::new(&f.env, &f.vault);

    assert_eq!(
        client.check(&f.stranger, &XLM).reason_code,
        REASON_RECIPIENT_NOT_ALLOWED
    );
    assert!(client
        .try_pay(&f.stranger, &XLM, &purpose(&f.env, 1))
        .is_err());
    assert_eq!(
        client.check(&f.provider, &(6 * XLM)).reason_code,
        REASON_PER_PAYMENT_CAP
    );

    client.pay(&f.provider, &(5 * XLM), &purpose(&f.env, 2));
    client.pay(&f.provider, &(5 * XLM), &purpose(&f.env, 3));
    assert_eq!(
        client.check(&f.provider, &(3 * XLM)).reason_code,
        REASON_PERIOD_CAP
    );

    client.set_paused(&true);
    assert_eq!(client.check(&f.provider, &XLM).reason_code, REASON_PAUSED);
    client.set_paused(&false);

    f.env
        .ledger()
        .with_mut(|ledger| ledger.timestamp = NOW + 31 * 86_400);
    assert_eq!(client.check(&f.provider, &XLM).reason_code, REASON_EXPIRED);
}

#[test]
fn period_resets_and_owner_controls_work() {
    let f = fixture();
    let client = OrbitGuardClient::new(&f.env, &f.vault);
    client.pay(&f.provider, &(5 * XLM), &purpose(&f.env, 4));
    client.pay(&f.provider, &(5 * XLM), &purpose(&f.env, 5));
    assert_eq!(client.check(&f.provider, &(3 * XLM)).approved, false);

    f.env
        .ledger()
        .with_mut(|ledger| ledger.timestamp = NOW + 86_401);
    let decision = client.check(&f.provider, &(3 * XLM));
    assert!(decision.approved);
    assert_eq!(decision.remaining_in_period, 12 * XLM);
    client.pay(&f.provider, &(3 * XLM), &purpose(&f.env, 6));
    assert_eq!(client.state().spent_in_period, 3 * XLM);
    assert_eq!(client.state().total_spent, 13 * XLM);

    let new_agent = Address::generate(&f.env);
    client.rotate_agent(&new_agent);
    assert_eq!(client.state().agent, new_agent);
    assert_ne!(client.state().agent, f.agent);

    client.set_policy(&(2 * XLM), &(4 * XLM), &3_600, &(NOW + 40 * 86_400));
    assert_eq!(client.state().spent_in_period, 0);
    assert_eq!(
        client.check(&f.provider, &(3 * XLM)).reason_code,
        REASON_PER_PAYMENT_CAP
    );

    let before = client.balance();
    let after = client.withdraw(&f.owner, &(10 * XLM));
    assert_eq!(after, before - 10 * XLM);
}

#[test]
#[should_panic]
fn invalid_policy_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| ledger.timestamp = NOW);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let token = Address::generate(&env);
    env.register(
        OrbitGuard,
        (
            owner,
            agent,
            token,
            10 * XLM,
            5 * XLM,
            86_400_u64,
            NOW + 100,
        ),
    );
}
