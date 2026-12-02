# Unified Earn vaults design

Status: **approved for implementation; release qualification remains incomplete**.
Owner: Gizu maintainers. Reviewed: **2026-12-02**.
Source baseline: `origin/main` at `a4c01ebb208ce852b74e808fce0d8739518a198e`.
Implementation tasks: [implementation plan](UNIFIED_EARN_VAULTS.md).

## Agreed requirements

- Cover Ethereum `1`, Monad `143`, Robinhood `4663`, Base `8453`, Arbitrum One
  `42161` and Avalanche C-Chain `43114` as Earn destinations.
- Support compatible synchronous ERC-4626 vaults and Morpho Vault V1/V2 with
  canonical USDC, USDT or USDG underlying assets. A supported chain does not imply
  that every one of these tokens or every Morpho deployment exists on it.
- One deposit, position, amount/Max withdrawal, private-return and recovery
  experience. A compatible new vault is a registry/configuration addition after
  qualification, without a new screen, signer implementation or mobile release.
- Reuse existing components, distribution, native authorization, storage,
  reservations, gas/route engines and receipt validation by default.
- Preserve the working Steakhouse USDG and Pendle Ecosystem USDC flows and
  existing saved operations throughout rollout.
- Gizu Prime AUSD, old Monad-private balance recovery, public funding expansion,
  Swap changes and passkey/signing-identity changes are outside this project.

## Current implementation and consequences

`mobile/src/domain/earn/types.ts` and backend/native policies bind only the two
current vaults. `EarnScreen.tsx` routes Robinhood to `DepositJourneyScreen` and
Ethereum to `LegacyEthereumDepositScreen`. Android's deposit coordinator is
Robinhood-specific; the requested amount/Max withdrawal path is also restricted
to that profile. Ethereum has real staged execution and recovery, not an empty
implementation, but uses full redemption for the selected investment wallet and
separate private-return authorization.

Both configured vaults were independently returned by Morpho's public
`vaultV2ByAddress` API. They share a vault family; their chain execution differs.
The installed `@morpho-org/morpho-sdk` is `6.0.0` and already provides V2 Bundles
actions. Plain ERC-4626 routing is not provided by those protocol-specific
actions. iOS currently advertises Ethereum vault execution but not the complete
guided funding/payout/liquidity/deposit workflow. A JavaScript routing change
alone cannot deliver the agreed platform behavior.

Wallet derivation also checks `[1, 4663]`, and position/withdrawal state is keyed
by the two profile IDs. Adding environment values alone is insufficient today.
The first release replaces those restrictions with reusable policies; subsequent
compatible vault additions become configuration work.

## Approaches and selected direction

1. **Shared ERC-4626 foundation with Morpho extensions — recommended direction.**
   One lifecycle and one native policy contract; family adapters supply vault
   semantics and chain adapters supply execution. It matches the requested common
   behavior and avoids maintaining a second implementation for each vault.
2. Independent generic and Morpho product flows would duplicate state, screens
   and recovery. This conflicts with the agreed reuse requirement.
3. Expanding today's per-vault profile branches would retain the current scaling
   problem and is excluded.

The user selected both standards/families and all six chains. The contracts and
rollout choices below are proposed engineering decisions for review, not claims
that new providers or deployments have been qualified.

## Shared architecture

```mermaid
flowchart TD
  Catalog[Existing vault catalog] --> Registry[Validated, signed vault registry]
  Registry --> UI[Existing Earn screens and controllers]
  UI --> Flow[Existing native lifecycle, journals and reservations]
  Flow --> Policy[Shared Rust vault and operation policy]
  Policy --> Family[ERC-4626 / Morpho V1 / Morpho V2]
  Family --> Chain[Qualified chain execution and gas policy]
  Chain --> Receipt[Existing canonical receipt and private-credit verification]
  Receipt --> UI
```

### Registry and admission

The canonical vault ID is `eip155:<chainId>:<lowercase-vault-address>`, never a
symbol, curator name or list index. A `VaultDescriptorV1` contains `vaultId`,
`chainId`, `address`, `family`, `asset`, `shareDecimals`, `executionPolicyId` and
`descriptorHash`. `asset` contains the exact `address`, `symbol`, `decimals` and
Aurora `assetId`. Allowed families are `erc4626`, `morpho-v1` and `morpho-v2`.
The associated execution policy binds router/implementation identities, supported
actions, gas assets, transport and transaction limits.

