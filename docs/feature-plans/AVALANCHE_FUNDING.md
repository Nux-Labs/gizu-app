# Avalanche funding: feasibility and implementation plan

Status: **implementation complete; rollout qualification pending**. Reviewed 2026-11-30.
Baseline: latest main `45461ee` pulled locally and merged into
`feat/funding-expansion` (`33dffa5`) before implementation.

## Goal and product contract

Spend Circle-native Avalanche C-Chain USDC from the existing Account 1
(`m/44'/60'/0'/0/1`). Combine its confirmed Aurora credit with the same Account 2
private USDC used by Monad, Base and Arbitrum, then continue through the existing
Earn or Swap action. A 15-USDC input remains the entire budget, including fees.
Network selection stays in funding. Preserve recipient distribution, private
returns, public withdrawal, existing signatures/recovery and current iOS Earn
availability. No AVAX top-up, replacement funding address, new wallet provider,
server-side user signer, separate pool service or funding-credit database.

## Feasibility result

The pinned Biconomy permit path **passed unsigned Avalanche preparation** for a
public funded EOA, including a matching Aurora deposit/refund, native-USDC fee
payment, bounded execution operations and return cleanup. The permit digest was
constructed and checked without signing. This supports planning the source
adapter; actual execution, charged gas, settlement and interrupted recovery still
need funded qualification before general enablement.

[Sanitized observed evidence](../internal/avalanche-funding-feasibility.json)
records requests/results. Nothing was signed, submitted or funded by this
investigation; no private balance was read. Early probes used synthetic addresses
and fake token balances. The final control read a public funded EOA without
claiming ownership or accessing keys; its private recipient remained synthetic.
That control requested a quote only. It did not exercise or accept a transaction.

| Check                                                | Result                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| C-Chain RPC                                          | Chain ID 43114; native USDC code present; six decimals                                                                                           |
| Native USDC permit                                   | `nonces`, version `2` and domain separator available; independently recomputed domain matches                                                    |
| Biconomy public token configuration                  | Native USDC `permitEnabled: true`; bridged USDC `permitEnabled: false`                                                                           |
| Aurora active Avalanche USDC → existing private USDC | Unfunded 5 and 10 USDC requests succeeded with all submitted fields echoed correctly                                                             |
| Observed Aurora outputs                              | 5 → 4.986987; 10 → 9.973975 USDC; excludes source gas/relay cost                                                                                 |
| Recommended Nexus suite                              | MEE 2.2.3 / Nexus 1.3.3 implementation, factory and validator code exist on Avalanche; audited-artifact equivalence still requires qualification |
| Public REST Avalanche EOA quotes                     | HTTP 500, `Insufficient funding amount for funding transaction`; also failed with larger nominal headroom and simulated token balances           |
| Pinned SDK Avalanche, zero-balance owner             | HTTP 400 despite fake balance overrides and extra nominal headroom                                                                               |
| Pinned SDK Avalanche, public funded EOA              | HTTP 200 permit quote using MEE 2.2.3, matching Aurora deposit/refund and return cleanup                                                         |
| Final Avalanche quoted amounts                       | 9-USDC principal + 0.196626-USDC source fee = 9.196626-USDC maximum debit, inside the probe's 10-USDC cap                                        |
| Matching private quote                               | 9 USDC → minimum 8.976577 private USDC; deposit never funded                                                                                     |
| Unsigned permit payload                              | Domain, fresh nonce, derived spender, amount, quote-hash deadline and matching refund/principal checked; no signature created                    |
| Equivalent pinned Base control                       | HTTP 200 permit quote, same SDK, suite, synthetic owner and simulation setup; 9-USDC principal plus 0.011838 USDC quoted fee                     |
| Own production Biconomy credentials                  | Not supplied. SDK public demo access was used for the pinned controls; omitting authentication returned HTTP 401                                 |

The original synthetic address held zero Avalanche USDC but real Base USDC.
Fake-balance overrides did not clear the Avalanche funding-stage check. The final
funded-address control succeeded, so the early errors do not establish an
unsupported Avalanche route. Their exact internal cause remains unqualified;
production planning uses fresh real source balances. The quoted 9-USDC principal
was chosen for feasibility, not as the app's full-budget allocation algorithm.
All observed fees are time-sensitive estimates, not fixed prices.

### Important findings

