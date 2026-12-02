# Unified Six-Chain Earn Vaults Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver one reusable Earn experience for compatible ERC-4626 and Morpho
USDC/USDT/USDG vaults across six chains while preserving current deposits, exits
and recovery.

**Architecture:** Generalize existing screens, native coordinators and journals
around an immutable vault descriptor. Use a standard ERC-4626 foundation with
Morpho extensions and separate qualified chain-execution policies. Reuse shared
Rust financial policy and distribution; keep legacy handlers as compatibility
dispatchers for saved operations.

**Tech Stack:** Existing Expo/React Native/TypeScript, Kotlin/Swift, Rust/UniFFI,
Fastify/viem, Morpho SDK `6.0.0`, current funding/gas/route providers and Anvil.

**Spec:** [Unified Earn vaults design](UNIFIED_EARN_VAULTS_DESIGN.md).

Status: **implementation in progress; new v3 admission remains disabled**.
Owner: Gizu maintainers. Reviewed **2026-12-02** against `origin/main` at
`a4c01ebb208ce852b74e808fce0d8739518a198e`.
The repository's feature-plan directory is used instead of creating a second
planning-document tree.

At execution, start from a clean isolated checkout of current `main` and review
changes since this baseline. Do not implement from the older
`feat/private-funding-base` checkout or move its unrelated certificate edits into
this project. The initial planning commit contained documentation only.

The shared registry, adapters, native cycle/readers, coordinators, amount/Max
controllers and catalog are implemented behind independent executor admission.
Concrete native guarded signing, source funding, private payout, capped Base sponsorship
and scoped return bindings now exist. Automatic gas suballocation and the shared release
configuration passed the recorded automated integration checks. This is not yet a qualified
six-chain release: deployed guarded-router provenance, provider delivery evidence,
funded acceptance and device/restore qualification remain incomplete. Existing vault entry and saved
operation handlers remain active. The exact provider limits and release procedure
are recorded in [backend admission](../../backend/docs/earn-v3-admission.md) and
the [qualification matrix](../internal/earn-execution-qualification.json).

See the [integration verification record](../internal/UNIFIED_EARN_VAULTS_VERIFICATION.md)
for fresh review-fix evidence and remaining release checks.

## Global constraints

- Chains: Ethereum `1`, Monad `143`, Robinhood `4663`, Base `8453`, Arbitrum One
  `42161`, Avalanche `43114`. All six are deliverables, not funding-derived claims.
- Canonical private collateral remains Base-private USDC. Public funding origins,
  Account-1 source policies, Swap and public cashout contracts remain unchanged.
- Underlyings: exact registered USDC/USDT/USDG contracts. Use actual asset/share
  decimals; unsupported token behavior cannot be enabled by its symbol.
- Preserve the current distribution tiers, randomness, 10,000-bps weights,
  cumulative offsets, final remainder, saved wallet set and all-invest semantics.
- Preserve historical derivation paths, signed bytes, receipts, pending journals,
  and existing Steakhouse/Pendle handler meanings. No wipe or asset relabeling.
- One existing UI journey and normal native approval flow. Internal chain/token
  mechanics cannot introduce manual gas-top-up or per-vault setup screens.
- Android API 28+ and iOS 18+ native wallet boundaries remain. Rust `1.94.1`,
  existing package lockfiles and Expo SDK 57 remain; no unrelated dependency upgrade.
- Gizu Prime AUSD, pre-Base private-balance recovery and test APK/passkey-certificate
  work are excluded. Pending certificate edits in the workspace are unrelated.

## Review focus

1. Two vaults with the same symbol on the same chain must never share position,
   withdrawal or signing identity. Task 3 owns the cross-vault tests.
2. Restart after a signature, provider timeout or uncertain inclusion must never
   reroll, allocate another recipient or submit a different intent. Tasks 5/7 own it.
3. Standard zero capacity and Morpho V2's zero `max*` behavior must stay distinct;
   liquidity/gates must bound Max. Task 4 owns these tests.
4. Registry disablement/expiry and old saved work must not strand existing exits.
   Tasks 1/7/10 own compatibility and withdrawal-admission tests.