Use proposed server configuration `EARN_VAULTS_JSON` for candidate entries and
`EARN_CHAIN_IDS=1,143,4663,8453,42161,43114` for new Earn admission. These are
separate from `FUNDING_CHAIN_IDS` and `CATALOG_VAULTS_JSON`. An operator validation
command checks contracts, `asset()`, decimals, family provenance, routing,
liquidity/gates and complete deposit/return feasibility. It produces a canonical
registry artifact with a revision and a secp256k1 signature from a dedicated
release key. Reuse existing viem/k256 verification primitives. The signing key
stays in operator/CI custody; it is not the wallet key, passkey key, gateway
recovery key, or an API-runtime secret. Initial native builds pin its public
identity. Never mint a production signing key automatically on API startup.

The backend serves the signed artifact through `GET /v1/earn/capabilities` and
checks fresh admission before new starts. Native verifies the signature and
descriptor, independently checks chain/asset/contract state, binds the chosen
descriptor into the user review, and rejects arbitrary calldata/spenders. Registry
JSON is data, not permission to execute a backend-supplied program. No symbol-only
USDT/USDC/USDG admission. Unknown families or unsupported token behavior remain
unavailable with a specific reason.

New native capabilities expose `earnVaultContractVersion: 3` and qualified
`earnVaultPolicies` tuples containing execution policy ID, chain, family and
actions. Admission requires an exact tuple match, not a Cartesian product of
separate supported-chain and supported-family lists. Unset v3 settings keep new
admission off without changing existing capabilities or recovery.

The normal add-vault procedure is edit candidate configuration, run qualification,
approve/sign the resulting registry revision, publish it, and verify admission.
No product code or app rebuild is involved for an already-supported family,
chain, token policy and execution policy. New chain/protocol mechanics remain a
family-level engineering change, not a per-vault integration.

### Vault families and atomic bounds

Share asset/share reads, integer conversions, previews, receipt decoding,
positions and request allocation. Plain ERC-4626 uses its standard capacity
functions and gate/simulation checks. Morpho V1/V2 reuse the installed SDK and
existing Bundles routing. V2 capacity comes from supported liquidity-adapter and
cap/gate calculations: its on-chain `max*` methods returning zero must not be
interpreted as the generic ERC-4626 answer. Do not ignore zero limits for plain
ERC-4626 vaults.

Deposit plans bind a minimum share output; exact-asset withdrawals bind a maximum
share burn; Max redemptions bind a minimum asset output. A preview or post-receipt
check cannot substitute for an atomic on-chain bound. Existing Morpho routing is
the default for Morpho. Plain ERC-4626 needs a qualified existing guarded router
with equivalent bounds; the ERC-4626 Alliance router is a candidate for source,
audit and deployment qualification, not an already-approved deployment. Reuse a
verified published implementation rather than build a new Gizu vault contract.
If a required chain lacks a qualified deployment, record that blocker and prepare
the reviewed deployment procedure; never silently fall back to unbounded calls.
Any deployment is a later operator action, not authorized by approving this plan.

Compatible scope means synchronous, single-asset vaults with verifiable routing,
adequate inflation protection and supported token behavior. ERC-7540 queues,
lockups, forced deallocation with penalties, in-kind exits and unrelated share
tokens require additional family support. They must not be advertised as an
ordinary immediate withdrawal.

### Six-chain execution and token policies

| Chain     | Reuse first                                                            | Required qualification/extension                                                                |
| --------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Ethereum  | Existing EOA execution, ETH liquidity and gas reserves                 | Descriptor-based vaults, guarded partial exits, coordinated lifecycle                           |
| Robinhood | Existing sponsored engine and USDG gas policy                          | Descriptor-based vaults; underlying token can differ from gas token                             |
| Monad     | Existing RPC and Pimlico/7702 transport primitives                     | Investment-wallet vault execution and gas policy, not Account-1 source authority                |
| Base      | Existing RPC and Pimlico/7702 primitives                               | Same Earn-purpose qualification; ETH-funded execution remains a reusable alternative            |
| Arbitrum  | Existing RPC and Pimlico/7702 primitives                               | Same qualification plus chain-specific fee/finality accounting                                  |
| Avalanche | Existing RPC, receipt utilities and incoming Biconomy source transport | EOA vault execution with automatic AVAX gas preparation using the generalized native-gas family |

