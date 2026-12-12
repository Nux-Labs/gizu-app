# Strategy Demo Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add publishing and copying journeys to demo-work with existing native UI.

**Architecture:** Typed account-bound local strategy service, existing demo Swap/Earn
adapters extended for Publisher scope, and adapted Sealed Strategies screens. All
entry points use the existing demo flag; live wallet services remain unchanged.

**Tech Stack:** Expo, React Native, TypeScript, React Navigation, NativeWind, Jest/RNTL.

**Spec:** `docs/superpowers/specs/2026-12-12-strategy-demo-design.md`

## Global Constraints

- No demo labels in product UI; document simulations in engineering material.
- P&L-only public profiles. No public holdings, weights, addresses or trade details.
- Free following, 10% eligible realized-profit fee, 0.05% successful trade fee.
- Explicit scope/consent/funding; Base-only copying; stop retains holdings.
- Reuse existing visual vocabulary and investment screens. No dependencies added.

## Review Focus

- Wallet/scope changes cannot expose or spend another account's state.
- Repeated confirm/retry cannot spend twice; failed trades have no application fee.
- Fresh publishers cannot inherit fixture history or verified performance claims.
- Unsupported assets block whole-strategy copying rather than partial execution.
- Timers after stop cannot change positions or revive permission.

### Task 1: Account scopes and strategy simulator

**Files:** `mobile/src/domain/strategyDemo.ts`,
`mobile/src/services/demo/strategies.ts`, existing `swapDemo.ts`, `vaults.ts`,
`MainnetWalletProvider.tsx`, `useDemoVaultAction.ts`.

- [x] Write and run failing service tests for privacy, account scope, explicit
      funding, consent, Base eligibility, allocation, loss protection and safe retry.
- [x] Implement a pure public projection and money/fee rules, then the local store.
- [x] Extend existing Swap/Earn state with Personal/Publisher selection and bind
      it to wallet identity; preserve current default fixtures and timer completion.
- [x] Run service tests and existing Swap/Earn regression tests.

### Task 2: Adapt strategy UI and navigation

**Files:** `mobile/src/features/strategies/`, shared `UnderlineTabs.tsx`,
navigation types/root/tabs/linking, wallet scope selector.

- [x] Write and run failing functional journeys for following/public privacy,
      publisher consent/funding, copy review/approval/retry/stop/manual sale.
- [x] Adapt source avatar, compact row, discovery sheets, profile, feed and owner
      views to new service contracts; reuse charts, statistics, sheets and buttons.
- [x] Add copy review, own positions, fee breakdown, permission and stop screens.
- [x] Mount gated routes/tab and expose account scope on existing investment screens.
- [x] Run functional journeys and typecheck.

### Task 3: Verification and documentation

- [x] Update README and parity guidance with journeys and simulation boundaries.
- [x] Run mobile tests, typecheck, lint, formatting and Expo platform exports.
- [x] Review changes against public privacy and the handoff's agreed product rules.
- [x] Inspect native screens if available and report verification limits accurately.

## Execution record

- Implemented directly on requested `demo-work`; source feature checkout remains untouched.
- Ruling: user explicitly requests omitted demo labels; product UI follows this while
  engineering documentation identifies simulations and proof status stays pending.
- Adapted source mobile UI components, since no separate web strategy frontend exists.
- New service/functional tests observed RED before implementation and GREEN afterward.
- Review fixes: reserve open-swap cash from Earn deposits, bind holding references and
  remount investment state by account scope, guard wallet-switch modals, route Publisher
  receive into internal funding, version private allocations, refresh reports from mock
  scope observations, explicit manual slippage acceptance, and weekly fee accounting.
- Reviewer production-worker gap: intentional local simulation per user's scope. Added
  recurring mock report/fee state but no chain/signing/proving or payout integration.
- Baseline verification: pristine origin/demo-work reproduces nativeApp functional
  failure expecting the old signing copy (1 failed / 8 passed). Three existing lint
  warnings concern unused eslint-disable directives in retired signer scripts.
- Affected service/functional review-fix run: 5 suites, 40 tests passed.
- Full mobile suite: 105 suites passed; 829 tests passed; the sole failure is the
  baseline nativeApp signing-copy expectation (also reproduced on pristine branch).
- TypeScript and source/changed-test lint passed. Full lint reports only the three
  preexisting retired-signer-script warnings. Changed-file formatting and diff checks pass.
- Both iOS/Android Hermes exports passed; final artifacts are in
  `/private/tmp/gizu-strategy-export-accepted` (bundles, not installed native binaries).
- No iOS simulator devices or connected Android device are available; physical/native
  visual acceptance is not claimed. Existing native design components were reused.
- Weekly settlement cannot hide a failed adjustment; pending recovery state has a
  dedicated regression that failed before the fix and passed afterward.
- Changes remain local and uncommitted on `demo-work`; no push, deploy or merge performed.

Final focused verification after nullable recovery-panel cleanup: 22/22 strategy service and functional tests passed; TypeScript, source lint, formatting and both platform exports passed.