5. Different asset/share decimals, zero-reset approvals and a different fee token
   must preserve the gross USDC budget and exact withdrawal portion. Tasks 2/4/7 own it.

## Existing components to reuse

| Responsibility         | Existing owners                                                                                            | Planned change                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Deposit UI             | `DepositJourneyScreen`, `useDepositJourney`, `depositJourney` service                                      | Select by descriptor/capability rather than profile-name branch        |
| Position/withdrawal UI | `VaultPositionScreen`, `VaultWithdrawalScreen`, `RequestedVaultWithdrawalScreen`, `useRequestedWithdrawal` | Generalize identity, amounts, labels and shared guided child panel     |
| Progress/details       | `ProgressLadder`, `WithdrawalLadder`, `Surface`, `HoldingDetails`, `PrivateBalanceRefresh`                 | Reuse unchanged where contracts permit                                 |
| Native deposit         | `EarnDepositCoordinator`, `EarnDepositPreparer`, `EarnDepositApproval`, `EarnDepositHost`, journals        | Parameterize v3; preserve old row dispatch                             |
| Native execution       | `EarnVaultEngine`, `EarnSponsoredEngine`, payout/liquidity engines and reconcilers                         | Reuse mechanisms with explicit Earn-purpose/family/chain policies      |
| Withdrawal allocation  | `allocateWithdrawal`, `EarnWithdrawalPortion`, native withdrawal balances                                  | Remove Robinhood-only identity; retain slot order and remaining shares |
| Distribution           | `choose_buy_legs`, `chooseEarnDistribution`, `earn_distribution_allocations`                               | Call unchanged; add regression vectors across all six chains           |
| Portfolio/recovery     | `EarnInvestmentPositions`, owned portfolio, `WalletStore`, backup/recovery sync                            | Add immutable vault identity and six-chain discovery                   |
| Backend                | Existing deposit/exit planners, simulation, operation coordinator, recovery envelopes, Aurora routes       | Shared v3 adapters; retain existing endpoints/readers                  |

No `BaseEarnScreen`, `UsdtWithdrawalScreen`, per-vault engine or alternative
distribution implementation is introduced. Old-named exports may remain as thin
compatibility adapters, not separate new-product workflows.

## Proposed contracts and configuration

Types mirror the design and must use the same names in backend, bridge and Rust
fixtures:

```ts
type EarnChainId = 1 | 143 | 4663 | 8453 | 42161 | 43114;
type VaultFamily = "erc4626" | "morpho-v1" | "morpho-v2";
type VaultId = `eip155:${EarnChainId}:0x${string}`;
type VaultRefV1 = {
  vaultId: VaultId;
  descriptorHash: string;
  registryRevision: string;
};
type VaultDescriptorV1 = {
  vaultId: VaultId;
  chainId: EarnChainId;
  address: string;
  family: VaultFamily;
  asset: {
    address: string;
    symbol: "USDC" | "USDT" | "USDG";
    decimals: number;
    assetId: string;
  };
  shareDecimals: number;
  executionPolicyId: string;
  descriptorHash: string;
};
type VaultWithdrawalRequestV3 = {
  earnContractVersion: 3;
  vault: VaultRefV1;
  amount: { kind: "assets"; atoms: string } | { kind: "max" };
};
```

Native metadata supplies wallet generation/cycle/slot, source addresses, selected
recipients, distribution and nonce reservations; JavaScript cannot supply them as
authority. Every v3 proposal/recovery envelope binds the descriptor snapshot,
hash, action, chain, actual asset/share units, exact recipients, gross USDC budget,
gas/fee caps, deadline and operation/revision. Preview data is never signing authority.

New backend planning lives under its own versioned surface:

- `GET /v1/earn/capabilities`: signed registry, admission and execution-policy capabilities.
- `POST /v1/earn/v3/plan`: strict discriminated action union for `deposit`,
  `withdraw`, `redeem`, `private-payout`, `private-return` and `gas-bootstrap`.
- `POST /v1/earn/v3/withdrawal-balances`: vault-bound portion capacities.
- `POST /v1/earn/v3/settlement`: operation-scoped canonical receipt/private-credit evidence.