Funding sponsorship is not proof of vault-execution sponsorship. Keep existing
Account-1 source policies and Avalanche's incoming permit flow unchanged. Do not
send an outgoing vault withdrawal through a funding operation or assume USDT
supports EIP-2612. Reuse transaction construction/transport mechanics only after
adding separate Earn-purpose native policy and investment-role checks.

Gas, vault underlying, source public USDC and canonical private Base-USDC are
separate assets. Gross budgets remain six-decimal private/source USDC. Quotes
include all required underlying conversion and gas bootstrap within that budget.
Use a registered stablecoin gas asset where sponsorship is qualified; otherwise
generalize the existing native-gas preparation/reserve mechanism. No new manual
top-up screen. Native aggregates bounded child actions in the existing approval
flow; a changed financial envelope still requires fresh review. Unsupported
liquidity or fee funding must stop preparation before money leaves its source.

Token policies use integer amounts and actual decimals, support zero-reset
approvals where needed, do not assume permits, and refuse unsupported rebasing or
fee-on-transfer behavior. A USDT/USDC/USDG label does not override on-chain identity.

### Distribution and ownership invariants

Keep `choose_buy_legs`/`chooseEarnDistribution`, `earn_distribution_allocations`
and the persisted weights/offset rules as the single source of truth. Input is
the original gross USDC budget, not converted 18-decimal underlying amounts.
Exact existing tiers: below 5 USDC one wallet; 5–20 inclusive two; above 20–100
two or three; above 100–1,000 three or four; above 1,000 four or five. Preserve
70%–130% random weight bounds, total 10,000 bps, integer floors and final remainder.
Quote failure, retry, configuration refresh or chain choice never rerolls the
weights or changes the reserved wallet set. New distributed cycles remain
all-invest; saved historical hold/invest splits keep their existing meaning.

Keep all historical paths for chain 1/4663, including legacy cycle-zero paths and
the distribution path `m/44'/60'/145'/<chainId>'/<cycleIndex*8+slot>`.
Extend the supported-chain guard, not the derivation formula. Preserve the existing
wallet-global monotonic cycle allocator and attach one immutable vault descriptor
to each new cycle. Do not introduce per-vault counters that could reuse the same
chain/cycle/slot address. Save reservations before signing; stale backup/discovery
merges retain high-water marks and unknown coverage.

Position and withdrawal keys include vault ID, descriptor hash, wallet generation,
cycle and slot. Underlying decimals, share decimals and USDC valuation units stay
distinct. Never aggregate two vaults merely because both hold USDC on Ethereum.

### Deposits, withdrawals and recovery

Reuse the current native state machine: prepare the gross budget; authorize the
bounded manifest; execute each source once; authenticate private credit; perform
the existing per-slot private handoff; bootstrap fees where necessary; approve and
deposit into the chosen vault; verify canonical shares; mark invested. Progress
stays on the current screen. User-visible steps do not expose internal adapters.

Generalize `useRequestedWithdrawal`, `WithdrawalSelection`, native withdrawal
balances and `allocateWithdrawal` to every admitted vault. Ordinary amounts use
exact-asset withdrawal, or a family-equivalent bounded redemption, and Max uses
all currently redeemable shares. Allocation keeps existing cycle/slot order and
leaves unselected shares invested. Preview, capacity and actual receipts bind
each portion. Never redeem everything and redeposit the difference.

Reuse `RobinhoodWithdrawalPanel`'s guided redeem/private-return orchestration by
making it descriptor-based; keep old-named exports only as compatibility shims.
The same native approval covers the existing bounded portion and its later
private return; amount/recipient/gas/fee increases require fresh approval. Reuse
receipt-derived return budgets and settlement/minimum-credit verification. Total
private balance alone is not proof that this withdrawal returned. UI completion
requires authoritative native completion and verified credit, including on restart.

