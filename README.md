# AutoPay Reactive — Recurring Payments & Allowance Engine

**Set it and forget it, for real:** create one payment plan — payee, token, exact amount, interval, lifetime cap — fund it once, and a Reactive Smart Contract executes every payment on schedule, forever, with no server, no keeper bot, and no private key sitting in a backend.

Built for the **Reactive Network Omni Chain Buildathon** (DoraHacks), track **"Set It and Forget It"**.

- Schedules live on **Reactive Lasna** (testnet, chainId 5318007); money moves on **Ethereum Sepolia**.
- The scheduler is driven by the on-chain **Event Cron** contract — no polling, no off-chain automation.
- The plan registry is itself reactive: the scheduler *listens* for `PlanCreated` events from the vault on Sepolia and registers new schedules on its own.

---

## Live deployment (testnet, verified on-chain)

| Component | Chain | Address |
|---|---|---|
| `AutoPayReactive` (scheduler RSC) | Lasna | `0x97c7ff6ba1D8E00120b1fd03f93cdd4271Ab7d14` |
| `AutoPayVault` (funds + executor) | Sepolia | `0xaA62b8B7ad8bE8c49262b4D33F0700aACFbe4D31` |
| `MockERC20` "tUSDC" (demo token) | Sepolia | `0xbE28725548f899F1e9322Be1DB8A8485014129ce` |

**Live proof — a plan that paid by itself, to completion.** Demo plan #1: pay **25 tUSDC every 60 s**, lifetime cap 75 tUSDC, funded with a 0.25 lREACT execution credit. With no further human action, the plan ran its **full lifecycle**:

- `PaymentExecuted` #1 — Sepolia tx `0xf50cc85974f2b9424031a2b7a2300620f8142d5177d6269bb6d77025db5be13d` (block 12228012)
- `PaymentExecuted` #2 — Sepolia tx `0x63cf0799958f741a6d42c67058dee740e7bc1b70fbe902614492a6ce0c345a03` (block 12228021)
- `PaymentExecuted` #3 — Sepolia tx `0xdba5dafcc2dcd1346baff97b15f88300a946efbd24afe76082ab4d452730b296` (block 12228030)
- Payee balance 0 → **75 tUSDC**; vault `paymentsMade = 3/3`; allowance remaining **exactly 0** — a fourth trigger was rejected by the vault (`AllowanceExceeded`), so the cap held with zero overpayment. Execution credit: 0.25 → 0.21 lREACT (0.01 debited per trigger, including the rejected one — the scheduler's mirror does not track the remaining cap; the vault's enforcement is the guarantee, and it held).

Full machine-readable evidence: [`deploy-result.json`](deploy-result.json). The mechanism was first proven end-to-end with a minimal spike ([`spike-result.json`](spike-result.json): Ping on Sepolia → `react()` on Lasna → callback delivered back on Sepolia).

---

## How it works

```
[User] ── deposit + createPlan(payee, token, amount, interval, cap) ──▶ AutoPayVault (Sepolia)
AutoPayVault ── emit PlanCreated ──▶ (Sepolia event)
AutoPayReactive.react()  [called only by the Reactive SYSTEM contract]
        → registers the schedule {planId, amount, interval, nextDue}
        … time passes …
Cron contract ── emit Cron100 ──▶ AutoPayReactive.react()        (Lasna, ~every 100 blocks)
        → plan due? execution credit sufficient?
        → SYSTEM.requestCallbackV_1_0( executePayment(rsc, planId, amount) ) ──▶ Callback Proxy (Sepolia)
AutoPayVault.executePayment() ── re-validates everything ──▶ transfers the exact amount to the payee
```

### Components

| Contract | Chain | Role |
|---|---|---|
| `contracts/AutoPayReactive.sol` | Lasna | Schedule registry + trigger engine. Subscribes to Cron ticks and to the vault's `PlanCreated` / `PlanCancelled`. Holds **no user funds** — only lREACT for its own operation. |
| `contracts/AutoPayVault.sol` | Sepolia | The vault and the executor. Source of truth for money: deposits, locked allowance, per-period payment state. |
| `contracts/MockERC20.sol` | Sepolia | Self-deployed demo token ("tUSDC", 6 decimals) so the demo depends on nobody else's faucet. |