Use the existing provider submit/status transports behind these native operations;
do not create a second relay service. Source-funding routes retain their existing
contracts and Account-1 purpose. Any additional sponsored vault envelope must
carry Earn-purpose validation; it cannot masquerade as a source funding request.
Keep the current `/v1/earn/private-balance` response and every existing route's
accepted contract unchanged. New v3 requests cannot be silently decoded as legacy
requests or cause another `ASSET_INVALID` cutover for a working current client.

New native capability fields are `earnVaultContractVersion: 3` and
`earnVaultPolicies`, a list of `{ executionPolicyId, chainId, family, actions }`.
The backend exposes the corresponding qualified policy tuples. Match exact tuples
with the signed descriptor: do not infer a supported combination from separate
chain and family arrays. Legacy capability fields keep their current meanings.

Proposed new configuration, documented and validated by Task 1:

| Setting                            | Purpose                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `EARN_VAULTS_JSON`                 | Operator/CI candidate registry; unknown entries never grant unsigned runtime authority           |
| `EARN_CHAIN_IDS`                   | New Earn admission; explicit six-chain set after qualification, independent of funding           |
| `EARN_REGISTRY_MANIFEST_JSON`      | Validated release-signed registry artifact served by the backend                                 |
| Existing RPC/provider/fee settings | Reuse first; add named chain execution settings only where qualification demonstrates a real gap |

Unset new settings disable new v3 admission only. Existing vault admission,
funding capabilities and saved-operation recovery continue with their current
configuration; upgrading readers must not require operators to enable v3.

The registry-signing private key is supplied only to the operator signing command
through a protected file, not to the app or API runtime. The first upgraded native
release pins its verification identity. Later vault additions require a registry
release rather than an app build. Keep `EARN_GATEWAY_RECOVERY_KEY` unchanged.

## Task 1: Versioned registry and legacy capability coexistence

**Files:** create `backend/src/domain/earn-vaults.ts`,
`backend/src/http/routes/earn-capabilities.routes.ts`,
`backend/scripts/qualify-earn-vaults.ts`, `backend/scripts/sign-earn-registry.ts`,
`backend/test/domain/earn-vaults.test.ts`,
`backend/test/http/earn-capabilities.routes.test.ts`; modify `backend/src/app.ts`,
`backend/src/env.schema.ts`, `backend/.env.example`,
`backend/src/adapters/catalog/native-catalog.ts` and
`backend/src/adapters/catalog/configured-opportunities.ts`.

**Interfaces:** `parseEarnVaultCandidates(json): VaultCandidateV1[]`;
`qualifyEarnVaults(candidates, providers): Promise<RegistryCandidateV1>`;
`signEarnRegistry(candidate, keyFile): SignedEarnRegistryV1`;
`resolveVault(ref, purpose: "new-deposit" | "withdraw" | "recover"): VaultDescriptorV1`.
Signed wire format uses canonical sorted JSON and domain
`gizu:earn-vault-registry:v1`; k256/viem sign/verify the exact EIP-191 message.
Registry entries keep deposit admission outside the immutable descriptor hash.

`SignedEarnRegistryV1` is `{ body, signature }`. Its body contains `version: 1`,
`revision` (canonical unsigned decimal string), `issuedAtMs`, `validUntilMs`,
`entries: [{ descriptor, depositEnabled }]` and `executionPolicies`. Entries sort
by vault ID and policies by policy ID; recursively sort object keys and serialize
compact UTF-8 JSON with integer timestamps. The EIP-191 message is the exact
domain, a newline, and that canonical body. Signature is a 65-byte `0x` hex
secp256k1 signature; native recovers and matches the pinned release signer.
`descriptorHash` is keccak256 of its canonical descriptor excluding the hash
field itself. New admission rejects expired, invalid and older-than-observed
registry revisions; recovery retains the sealed historical descriptor and policy.
Manifests contain public policy data only, never provider credentials.

- [ ] Add failing tests `registry_rejects_wrong_asset_chain_and_unsigned_entry`,
      `disabled_deposit_preserves_saved_withdrawal`, and
      `old_capabilities_and_routes_are_unchanged`. Also test an unsupported
      family/chain policy tuple and unset-v3 settings. Freeze current two-profile API fixtures.
