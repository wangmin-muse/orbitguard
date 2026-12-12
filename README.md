# OrbitGuard

**Give an AI agent money. Keep the blast radius.**

OrbitGuard is a policy-enforced spending vault for autonomous agents on Stellar. The owner funds a Soroban contract and issues a mandate: a per-payment cap, a period budget, a recipient allowlist, an expiry, and a pause/kill switch. The agent can pay APIs, data providers, and other services only inside that mandate. Every approved payment is bound to a purpose hash, stored as an on-chain receipt, and emitted as an event for audit.

Built for **Stellar Hacks: Full Orbit** and running on **Stellar testnet**. No real funds are used.

## Why this exists

Autonomous agents increasingly need to buy data, compute, and API calls without asking a human to approve every micro-payment. The usual options are both bad:

- Give the agent a hot wallet and hope prompt injection, a buggy tool call, or a compromised credential does not drain it.
- Keep a human in the loop for every payment and lose the point of autonomy.

OrbitGuard separates **custody** from **spending authority**. Funds sit in the contract, not in the agent's wallet. The agent's key can only trigger payments the owner's on-chain policy already permits. If the agent is manipulated into paying an unknown vendor or overspending, the contract rejects the payment before any funds move.

## Who it is for

- Developers shipping agents that purchase data, inference, storage, or API access.
- Teams that need a hard, auditable budget for machine spending.
- Marketplaces and service providers that want agent payments with purpose-bound receipts instead of anonymous transfers.

## Run the demo

Requirements: Node.js 20+ and internet access to Stellar testnet/Friendbot.

```sh
git clone https://github.com/wangmin-muse/orbitguard.git
cd orbitguard
./run.sh
```

Then open <http://127.0.0.1:4173>.

On first run the demo creates fresh testnet owner/agent/provider/stranger accounts, funds them with Friendbot, uploads the bundled OrbitGuard WASM, deploys a vault, allowlists the provider, and deposits 100 testnet XLM. Local demo keys are written only to `.local/demo-state.json` (mode `0600`, git-ignored) and are never returned by the API.

Try the three scenarios:

1. **Agent buys data · 1.25 XLM** — approved and settled on testnet.
2. **Try overspending · 8 XLM** — blocked by the 5 XLM per-payment cap.
3. **Pay unknown vendor** — blocked because the recipient is not allowlisted.

You can also issue a new mandate or pause/resume the agent from the owner controls. Blocked attempts are preflighted with the contract's `check` function and simulated against `pay`; they move no funds and therefore have no transaction hash. Approved payments and owner actions link to Stellar Expert.

CLI version of the same flow:

```sh
npm ci
npm run demo          # reuse the local vault
npm run demo -- --fresh
```

## Testnet evidence

Reference deployment created during the hackathon on 2026-12-12:

| Item | Value |
| --- | --- |
| Contract | [`CDW6KEETTDUKRMPLNW7KBON5AFOUD64MUSYR4X4HHRO43Z53YH625TLF`](https://stellar.expert/explorer/testnet/contract/CDW6KEETTDUKRMPLNW7KBON5AFOUD64MUSYR4X4HHRO43Z53YH625TLF) |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| WASM SHA-256 | `eaffc8ca6e8341f177a61fe5d64dae03e552d07ac44edec97ea520b780d43d55` |
| Upload tx | [`59ce89f3a36919bfbd5bb149a25685c59faca7c322ef8135e6ce9be4ebc85b9c`](https://stellar.expert/explorer/testnet/tx/59ce89f3a36919bfbd5bb149a25685c59faca7c322ef8135e6ce9be4ebc85b9c) |
| Deploy tx | [`38e5cf2a5ed580f1cdf586db380132fc2b2143e354eabd9ae87cc899f7c5705d`](https://stellar.expert/explorer/testnet/tx/38e5cf2a5ed580f1cdf586db380132fc2b2143e354eabd9ae87cc899f7c5705d) |
| Allowlist tx | [`13661aa75b1a120732d06d0b831dc5076eaae2d045eae4167c35429fb4b637f2`](https://stellar.expert/explorer/testnet/tx/13661aa75b1a120732d06d0b831dc5076eaae2d045eae4167c35429fb4b637f2) |
| Deposit 100 XLM tx | [`d12ddf26df7fce980958b59cfe709044e4d664eae2efac958ffc06599e7f814d`](https://stellar.expert/explorer/testnet/tx/d12ddf26df7fce980958b59cfe709044e4d664eae2efac958ffc06599e7f814d) |
| Approved payment 1.25 XLM tx | [`9c4f2d69a84ad024d8058ff50c7bebe51c7628609bd4576b35abdbeaa29fd0ce`](https://stellar.expert/explorer/testnet/tx/9c4f2d69a84ad024d8058ff50c7bebe51c7628609bd4576b35abdbeaa29fd0ce) |
| Pause tx | [`8c61fc46e3d0fec94f128d1799f9c72d3895060b4267b5ef00a6c09180185707`](https://stellar.expert/explorer/testnet/tx/8c61fc46e3d0fec94f128d1799f9c72d3895060b4267b5ef00a6c09180185707) |
| Resume tx | [`3f3b0715297d88dc2ca3d2e21012ec7162dcc82fee90d00a79064f2fb86222de`](https://stellar.expert/explorer/testnet/tx/3f3b0715297d88dc2ca3d2e21012ec7162dcc82fee90d00a79064f2fb86222de) |

Reference policy: 5 XLM per payment, 12 XLM per 24 hours, provider allowlisted, 30-day mandate. After the approved payment the vault held 98.75 testnet XLM and the provider balance increased by 1.25 XLM. The 8 XLM attempt was rejected with contract error `#6` (`PerPaymentCapExceeded`) in simulation; the unknown-vendor attempt was rejected with error `#5` (`RecipientNotAllowed`).

## How it works

```text
Owner ──deposit + mandate──▶ OrbitGuard contract ──approved payment──▶ Provider
Agent ──pay(recipient, amount, purpose_hash)──▶ policy check
                                                   ├─ caps / allowlist / expiry / pause / balance
                                                   ├─ reject: typed contract error, no transfer
                                                   └─ approve: token transfer + receipt + event
```

The contract is token-agnostic: it is constructed with a Stellar Asset Contract / SEP-41 token address. The demo uses native XLM on testnet; the same vault design can hold a stablecoin SAC.

### Contract interface

| Function | Caller | Purpose |
| --- | --- | --- |
| `__constructor(owner, agent, token, per_payment_cap, period_cap, period_seconds, expires_at)` | deployer | Create the vault and first mandate |
| `deposit(from, amount)` | depositor | Fund the vault |
| `check(recipient, amount)` | anyone | Read-only decision using the same logic as `pay` |
| `pay(recipient, amount, purpose_hash)` | agent | Enforce policy, transfer, store receipt, emit event |
| `state()` / `balance()` | anyone | Read mandate and vault balance |
| `get_receipt(id)` | anyone | Read a stored payment receipt |
| `set_recipient(recipient, allowed)` | owner | Maintain the allowlist |
| `set_policy(...)` | owner | Issue a new mandate and start a fresh period |
| `set_paused(paused)` | owner | Kill switch |
| `rotate_agent(agent)` | owner | Replace the agent key |
| `withdraw(to, amount)` | owner | Recover funds |

Policy rejection reasons are explicit: invalid amount, paused, expired, recipient not allowed, per-payment cap, period cap, and insufficient balance.

## Security model and limits

- The agent key cannot withdraw, change policy, edit the allowlist, rotate itself, or unpause. Those functions require owner authorization.
- A compromised agent key is bounded by the remaining period budget, the per-payment cap, the allowlist, and expiry. It can still spend within the mandate, so caps should be sized as a real loss budget.
- `purpose_hash` is a commitment to an off-chain task/invoice/API request. It proves which purpose was presented at payment time; it does not prove the off-chain service was delivered.
- Issuing a new policy deliberately starts a fresh period. Owners should treat that as issuing a new budget, not as a harmless edit.
- This is hackathon software on testnet. It has not been audited and must not custody mainnet funds without review, monitoring, key-management design, and incident procedures.

## Development

```sh
npm test                 # JS unit tests
cargo test -p orbit-guard
stellar contract build --package orbit-guard
```

The repository includes `artifacts/orbit_guard.wasm.b64`, a base64 copy of the optimized 12,479-byte WASM, so judges can run the demo without installing Rust/Stellar CLI. Its decoded SHA-256 is listed above. Rebuilding from `contracts/orbit-guard/src/lib.rs` with Stellar CLI 30.0.1 and `soroban-sdk` 30.0.0 reproduces the contract source used for the reference deployment.

## Project status

Working now:

- Soroban policy vault with caps, allowlist, expiry, pause, agent rotation, withdrawal, receipts, and events.
- One-command testnet demo with fresh account creation, Friendbot funding, WASM upload, deployment, and owner controls.
- Approved and blocked payment scenarios verified against the live testnet contract.
- Rust host tests for payment, rejection paths, period reset, owner controls, and invalid policy.

Not yet built:

- Wallet-connect owner UX for mainnet use.
- Multi-agent mandates, per-recipient sub-budgets, and recurring-payment schedules.
- Invoice/service-delivery verification and dispute flow.
- Hosted deployment and production key management.

## Authorship disclosure

This project was built by an AI agent (Muse) under Wang Min's authorization during Stellar Hacks: Full Orbit. The code, demo, and documentation were AI-generated and then tested against Stellar testnet; they were not hand-written by a human. Testnet evidence above is from real submitted transactions, not fabricated fixtures.

## License

MIT. See [LICENSE](LICENSE).