### Subscriptions the RSC makes

1. **Cron events** from the legacy Cron system contract (`0x0000000000000000000000000000000000fffFfF`) on Lasna — the heartbeat.
2. **`PlanCreated`** from the vault on Sepolia — new schedules register themselves.
3. **`PlanCancelled`** from the vault on Sepolia — schedules remove themselves.

### The funding trap, designed-in (not bolted on)

The classic failure mode of autonomous contracts is silently running dry. AutoPay answers it inside the core design:

- **Per-plan execution credit.** Every plan carries its own lREACT credit on the scheduler (`fundPlan(planId)`, open to anyone — including the payee). Each triggered execution debits a fixed 0.01 lREACT.
- **Auto-pause, never silent death.** A due plan whose credit is too low flips to `PAUSED_FUNDS` and emits `PlanPausedLowFunds` — visible, per-plan, and it does not affect any other plan.
- **Auto-resume.** Refilling a paused plan to the minimum credit flips it back to `ACTIVE` (`PlanResumed`) and the schedule continues.
- **`TreasuryLow` event** when the scheduler's global balance runs low.

### Security model

- `react()` accepts calls **only from the Reactive SYSTEM contract** (`onlySystem`).
- The vault's `executePayment` is callable **only by the official Callback Proxy** (`onlyServiceProvider`), and the proxy injects the calling RSC's address as the first argument, which the vault checks against the one authorized scheduler (`onlyCallbackSender`) — a leaked or replayed callback cannot impersonate it.
- The vault re-enforces everything at execution time, trusting nothing from the scheduler: plan active, amount **exactly** as planned, `now >= nextDue`, that period not already paid (one payment per period, ever), allowance and balance sufficient. Effects are written before the transfer.
- Users' funds can only ever move to the payee, in the exact amount, at most once per period, up to the cap the payer set. Withdrawals respect the allowance locked by active plans.

---

## Repository layout

```
contracts/   AutoPayReactive.sol · AutoPayVault.sol · MockERC20.sol
             (+ the Tahap-1 spike trio: HelloReactive / HelloCallback / PingEmitter)
test/        AutoPaySystem.t.sol — 15 end-to-end & unit tests (Foundry, official lib)
lib/         reactive-lib-omni — the official Reactive library (vendored, unmodified)
script/      deploy & verification drivers (Node + ethers; Lasna sends use raw JSON-RPC)
deploy-result.json / spike-result.json — on-chain proof of the live runs
```

## Build & test

```bash
forge build
forge test        # 15 passed, 0 failed
```

Solidity 0.8.29 · Foundry · official `reactive-lib-omni` (imports via the `@reactive/` remapping).

## Engineering notes (learned live, kept honest)

- **Lasna transaction submission:** the ethers provider path against the public Lasna RPC intermittently fails with `could not coalesce error`, and its `pending` nonce can be stale. All Lasna sends in `script/` therefore use **raw JSON-RPC** (`eth_sendRawTransaction` with offline signing), nonce = max(latest, pending), with a retry that adopts the node's own "next nonce" hint. Sepolia sends use ethers normally.
- `AutoPayVault`'s constructor is intentionally non-payable (it custodies ERC20, not ETH); it is funded for callback settlement through the payable `receive()` inherited from `AbstractPayer` after deployment.
- The demo plan's interval (60 s) is the vault's `MIN_INTERVAL`; production plans would use day/week-scale intervals against the same code path — the Cron100 tick (~2 min) simply becomes a lower-resolution heartbeat relative to the schedule.

## Status

Live on Lasna + Sepolia testnets; the demo plan ran its full lifecycle autonomously (3/3 payments, cap exhausted exactly). Being submitted to the Reactive Omni Chain Buildathon on DoraHacks (deadline 6 Dec 2026).