- [ ] Run `cd backend && node --experimental-transform-types --test test/domain/earn-vaults.test.ts test/http/earn-capabilities.routes.test.ts`; new contract tests must fail before implementation.
- [ ] Implement bounded schema, signed registry artifact, exact native-profile
      aliases and `GET /v1/earn/capabilities`. Bootstrap existing aliases without
      changing old clients or automatically enabling v3 starts.
- [ ] Rerun these tests and `npm --prefix backend run typecheck`; require zero failures.
- [ ] Commit this registry/coexistence slice independently.

## Task 2: Qualify six chain execution policies and guarded routing

**Files:** create `backend/src/adapters/earn/execution-policy.ts`,
`backend/src/adapters/earn/qualification.ts`,
`backend/test/adapters/earn/execution-policy.test.ts`,
`backend/test/adapters/earn/qualification.test.ts`, and
`docs/internal/earn-execution-qualification.json`; modify existing RPC, gas-policy,
`pimlico/monad-funding.ts`, `biconomy/source-funding.ts` and liquidity helpers only
where reusable transport extraction is necessary.

**Interfaces:** `qualifyExecutionPolicy(chainId, family, providers): Promise<QualifiedExecutionPolicyV1>`;
`prepareEarnExecution(input): Promise<BoundedExecutionEnvelopeV3>`.
The artifact binds addresses, runtime hashes, factory/implementation provenance,
asset support, fees, finality and guarded calldata policy. No provider support is
inferred from a chain enum or a successful public-funding test.

- [ ] Add failing `funding_role_cannot_authorize_vault_calls`,
      `usdt_does_not_require_permit`, `gas_asset_differs_from_underlying`, and
      `missing_guarded_router_blocks_admission` tests for all six IDs.
- [ ] Run `cd backend && node --experimental-transform-types --test test/adapters/earn/{execution-policy,qualification}.test.ts`; require the new policies to fail first.
- [ ] Qualify the design's chain matrix. Reuse ETH/native-gas mechanisms and
      qualified sponsorship mechanics without widening source-funding authority.
      Keep Avalanche Biconomy permits incoming-only; use the shared native-gas family
      for its vault transactions. Record any router/provider gap explicitly.
- [ ] Verify runtime bytes against pinned published source/builds. Qualify an
      existing generic guarded ERC-4626 router; a missing deployment requires a
      reviewed operator deployment runbook, not a custom vault implementation or an
      unbounded direct-call fallback. Fork-test fees/allowances/refunds and bounded
      atomic output checks. Do not mark the six-chain milestone passed while a
      necessary policy remains unqualified.
- [ ] Commit policy data, reusable mechanics and evidence; no live deployment.

## Task 3: Vault-bound identity, derivation and saved-state compatibility

**Files:** create `mobile/modules/gizu-stored-signer/core/src/earn_vault.rs`,
`mobile/modules/gizu-stored-signer/core/src/earn_flow.rs`,
`mobile/src/domain/earn/vaults.ts`; modify core `lib.rs`, `earn_distribution.rs`,
`earn_auth.rs`, `wallet_discovery.rs`, Android `WalletStore.kt`, `EarnDistribution.kt`,
`WalletDiscoveryRegistry.kt`, `BackupCodec.kt`, and Swift `Storage/WalletCrypto.swift`,
`Storage/WalletStorage.swift`, `Storage/BackupCodec.swift` and current Earn identity helpers.

**Interfaces:** Rust `validate_earn_vault_descriptor(registry_json, ref_json)`;
`next_earn_action(state_json) -> EarnNextAction`; `resolve_legacy_vault(profile_id)`;
existing derivation exports keep their signatures and formulas. `EarnNextAction`
names only bounded engine actions, references saved child IDs and never contains
arbitrary calldata or a request to repeat a completed child.
Shared `EarnVaultOperationV3` owns `prepare(snapshot_json)`, review-hash binding,
`approve(review_hash, now_ms)` and `sign(expected_revision)` for descriptor-bound
actions. The host supplies the saved native role/cycle/slot and handles passkey
approval; no arbitrary-signing bridge method is introduced.