- Avalanche C-Chain currently rejects EIP-7702 transactions. Adding 43114 to the
  existing Pimlico source list would not make Account 1 funding work. Its account
  abstraction proposal remains proposed. [Avalanche transaction rules](https://docs.avax.network/docs/primary-network/exchange-integration),
  [ACP-209](https://build.avax.network/docs/acps/209-eip7702-style-account-abstraction).
- Use Circle-native USDC `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E`, not bridged
  USDC.e `0xA7D7079b0FEaD91F3e65f86E8915Cb59c1a4C664`.
  [Circle contract list](https://developers.circle.com/stablecoins/usdc-contract-addresses).
- Aurora currently lists two assets for the native token address. Pin the active
  `nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near`.
  Reject the `USDC(DEPRECATED)` alias
  `nep245:v2_1.omni.hot.tg:43114_3atVJH3r5c4GqiSYmg9fECvjc47o`.
  Contract-address-only lookup is insufficient.
- Biconomy EOA/Fusion mode can pull permit-enabled tokens from the EOA through a
  companion Nexus account. Keep that account internal; users fund Account 1.
  No on-chain approval fallback is acceptable for this flow.
  [EOA mode](https://docs.biconomy.io/overview/supertransaction-api/quote-eoa).
- Select MEE **exactly 2.2.3**, not a numeric minimum version. Current provider
  guidance excludes earlier Nexus implementations and the 2.3.0 release candidate
  for new accounts. The observed public REST Base control used the older 2.2.1
  factory; the pinned SDK control used the intended 2.2.3 factory. Recheck this
  guidance at implementation time.
  [Contract versions](https://docs.biconomy.io/contracts-and-audits).
- Published SDK 2.0.3 sets the token permit's `deadline` to the quote hash. It is
  **not an ordinary permit expiry**. Native policy must reconstruct the bound MEE
  operations/root and validate their execution windows, recipients, contracts,
  nonce and fees. A generic typed-data signing bridge is insufficient.
  [Published SDK](https://registry.npmjs.org/@biconomy/abstractjs/2.0.3).
- The SDK adds its fee to the trigger principal. The REST Base control also
  returned a larger permit value than the requested funding amount. Treat the
  actual signed debit as authoritative and solve principal plus capped fees
  inside Gizu's existing gross budget.
- Biconomy's execution acceptance is not an Aurora credit. Preserve the existing
  receipt/route/bounded-authenticated-delta barrier without `/history`.
  Companion-account leftovers need a bound return-to-Account-1 instruction and
  recoverable status. [Provider cleanup](https://docs.biconomy.io/overview/abstractjs/cleanup).
- The generic deployed Gizu quote proxy rejected `depositMode` and `deadline`
  request fields. Successful public probes omitted them. They establish route
  availability, not the native protected preview, bound signing deadline or
  settlement. Qualify those through the existing native gateway in Task 0/2.

## Approach and reuse

Recommended candidate: **one watch-only Biconomy permit adapter for Avalanche**,
using explicit suite selection, integrated at the existing source-funding
boundary. Prefer the low-level SDK/API path whose full operations can be inspected
and independently validated; avoid the observed REST account defaults.

The existing source sequence remains:

```text
Account 1 USDC → permit-funded companion → exact Aurora deposit
             → verified Account 2 private credit
             → existing combined-private Earn / Swap execution
```

The companion is a provider execution detail, never another funding choice or a
second wallet balance counted as available cash. Failed execution/leftovers return
to Account 1 through the same funding child's recovery path.

Alternatives considered:

- Existing Pimlico/7702 path: incompatible with current C-Chain transaction rules.
- Fund a new ERC-4337 account: changes the required funding address.
- Native AVAX transfer or app-operated relay: changes gas UX or introduces gas
  custody, pricing and signer operations outside the agreed architecture.
- Third-party ERC-3009/x402 facilitators: possible separate investigation, but
  same-address transfers alone do not qualify source-USDC fee recovery and refund
  handling. Not selected as an unverified fallback if Biconomy preparation fails.

Existing ownership remains authoritative: source planner, chain/token/owner
identity, reservations, native passkey approvals, encrypted parent/child journals,
sequential credit barrier, `funded_private_amount`, private handoff and downstream
engines. New runtime code is limited to one provider adapter and a shared native
permit policy used by Earn and Swap. Extend existing UI and caches.

## Review focus

- Old installed clients still receive contract 2 and usable existing networks;
  new JS/native headers and old-backend fallback are tested in Task 1.
- Duplicate/deprecated registry rows cannot change the selected Avalanche asset;
  exact origin, token and decimals are tested in Tasks 1–2.
- Fee addition, changed calls/cleanup or provider-version defaults cannot expand
  the approved budget or recipients; negative vectors are in Tasks 2–3.
- Consumed permits, unknown submission or an accepted-but-not-executed block
  cannot create a fresh spend or release sticky ownership; Task 3 recovery tests.
- Partial private credit and source-cache refresh cannot double-count cash or
  multiply downstream actions; mixed-source/failed-cleanup tests in Tasks 3–4.

## Task 0 — Freeze the measured source protocol and fixtures

Deliverable: reproducible fixtures and a precise source contract based on the
successful unsigned Avalanche quote, before wiring it into application flows.

- [x] Preserve a sanitized fixture of pinned preparation, including operations,
      quote/root fields, permit payload and cleanup. Reproduce the provider's hash
      and encoding from the exact SDK artifact and record its integrity digest.
      SDK 2.0.3 / MEE 2.2.3 is the measured baseline; recheck current guidance.
- [ ] Qualify all factory/bootstrap/validator/composability/EntryPoint bytecode
      against approved artifacts and confirm deterministic companion derivation.
      Reject older defaults and silent on-chain approval fallback.
      **Partial qualification:** six live runtime hashes are enforced; Nexus and
      EntryPoint match independently verified compiler-output artifacts with
      their constructor bindings. Exact approved build/audit provenance for the
      factory, bootstrap, validator and observed node paymaster remains unavailable
      from the queried public releases/indexes. Nexus also lacks the linked audit
      commit/build manifest. See the recorded implementation qualification in the
      [evidence](../internal/avalanche-funding-feasibility.json). This item remains
      open for general rollout; no complete audited-suite claim is made.
- [x] Freeze principal/fee calculation and fixtures inside 5/10/15-USDC budgets.
      The signed permit debit, not a provider's input amount, must fit the gross cap.
      Final exact-recipient preparation is required before signing, even if a cheaper
      probe was used for initial fee planning. Define the budget's unused-reserve
      handling consistently with the current flow.
- [x] Define success, pending, failed, refunded and uncertain status mappings.
      Bind individual receipts, all source debits and returns, permit nonce/allowance,
      quote root and operation windows. Quote/session expiry alone must not release
      signed ownership. Unknown cleanup remains recoverable in the same child.
- [x] Define the strict version-3 source envelope from the captured operations.
      Gizu's own server-side `BICONOMY_API_KEY` is required for feature-funded testing
      and production. Application runtime must never fall through to the SDK demo
      key. Its absence does not block isolated implementation against fixtures.

This protocol work needs no transfer. Actual charged gas, private settlement and
refund/interruption acceptance are Task 5, after the feature build enables testing.
No new product question changes the agreed account, budget or return policy.

## Task 1 — Add identity and compatible capability negotiation

Modify the existing registries/types: backend `adapters/pimlico/funding-chains.ts`,
`adapters/aurora/assets.ts`, `env.schema.ts`; Rust `swap/pins.rs`,
`source_planner.rs`; Android `FundingReservations.kt`, `FundingChainCapabilities.kt`,
`FundingCapabilitiesReader.kt`, `rpc/NativeRpcTransport.kt`;
Swift `Swap/FundingReservations.swift`, `Swap/SwapFundingBatch.swift`;
JS `domain/wallet/{storedSigner,fundingNetworks,depositNetworks}.ts` and
`services/wallet/fundingCapabilities.ts`.

- [x] Add source 43114, exact native token/active origin and transport
      `biconomy-permit`. Existing sources retain `pimlico-7702`; all legacy journals
      default to their original transport. Keep destination chain independent.
      Add the optional backend `AVALANCHE_RPC_URL` with the canonical C-Chain RPC
      fallback and server-only `BICONOMY_API_KEY`; retain the existing default
      enabled-chain set. Do not add user-supplied provider URLs or contract pins.
- [x] Add a negotiated funding contract 3, requested with
      `x-gizu-funding-contract: 3`. Legacy/unversioned capability responses remain
      contract 2 with only existing supported source IDs. New clients intersect
      negotiated transports with native support; an old backend stays three-chain.
      Make JS and both native capability HTTP callers send the version-3 header;
      extend Swift `StoredSwapHTTP`/`SwapFundingServices.native` and Android
      `NativeRpcTransport.execute` only as needed for that header. Preserve the
      independent Ethereum private-funding qualification fields and checks.
      Include appropriate cache variation. Existing validators reject unknown IDs
      and contract versions, so adding 43114 to every version-2 response would break
      already released clients.
- [x] Preserve existing v1/v2 payloads/bytes. New permit children use a strict
      version-3 transport envelope; do not reinterpret a permit as a UserOperation.
      Extend existing parent metadata only where needed to bind that child.
- [x] Tests: `same_owner_four_sources_distinct`, wrong/native-vs-bridged token,
      deprecated-origin rejection, legacy capability response unchanged, new-native
      versus old-backend intersection, old-native versus enabled-43114 compatibility,
      native request-header and old-backend/404 fallback tests, unchanged Ethereum
      private-funding qualification, and source 43114 with unchanged action target.
- [x] Run focused source/config/capability tests and both TypeScript checks;
      commit the additive identities and negotiation separately.

## Task 2 — Reuse funding routes with one provider adapter

Create `backend/src/adapters/biconomy/source-funding.ts` and a small
`backend/src/ports/source-funding.port.ts` transport union. Modify existing
`http/routes/funding.routes.ts`, `adapters/pimlico/{source-funding,monad-funding}.ts`
only at their shared types, `app.ts`, `adapters/earn/native-gateway.ts`,
`adapters/aurora/settlement.ts` and `http/routes/earn-native.routes.ts`.

- [x] Keep `/v1/funding/:chainId/{plan,prepare,submit,receipt}` and existing native
      source preview/binding routes. Dispatch 43114 to the permit adapter; do not
      instantiate a Pimlico adapter for it or weaken existing UserOperation schemas.
- [x] Port results distinguish legacy prepared UserOperation from prepared permit
      quote, and pending/confirmed/failed/refunded source receipt. The strict permit
      result binds owner, companion, source/token, active origin, Aurora deposit,
      principal, maximum source debit, fee cap, quote root, nonce, execution windows,
      cleanup and the pinned contract suite. Final field definitions come from the
      qualified Task-0 fixture, not a guessed provider response.
- [x] Adapter remains watch-only. SDK signer methods throw; provider credentials
      remain backend-only. Accept only exact native-approved signed bytes on submit.
      Prepare inside the existing total budget with bounded quote attempts; no fees
      on top and no `onchain`/7702 or sponsored-fee fallback.
- [x] Extend existing receipt evidence to prove the original Account-1 debit,
      companion-to-Aurora transfer, fee ceiling and Account-1 refund. Preserve shared
      settlement envelope signing, replay and bounded private credit logic.
- [x] Tests: altered recipient/root/fee/chain/suite rejected, actual debit cannot
      exceed budget, provider acceptance not completion, duplicate submit exact
      replay, multi-hop receipt binding, genuine refund, and all three old providers'
      request/response fixtures unchanged. Run full backend suite/typecheck and gas
      checks; commit the provider boundary.

## Task 3 — Extend native signing and existing funding children

Create `core/src/source_permit.rs`, registered from existing `core/src/lib.rs`.
Modify `core/src/earn_sponsored.rs`, `swap/{engine,funding}.rs`; Android
`earn/{EarnSponsoredEngine,EarnSponsoredRpc,EarnSourceReplanner}.kt` and existing
native bridge; Swift `Swap/{SwapEngine,SwapFundingBatch}.swift`.

- [x] Shared native policy reconstructs the qualified MEE operation/root and
      USDC permit digest. Bind Account 1, native token/domain/chain, fresh nonce,
      deterministic companion/init code, exact allowed transfers/cleanup, fees and
      operation windows. Derive signatures natively after existing approval.
- [x] Reuse the current funding child's prepare/review, fresh private baseline,
      save-before-sign/submit, receipt, credit and reconciliation transitions. Persist
      transport, immutable root, permit bytes, nonce, debit and execution/cleanup
      evidence before release to the network. No standalone funding engine or
      generic JS typed-data signer.
- [x] Quote-hash permit deadlines are not local expiry timestamps. Do not refresh
      a baseline, create a replacement permit or free a signed reservation merely
      because an approval session/quote timed out. Reauthentication preserves the
      saved evidence. Reconcile permit use, accepted/executed receipts and cleanup
      through the same Resume action before a new conflicting spend.
- [x] Tests: independently generated EIP-712/hash vectors; changed fees,
      recipient, calldata, expiry, init code and cleanup fail; nonce consumed
      elsewhere; crash before/after signature persistence; ambiguous submit;
      completion/refund after restart; no double credit or repeated payout.
- [x] Run full pinned Rust suite/Clippy, regenerate bindings/artifacts, run Android
      Debug/Release tests and iOS native tests. Existing v1/v2 signed fixture replay
      must remain unchanged; commit the native transport integration.

## Task 4 — Extend planning, balances and existing funding UI

Modify Android `NativeFundingPlanner.kt`, `SavedSourceReservations.kt`,
`portfolio/FundingPortfolio.kt`, `swap/MainnetPortfolio.kt` and the existing Earn
funding approval/coordinator; Swift `Portfolio/{FundingPortfolio,MainnetPortfolio,
MainnetPortfolioRPC}.swift`; JS funding types/services, portfolio rules,
`AddFunds.tsx`, `NetworkPicker.tsx`, and current Earn/Swap controllers as required
by the additive transport response. Update both hosts' existing
`GizuStoredSignerModule` capability maps and `services/wallet/nativeBridge.ts`
when the tested native transport is available.

- [x] Extend existing per-chain reads/cache/reservations to 43114, using Account 1
      only. USDC-only token admission; no companion balance counted as user cash.
      Keep public/private observations counted once and invalidate the original
      source observation before releasing a completed reservation.
- [x] Reuse private-first allocation, economical source selection and parallel
      reads/preparation. Credit source children sequentially without `/history`.
      Existing canonical-private handoff remains the approved private amount plus
      unique confirmed credits, with the same recipients and downstream action.
- [x] Advertise native contract-3/43114 support only after the native permit
      implementation and persistence/recovery checks pass on that platform.
      Defining pins alone must not expose an unimplemented signing path.
- [x] Display Avalanche only in existing funding selection/review/recovery.
      Preserve gross-budget/net-minimum copy, haptics, signing authority and current
      iOS Earn availability. Unknown/unqualified Avalanche does not block qualified
      existing sources or already-private spending.
- [x] Tests: 10 Monad + 10 Avalanche can budget 15 including fees; private-only
      makes no Biconomy preparation request; mixed return/restart/cancel; a sufficient
      existing source avoids the new provider; disabled/unavailable Avalanche leaves
      old networks usable; private credit/source observation never double-counted.
- [x] Run full mobile tests/typecheck/lint/format, both native hosts' relevant
      suites and Android app assembly. Report full iOS app/toolchain qualification
      separately. Commit the existing-flow integration.

## Task 5 — Feature testing, rollback and general enablement

- [x] Default to the current enabled networks. A compatible feature environment
      can explicitly enable 43114 after Task 0 and implementation checks; this is how
      funded tests are performed before general rollout.
- [ ] Test actual first-use/deployed companion cost, native-USDC-paid gas,
      single-source Avalanche and mixed-source Earn/Swap, bounded private settlement,
      source refunds/cleanup, backgrounding, process death and uncertain Resume.
      Inspect real on-chain debit/logs and private credit; simulations do not prove
      charged fees or execution. Use the actual C-Chain executed receipt/state,
      distinguishing accepted-but-not-executed blocks from completed transfers.
- [ ] Preserve the existing legacy-source regression journeys. Measure source
      preparation and time-to-private-credit separately; bounded preparatory work
      does not turn pending settlement into failure.
- [x] Disabling new Avalanche starts retains submit/status/receipt/cleanup,
      native journal decoding and recovery. Do not roll back to a client/backend
      unable to decode a signed permit child.
- [x] Update the existing runtime, gas, signer, portfolio and verification docs
      with qualified version, fee/refund limits and measured results. General
      enablement follows funded/device acceptance; no transaction/deployment is
      authorized by this plan.

## Verification entry points

Use the current package scripts, pinned Rust 1.94.1, lockfiles and native release
workflow. Backend: `npm run typecheck`, `npm test`, `npm run gas:check`,
`npm run gas:check:native`. Mobile: `npm run typecheck`, `npm run lint`,
`npm run format:check`, `npm test`, `npm run stored-signer:test`, native artifact
build, Kotlin formatting and Debug/Release tests, Android app assembly, and iOS
native/app checks on a supported Xcode host. Existing environment failures are
reported explicitly rather than bypassed. No new test harness is a runtime app
component.

## Readiness decision

The Avalanche source transport and Tasks 1–4 are implemented on the requested
feature branch. Existing approval, encrypted journals, caches, reservations,
private credit and downstream execution are reused. The independent final review
verified fixes for uncertain first delivery, bounded exact resubmission and final
recipient fee convergence. See the [dated verification record](../internal/NATIVE_SIGNER_VERIFICATION.md#avalanche-funding-verification-2026-11-30)
for passing suites, artifacts and existing toolchain limitations.

Backend admission still defaults to Monad. An explicit feature environment and
own Biconomy key provide the testing path. Actual charged gas, full private
settlement, cleanup/refunds and interrupted device acceptance remain Task 5.
Task 0 also retains the exact approved build/audit provenance gap documented
above; complete audited-suite qualification is not claimed. General enablement
follows those checks. No transaction, deployment or push was performed.