New operations use `earnContractVersion: 3` and versioned native rows. Historical
`ethereum-usdc`/`robinhood-usdg` profiles resolve to immutable descriptors for their
exact original vaults. Existing quotes, endpoints, serialized rows, signed bytes,
receipts, nonce guards and amount semantics remain readable and resumable through
their original handlers. Do not reinterpret a saved full exit as a partial one.
Do not delete those handlers when the new UI switches to common controllers.

Persist descriptor snapshots and policy revision with new rows. Removing a vault
from admission stops new deposits, not position display, withdrawals or saved
submission/receipt recovery. Withdrawal availability is independently evaluated
from deposit admission. Expired registry admission does not revoke a sealed
already-signed operation; changed on-chain code/state may require safe recovery.

Extend the existing encrypted storage, backup and recovery-sync mechanisms. Keep
backup versions 1–3 readable, preserve their authenticated envelopes, and add
backup version 4 for descriptor-bearing cycles. Only such wallets write v4; never
rewrite old backup files in place. Both hosts must round-trip v4 and preserve
legacy metadata. An old build may reject a new v4 backup; it must never accept it
as an old profile or a different vault. No per-vault backup ceremony is added.

### Platforms and reuse boundary

Android generalizes its current coordinator and low-level engines. iOS reuses
`EarnVaultEngine`, funding/portfolio primitives, native ceremony and journals;
its missing guided host wiring must be implemented against the same Rust policies,
serialized contracts and fixtures. There must be no second JavaScript Earn flow
or independently invented Swift allocation/signing policy. Both hosts are in the
delivery scope; Android completion must not be reported as iOS parity.

For new v3 operations, extract portable action-selection and immutable binding
checks into shared Rust helpers. Android's current coordinator remains the host
and engine dispatcher; Swift supplies the corresponding thin lifecycle/storage
host. Existing v1/v2 coordinator behavior is not rewritten as part of this extraction.

## Rollout and acceptance

First add contracts and recovery readers without changing current admission or
routing. Verify exact baseline behavior for both current vaults. Then run the new
planner in read-only comparison mode, migrate only new starts through capability
negotiation, and qualify additional family/chain combinations. Retain the old
Steakhouse/Pendle execution handlers as long as their saved work exists.

Rollback disables new v3 starts but keeps the compatible recovery deployment and
native readers. Do not roll back to binaries that cannot decode live v3/v4 state.
Never change the canonical private asset or reuse `FUNDING_CHAIN_IDS` as an Earn
destination flag. This project does not fix or relabel pre-Base private balances.

Completion requires all six chain adapters, a standard and Morpho contract matrix,
Android/iOS lifecycle and restore tests, and funded/device qualification where
enabled. If a family has no real deployment on a chain, prove it with controlled
fork fixtures and leave that nonexistent vault unlisted. If required infrastructure
or liquidity is unavailable, report the exact blocked combination; disabled flags
alone are not proof that six-chain support was delivered.

## Sources and evidence

- [ERC-4626](https://eips.ethereum.org/EIPS/eip-4626): shares, previews, withdrawal
  limits and standard deposit/withdraw/redeem operations.
- [Morpho deposit/withdraw integration](https://docs.morpho.org/developers/earn/tutorials/assets-flow/):
  V2 capacity/gate handling and differences from standard `max*` views.
- [Morpho Bundles](https://docs.morpho.org/developers/contracts/bundles/): supported
  guarded routing; Bundler3 is deprecated and is not the default for new work.
- [ERC-4626 Alliance router](https://github.com/ERC4626-Alliance/ERC4626-Contracts):
  reusable generic guarded-router candidate; publication is not qualification.
- Current repository evidence: `EarnScreen.tsx`, `VaultWithdrawalScreen.tsx`,
  `EarnDepositPreparer.kt`, `earn_distribution.rs`, `earn_execution.rs`,
  `EarnVaultRPC.swift`, `funding-chains.ts` and `catalog/native-catalog.ts`.

No implementation, new contract deployment or financial transaction was performed
to create this design.