- [ ] Add failing `two_same_asset_vaults_are_isolated`, `six_chain_derivation`,
      `legacy_addresses_and_signed_rows_unchanged`, `cross_vault_revision_rejected`,
      `backup_v1_v2_v3_read_v4_roundtrip` and `stale_restore_cannot_reuse_cycle` fixtures.
- [ ] Run `cargo test --locked --manifest-path mobile/modules/gizu-stored-signer/core/Cargo.toml earn`; require new-chain/descriptor tests to fail first.
- [ ] Extend the allowlist to all six without changing derivation domains; retain
      wallet-global cycle allocation. Persist descriptor/policy snapshots in v3 cycle
      rows and introduce backup v4 only for such metadata. Read old rows through exact
      immutable aliases, preserving original signed payload text and old reader limits.
- [ ] Regenerate bindings through the existing build script and run Rust plus
      Kotlin/Swift storage/identity/backup fixture tests. No generated binding edits.
- [ ] Commit identity/format readers before enabling any new operation writer.

## Task 4: Common ERC-4626 and Morpho vault adapters

**Files:** create `backend/src/adapters/earn/vault-adapter.ts`,
`backend/src/adapters/earn/erc4626.ts`, `backend/src/adapters/earn/morpho.ts`,
`backend/test/adapters/earn/erc4626.test.ts`,
`backend/test/adapters/earn/morpho-vaults.test.ts`; generalize existing
`vault.ts`, `robinhood-vault.ts`, deposit/withdrawal planners and `exit-snapshot.ts`;
extend shared core `earn_vault.rs`, `earn_execution.rs`, `earn_sponsored.rs`.

**Interfaces:** `VaultAdapter.snapshot(descriptor, owner, block): Promise<VaultSnapshotV1>`;
`planDeposit(input): Promise<VaultActionV3>`;
`planWithdraw(input: VaultWithdrawalRequestV3): Promise<VaultActionV3>`.
Snapshots include actual shares, assets, both decimals, capacity, gates and block
identity. Action envelopes carry atomic `minShares`/`maxShares`/`minAssets` bounds.

- [ ] Add failing standard and Morpho V1/V2 vectors: distinct decimals, zero
      capacity, V2 zero `max*`, depleted liquidity, gated owner/router, share-price
      movement, zero-reset approval, changed underlying and hostile output routing.
- [ ] Run `cd backend && node --experimental-transform-types --test test/adapters/earn/{erc4626,morpho-vaults}.test.ts`; verify failures are missing new behavior.
- [ ] Reuse existing viem reads, simulations and Morpho SDK calls. Implement one
      standard adapter and one Morpho family extension; strict native decoders check
      the exact chosen route, sender, vault, recipient, assets, bounds and fee caps.
      Ordinary Max never silently invokes force deallocation, penalties or in-kind exits.
- [ ] Prove transaction-time slippage bounds with adversarial fork tests; receipt
      checks alone do not satisfy this step. Retain the old planners as saved-row adapters.
      Router plans use exact allowances and owner-bound refunds, leave no newly
      supplied assets stranded in a shared router, and cannot insert arbitrary calls.
- [ ] Commit the adapters and policy vectors independently.

## Task 5: Generalize the existing Android deposit coordinator

**Files:** modify Android `earn/EarnDepositCoordinator.kt`, `EarnDepositPreparer.kt`,
`EarnDepositGateway.kt`, `EarnDepositEngineAdapter.kt`, `EarnDepositApproval.kt`,
`EarnDepositJournal.kt`, existing payout/liquidity/gas engines and
`GizuStoredSignerModule.kt`; backend `native-gateway.ts`, `private-payout.ts`,
`payout-preview.ts`, `fee-policy.ts`, `earn-native.routes.ts` and `earn-payout.routes.ts`;
create `backend/src/http/routes/earn-vaults.routes.ts` and
`backend/test/http/earn-vaults.routes.test.ts`, and register the v3 routes in `app.ts`.
Extend the chain/asset bindings in core `private_earn_payout.rs`, `earn_payout.rs`,
`earn_fees.rs` and `earn_ethereum_liquidity.rs` through v3 policy types while
preserving their old parsers. Reuse backend Aurora settlement/minimum-return code
with the additional operation-bound vault identity, not a second balance tracker.
Extend existing `EarnDeposit*Test.kt` suites; create `EarnVaultDescriptorTest.kt`.

**Interfaces:** `prepareEarnDepositV3(walletId, vault: VaultRefV1, budgetAtoms, draftId?)`;
`findEarnDepositV3(walletId, vaultId)`; retain existing confirm/resume/cancel method
names with version dispatch. Android drives the shared v3 action decisions and
delegates actual execution to existing low-level engines.

- [ ] Add failing baseline-equivalence tests plus six-chain source→credit→payout→gas→vault
      scenarios, expired quotes, interruption after signing, failed one-source funding,
      destination disablement, and a second vault on the same chain.
- [ ] Run `./gradlew :gizu-stored-signer:testDebugUnitTest --tests 'io.gizu.storedwallet.EarnDeposit*Test'`
      from `mobile/android`; require new v3 tests to fail first.
- [ ] Parameterize the coordinator using descriptors and chain policies. Keep
      funding Account 1, private Base-USDC proof, exact allocation offsets and saved
      gas reserves. Unsupported route/fee combinations fail preflight before source spend.
- [ ] Compare old and new Steakhouse transcripts for approval count and completion;
      test the unchanged distribution thresholds ±1 atom on each chain and prove no
      reroll after reload. Run the existing native funding and cashout regressions too.
- [ ] Commit the v3 coordinator behind admission, with legacy readers still active.

## Task 6: Reuse the deposit and position UI for every registered vault

**Files:** modify `mobile/src/domain/earn/{types,catalog,depositJourney}.ts`,
`mobile/src/services/earn/depositJourney.ts`, `mobile/src/services/wallet/nativeBridge.ts`,
`mobile/src/features/earn/{EarnScreen,DepositJourneyScreen,VaultPositionScreen}.tsx`,
`useDepositJourney.ts`, `EarnProvider.tsx`, navigation types, opportunity actions,
`domain/wallet/portfolioValue.ts` and `services/wallet/investmentPositions.ts`.
Extend `deposit-journey.functional.test.tsx`, `legacy-deposit.functional.test.tsx`,
`earn-wallets.functional.test.tsx` and catalog/detail tests.

**Interfaces:** `catalogEarnVault(opportunity, capabilities): VaultDescriptorV1 | null`;
`useDepositJourney(vault: VaultRefV1, savedJourneyId?)`;
`portfolioVaultPosition(snapshot, vaultId)` with legacy profile aliases for old callers.

- [ ] Add failing parameterized real-screen tests for all families and six chains,
      using two same-chain USDC vaults and a USDT vault with different share decimals.
- [ ] Run `npm --prefix mobile test -- --watchman=false --runTestsByPath tests/functional/earn/deposit-journey.functional.test.tsx tests/functional/earn/legacy-deposit.functional.test.tsx`.
- [ ] Route new qualified starts to the existing `DepositJourneyScreen`; generalize
      its labels, budget and progress. Reuse position cards and refresh ownership.
      Existing saved Ethereum stages remain resumable through their current handler;
      no new setup or gas-funding page appears.
- [ ] Prove descriptor-based positions and native admission agree with catalog
      actions. Adding a fixture registry row alone must enable its compatible UI flow.
- [ ] Commit the shared entry/position wiring without deleting legacy components.

## Task 7: Generalize amount/Max withdrawals and private returns

**Files:** modify `withdrawalSelection.ts`, `useRequestedWithdrawal.ts`,
`RequestedVaultWithdrawalScreen.tsx`, `VaultWithdrawalScreen.tsx`,
`RobinhoodWithdrawalPanel.tsx`, `useVaultPosition.ts`, withdrawal services/storage,
Android `EarnWithdrawalPortion.kt`, `EarnWithdrawalEngine.kt`, `EarnWithdrawalGateway.kt`,
`EarnReturnCompletion.kt`, vault/payout journals, backend `exit-snapshot.ts`,
exit/return planners and routes. Extend `vault-position.functional.test.tsx`,
withdrawal unit tests, `EarnWithdrawal*Test.kt` and native Rust tests.
Here `withdrawalSelection.ts` is `mobile/src/domain/earn/withdrawalSelection.ts`;
screen/hooks/panels are under `mobile/src/features/earn/`. Also update
`backend/src/adapters/aurora/{minimum-return,settlement}.ts`, Android
`earn/EarnMinimumReturn.kt` and the shared v3 return bindings in `earn_vault.rs`
without changing Base-private collateral or legacy receipt meanings.

**Interfaces:** `readVaultWithdrawalBalances(walletId, vault: VaultRefV1)`;
`allocateWithdrawal(amountAtoms, positions)` keeps its existing ordered allocation
algorithm; `WithdrawalSelectionV2` adds `vault: VaultRefV1` and asset units.
`prepareVaultWithdrawalV3(request)` binds an amount or Max and the saved portions.

- [ ] Add failing partial/Max scenarios for both existing vaults and each new
      family/chain; include insufficient liquidity, dust, residual shares, two vaults
      with identical symbols and an already-pending legacy full redemption.
- [ ] Run `npm --prefix mobile test -- --watchman=false --runTestsByPath tests/unit/earn/withdrawalSelection.test.ts tests/functional/earn/vault-position.functional.test.tsx` and targeted native withdrawal tests.
- [ ] Generalize the existing requested-withdrawal flow and guided child panel;
      keep compatibility exports as thin delegates. Fresh exits from historical
      positions use their original key paths once no pending legacy operation blocks
      them. Never move or redeposit positions merely to adopt a new descriptor.
- [ ] Verify only selected shares burn; only canonical receipt-derived proceeds
      fund the return; fees remain within the approved portion; final Base-private
      credit is authenticated. Resume exact bytes after process death or unknown send;
      removal from new-deposit admission must not strand a withdrawal or recovery.
      A saved Max request fixes its approved shares/amount at preparation; a later
      external deposit cannot silently increase what that saved operation spends.
- [ ] Commit the shared exit/return flow after legacy full-exit regressions pass.

## Task 8: Portfolio, backup and discovery across all six chains

**Files:** modify Android `EarnInvestmentPositions.kt`, `portfolio/OwnedPortfolio.kt`,
`WalletRecoveryEngine.kt`, `WalletRecoveredHistory.kt`, `WalletDiscoveryRegistry.kt`,
backup/storage; Swift `Portfolio/MainnetPortfolio.swift`, recovery/discovery,
`Access/WalletCeremony+Discovery.swift` and storage; mobile portfolio/coverage/
completed-exit adapters. Add synthetic shared fixtures under existing native test
fixture directories; extend corresponding Kotlin/Swift/TypeScript suites.

**Interfaces:** position identity is `(vaultId, walletGeneration, cycleIndex, slot)`;
`mergeEarnRecovery(local, imported)` preserves the higher allocation watermark and
the exact descriptor of any saved financial operation.

- [ ] Add failing cross-platform fixtures for two vaults on one chain, old backup
      plus later allocated slots, disabled vaults, unknown RPC coverage and descriptor
      tampering. Include old version 1–3 backup readers and new version 4 round trips.
- [ ] Run targeted native storage/portfolio tests and the mobile portfolio and
      exit-coverage suites; verify new identity and chain cases fail first.
- [ ] Extend existing observers/caches and recovery records in place. Resolve
      identity through saved authenticated descriptors, not mutable catalog names.
      Unknown coverage remains unknown; shared private USDC is never counted six times.
- [ ] Verify multi-vault aggregate values, actual units, remaining shares after
      partial exits and restore high-water marks on both hosts.
- [ ] Commit recovery/portfolio support without resetting a wallet or journal.

## Task 9: Complete iOS host support using the same contracts

**Files:** modify `ios/Earn/{EarnVaultEngine,EarnVaultRPC,EarnVaultJournal,EarnValues}.swift`,
`ios/Access/WalletCeremony+Earn.swift`, `WalletCeremony+EarnVault.swift`,
`GizuStoredSignerModule.swift`, existing Swift funding/portfolio wrappers;
create `ios/Earn/EarnFlowHost.swift` and thin missing provider-engine adapters.
Extend `ios/Tests/EarnVaultTests.swift`, `EarnVaultRPCTests.swift`,
`EarnIntentIdentityTests.swift`; create `EarnFlowHostTests.swift`.

**Interfaces:** expose the same v3 prepare/confirm/resume/cancel/read methods and
descriptor contracts as Android. Swift calls shared Rust policies/action selection
and owns only platform lifecycle, secure storage, UI authorization and transport.

- [ ] Add failing shared deposit/withdrawal/restart vectors on all six chains,
      missing-capability behavior, passkey rejection and background interruption.
- [ ] Rebuild Rust/bindings with `npm --prefix mobile run stored-signer:build:ios`;
      run `npm --prefix mobile run stored-signer:test:ios` on an available simulator.
- [ ] Generalize the existing Ethereum Swift engine; add missing guided host
      wiring around existing Rust operations and shared policy fixtures. Never turn a
      capability flag on merely because a bridge method exists.
- [ ] Run native app registration/build checks and physical-iPhone acceptance.
      Current host Swift/CocoaPods/simulator limitations are blockers to report, not
      evidence of passing full iOS integration.
- [ ] Commit iOS parity only after the actual paths and capabilities agree.

## Task 10: Compatibility rollout and release qualification

**Files:** update `backend/.env.example`, `docs/internal/BACKEND_RUNTIME.md`,
`CONFIDENTIAL_EARN.md`, `NATIVE_SIGNER_VERIFICATION.md`,
`docs/feature-plans/PARITY.md`, deployment guidance and the qualification artifact.
Extend backend route compatibility tests and functional/native upgrade fixtures.

**Interfaces:** legacy routes remain unchanged; v3 admission is the intersection
of signed registry, backend policies and actual native/platform capabilities.
Emergency disablement stops new starts while recovery readers and submit/receipt
handlers remain deployed. This differs from rolling back to an old binary.

- [ ] Add failing upgrade/rollback tests: old client with new backend, old pending
      work on new native builds, expired registry with sealed work, disablement after
      signing and re-enablement without duplicate debit.
- [ ] Run backend full tests/typechecks/gas checks; mobile `npm run check` and both
      exports; Rust tests/Clippy/format; Android Debug/Release signer suites and release
      app build; Swift suites, app build and device checks. Require zero unexplained failures.
- [ ] Compare new and legacy planners without submitting transactions. Upgrade
      recovery handlers before capability admission. Enable current vaults first,
      then qualified combinations across all six chains, preserving old handlers.
- [ ] Have the operator/user perform bounded funded acceptance: deposits and
      partial/Max exits, each supported underlying and gas family, process-death
      recovery, authenticated private credit and restore on Android/iOS. No live
      amount, recipient, signing action or deployment is pre-authorized by this plan.
- [ ] Record exact evidence and remaining blockers. Retire duplicated new-start
      presentation only after parity; retain old state readers. Completion is not an
      Android-only build or six enabled environment values.

## Acceptance criteria

- A second compatible vault on an already-qualified chain/family/token policy is
  added through a registry release alone. No vault-specific screen, native class
  or address constant is added to product code.
- Standard ERC-4626 and Morpho V1/V2 tests cover all six chains; real deployments
  are qualified where they exist and missing provider/contract support is explicit.
- Both existing vaults keep their working new-start experience until replacement
  parity is proven; every saved deposit/withdrawal keeps its exact recovery path.
- All new admitted vaults have the shared deposit, position, partial/Max exit and
  private-return flow, with no extra manual gas or adapter steps.
- The distribution outputs and historical addresses remain identical for the same
  budgets, randomness and saved metadata. Existing funding/Swap/cashout suites pass.
- Configuration removal cannot delete a position or stop reconciliation of signed
  work. It cannot change a saved operation's vault or actual private asset.
- New key/manifest, router provenance, six-chain fee support and native platform
  execution are validated before admission. Environment flags cannot bypass them.

## Review and implementation boundary

The design received a fresh read-only builder check; no important unanswered
design question was reported. This plan still requires normal implementation
review, route/provider qualification and release acceptance. No new dependency,
contract deployment or financial operation has been introduced during implementation.
