# Native signer verification

## Expo SDK 57 health follow-up (2026-11-30)

The previous Doctor exception was investigated and corrected. The same original
app configuration passed remote schema validation on a fresh run before package
changes, leaving one real dependency compatibility failure (20/21). The three
SDK-managed patch versions are now aligned:

| Package              | Previous | Updated |
| -------------------- | -------- | ------- |
| `expo`               | 57.0.33  | 57.0.34 |
| `expo-dev-client`    | 57.0.21  | 57.0.22 |
| `expo-splash-screen` | 57.0.11  | 57.0.12 |

Doctor now passes **21/21**, including the live schema, SDK-version, duplicate
module and React Native Directory checks. No Doctor ignore/exclude setting was
added. The lockfile includes the patches' Expo CLI/configuration, asset/constants,
launcher/menu and related transitive updates; React and React Native remain at
their existing versions. The published package archives were compared before
installation. The Expo patch includes an iOS fetch body/error completion fix;
this is not merely suppressing a version warning.

The latest remote `main` has the same pre-update SDK pins, app config and custom
plugins. Production prebuilds were generated in an isolated temporary project.
iOS 18 deployment target, bundle/team IDs, wallet-enabled flag and
`webcredentials:gizu.io` remain intact. Android retains `io.gizu.android` and the
external development-keystore path. Both platforms resolve exactly one active
`gizu-stored-signer`; the retired signer stays excluded.

Post-update verification:

- The complete network-enabled `npm --prefix mobile run check` passed: TypeScript,
  formatting, lint, Doctor **21/21** and **1,213 tests in 116 suites** with coverage.
  Statement/branch/function/line coverage remains
  **85.05% / 82.66% / 85.86% / 87.43%**.
- Android app Debug Kotlin compilation and **665 Debug plus 665 Release signer
  tests** passed, with zero failures, errors or skips across 97 suites per variant.
- Fresh Android and iOS Hermes exports passed. Full iOS app compilation remains
  unverified because of the existing Xcode/Swift and CocoaPods limitations recorded
  below; prebuild and bundle exports do not replace that qualification.
- An earlier coverage run during concurrent native compilation timed out in one
  existing wallet-transfer UI test. That test passed unchanged in isolation and
  in the complete serial rerun; no application code or test deadline was changed.
- A sandboxed full-check attempt could not resolve `exp.host` and failed remote
  metadata checks. The network-enabled full run passed those checks with the same
  configuration. This environment failure is separate from package compatibility.

### Separate local Android signing blocker

The certificate in the current local development keystore matches Expo's public
template keystore. This was confirmed for both the original checkout's existing
`.credentials/android-debug.keystore` and the earlier isolated build setup.
That certificate is absent from the repository's approved identity fingerprints
and the live `https://gizu.io/.well-known/assetlinks.json` fetched in this check.

The earlier debug APK signature/alignment checks establish compilation and APK
format only; they do not establish an authorized device/passkey pairing. The
current SDK qualification compiles the Android app and tests its signer variants
without creating a new signed APK with that key. The worktree credential link
now points outside the regenerated native tree to the original persistent file,
with identical certificate bytes. No certificate was added to an allowlist and
no signing identity or installed wallet was rotated.

Device passkey testing requires a deliberately selected private certificate
matching the intended installation and hosted association. Follow
[Android signing](../app-guide/ANDROID_SIGNING.md); never authorize the public
template certificate to make a local test pass. This is independent of Expo
Doctor and must remain a device-testing blocker until resolved.

## Base-private USDC and multichain cashout (2026-11-30)

Implemented on `feat/private-funding-base`, forked from `feat/funding-expansion`
at `2cc45b1`. The original checkout and branch remain unchanged. No push,
deployment, live financial signature or funded transfer occurred.

Canonical private collateral is Base-origin USDC. Public funding origins,
Account-1 policy on Base/Arbitrum/Avalanche, deposit defaults, trading targets,
vault profiles, account derivation and native approval counts are unchanged.
The existing withdrawal screen/picker, capability cache, grouped engines,
portfolio observers, journals and receipt verifiers are extended in place.
There are no new maintained production components or dependencies.

The proposal and group commitment are version 2 and bind the selected destination.
All four admitted funding networks use the same Aurora cashout path. Public
source transports are never invoked for outgoing cashout. The existing
`choose_buy_legs`, weighted rounding and recipient reservation implementations
are unchanged. Regression vectors cover each tier boundary ±1 atom and identical
allocation matrices for all four destination chains.

The independent review identified recovery/cutover issues. Regression tests
reproduced each before the fix:

- Previously sealed private source credit must name the canonical Base asset;
  old Monad credit cannot be relabeled during portable replay.
- Restoring an ordinary Earn payout reuses the existing private intent validator;
  an authentic old-asset spending payload is rejected before submission.
- Native legacy Earn source proof independently binds the original public Monad
  asset, chain and token while its private token binds Base collateral.
- Android route success is monotonic across later pending responses and history
  merge; awaiting finality cannot add approval or resend a successful child.
- Any exact saved group's sealed member proves prior admission. An untouched
  receiver still gets its own fresh zero/reference; a sibling's baseline is
  never copied. Both hosts can resume interrupted multireceiver preparation
  after new admission is disabled.
- Missing iOS restore RPC coverage stays unknown. The existing bounded range
  through index 50 is reserved, preserving backup high-water marks and avoiding
  receiver reuse. Later portfolio reads can rediscover the balances.
- Public Monad USDC's address on another chain does not gain dollar-parity
  fallback valuation. Private Base and public Base remain separate rows.

Verified local checks after the fixes:

- Mobile: **1,213 tests in 116 suites passed with coverage**. Statement/branch/
  function/line coverage: **85.05% / 82.66% / 85.86% / 87.43%**. TypeScript,
  Prettier and lint passed; Android and iOS Hermes exports completed.
- Backend: **581 passed, 13 optional skips, zero failures** (594 total), using
  `npm --prefix backend test -- --test-concurrency=1` with local loopback access.
  Typechecks, build and offline/native gas-policy checks passed. A preceding
  run during concurrent native/export work hit the unchanged two-second
  leftover-handle shutdown fixture deadline; no timeout or source was weakened.
- Rust 1.94.1: **309 passed**, with the explicit native-fixture exporter ignored
  during the ordinary suite. All-target Clippy with warnings denied passed;
  formatting passed. Fresh synthetic Base native recovery fixtures were produced
  through the real test signer/state transitions. Historical signed fixtures
  remain unchanged and provide old-private-state rejection controls.
- Android: **665 Debug and 665 Release tests passed** across 97 suites per
  variant, zero skips/errors/failures. The arm64 debug APK assembled; APK v2
  signature and 16 KiB ZIP alignment verified, with the active stored-signer
  library present. The initial isolated-worktree build lacked its standard debug
  keystore path; an ignored local link restored that build prerequisite.
- Swift: **144 portable XCTest cases passed** against the rebuilt Rust host
  library. The iPhoneOS 18.4 SDK maintained-host typecheck and Expo Swift frontend
  parse passed. Fresh device and simulator release cores were packaged into the
  local XCFramework; both archive digests match their Cargo outputs. Both SDKs
  typechecked against regenerated bindings. Full simulator/app qualification
  remains separate.

At initial feature verification, Expo Doctor was **19/21**. The remote Expo schema
request failed (`ECONNRESET`; the sandboxed attempt reported `ENOTFOUND exp.host`).
The package pins at that revision were below the SDK's recommended patch
versions: Expo 57.0.33 vs 57.0.34, dev-client 57.0.21 vs 57.0.22, splash-screen
57.0.11 vs 57.0.12. `npm run check` therefore stopped at Doctor; the full coverage
suite was executed separately. Dependencies were not upgraded in this scoped
feature change. The SDK health follow-up above supersedes this Doctor result.

The iOS simulator test script cannot enumerate an iPhone simulator because
CoreSimulatorService is unavailable. The repository's iOS registration check
also lacks generated app CocoaPods support files. Current Expo autolinking and
temporary provider generation select only `GizuStoredSigner`; the installed
CocoaPods graph remains unverified. Portable XCTest and SDK host checks do not
establish a full Expo app or device ceremony. Live provider quotes at exact
execution bounds, funded delivery, private-read/passkey behavior, killed-process
recovery on devices and deployed storage remain release qualification.

Do not deploy this cutover until old private balances/open operations are
resolved and matching backend/native builds are ready. Preserve the recovery
key and signed journals; no automatic data wipe or compatibility relabel exists.
The branch/worktree are retained for review; no integration or release is
implicit in these local checks.

## Avalanche funding verification (2026-11-30)

Implemented on `feat/funding-expansion` after pulling main `45461ee` and merging
it before feature edits. Account 1 native USDC on Avalanche joins the existing
private Account 2 balance; the entered amount remains the total budget including
fees. Earn, Swap, recipient distribution, private returns and public withdrawals
reuse their existing flows. iOS guided Earn availability is unchanged.

Recorded checks against the reviewed implementation:

- Rust 1.94.1: **305 tests passed**; all-target Clippy with warnings denied and
  formatting passed. Host, Android arm64 and iOS device/simulator libraries and
  UniFFI bindings were rebuilt from the final reviewed source.
- Backend: **573 passed, 13 skipped, zero failures** (586 tests); both TypeScript
  configurations and both offline gas-policy checks passed. Skipped existing
  provider/Postgres cases do not prove funded execution or database deployment.
- Mobile: **1,203 tests passed across 116 suites with coverage**; TypeScript,
  lint, Prettier and maintained Kotlin formatting passed. A catalog test's
  one-second wait raced two independent views under coverage; its bounded wait
  now allows five seconds, and the complete coverage run passes.
- Android: **654 Debug and 654 Release signer tests passed**, with zero failures,
  errors or skips. Both library variants and the arm64 Debug app built.
  APK inspection includes the active stored-signer core and
  excludes the retired signer. APK SHA-256:
  `75ebe7616619e10d2855dc3ed412a84b91d44b1a6e9f75e18fedb2f571b08855`.
- Swift: **128 portable XCTest cases passed against the reviewed Rust library**;
  iPhoneOS 18.4 SDK host typechecking passed. The existing EarnVault actor warning
  remains. The portable harness excludes Apple-service/Expo-dependent app code;
  this is not a complete iOS app or physical-device run. Installed Xcode supplies
  Swift 6.1; the existing Expo app dependency requires Swift tools 6.2.
- Expo Doctor remains **20/21**, reporting the same existing patch mismatches:
  Expo 57.0.33 versus 57.0.34, dev-client 57.0.21 versus 57.0.22, and splash-screen
  57.0.11 versus 57.0.12. These dependencies were not changed.

Independent review found three issues and verified their fixes: exact saved
permit redelivery after an uncertain first send, bounded native resubmission of
an unobserved permit, and final-recipient fee convergence within the original
budget and approval limits. No actionable findings remain in that fix review.
Synthetic fixtures cover retained signatures/baselines, no duplicate private
handoff, pending cleanup, proven final source failure, exact cache invalidation
and restart. They contain no live user signatures or funded transactions.

Six live runtime hashes are pinned. Nexus and EntryPoint runtime bytes match
independently verified compiler-output artifacts with constructor bindings; the
SDK archive integrity matches npm. Full approved audit-to-build provenance is
still open for the factory, bootstrap, validator and observed node paymaster,
and the linked Nexus audit/build manifest. See the exact public checks in the
[feasibility evidence](avalanche-funding-feasibility.json). Do not read runtime
pinning as complete audited-suite qualification.

Both hosts advertise contract 3 and its four installed source transports.
Backend admission still defaults to Monad. Feature testing can configure
`FUNDING_CHAIN_IDS=143,8453,42161,43114` with an explicit server-only
`BICONOMY_API_KEY`. Signed-work recovery remains available after disabling new
starts. No deployment, push, funded transfer or device acceptance is claimed.
Actual gas, settlement, refunds/cleanup, interrupted device recovery and the
remaining provenance checks precede general enablement. See
[configuration and rollback](BACKEND_RUNTIME.md#funding-network-enablement) and
[implementation plan](../feature-plans/AVALANCHE_FUNDING.md).

## Funding expansion verification (2026-11-26)

Implementation revision: `1bf739d` on `feat/funding-expansion`.

The `feat/funding-expansion` implementation extends Account 1 funding to Base
and Arbitrum and combines confirmed credits at Account 2 before using the existing
private-funded Earn or Swap action. The amount entered remains the gross budget,
including fees. iOS guided Earn availability is unchanged.

The [public provider evidence](funding-expansion-public-checks.json) records
unfunded quotes and read-only deployment/token checks from 2026-11-26. These
time-sensitive observations do not establish funded settlement, charged gas or
fixed operating minimums.

Recorded local checks for this implementation:

- Pinned Rust 1.94.1: 286 tests passed. Android arm64 and iOS device/simulator
  libraries, host library and UniFFI bindings regenerated with that toolchain.
- Backend: 551 passed, 13 skipped, zero failures; TypeScript and both gas-policy
  checks passed. Skipped provider/Postgres cases are not funded or database proof.
- Android signer: 637 Debug and 637 Release unit tests passed; both library
  variants built. Tests exercise maintained Kotlin and the actual Rust host
  library, including mixed-network recovery and bounded private handoff.
  The complete arm64 Debug app also built successfully. APK inspection includes
  `libgizu_stored_signer_core.so` and excludes the retired Gizu signer. APK SHA-256:
  `7bfb31ed15e5f717dfdf8a2675de469f8f7c606d931ffaa5d02657062f8ac56f`.
- Maintained Swift native sources: 111 portable tests passed against the Rust
  host library; iOS device-SDK typecheck passed for native and UI classes.
  The portable harness excludes Apple-service-dependent diagnostics tests.
- iOS prebuild, CocoaPods installation and stored-signer-only registration check
  passed. The complete unsigned app build could not select an eligible iOS
  destination. Building the signer Pod directly then stopped in the existing
  ExpoModulesJSI dependency: it requires Swift tools 6.2, while installed Xcode
  provides 6.1. Full Expo module/app compilation is therefore unverified.
- Mobile JavaScript: 1,191 tests passed across 116 suites with coverage enabled.
  TypeScript, formatting and lint passed. `npm run check` stops at Expo Doctor
  (20/21) because the existing installed Expo, dev-client and splash-screen
  versions are one patch behind its recommendations; coverage was run separately.
  This feature does not update those dependencies.

The independent final correctness review found no remaining actionable P1/P2
findings. This does not establish funded provider or physical-device acceptance.
No transaction, deployment, push or merge was performed. Default backend funding
admission remains Monad; development qualification explicitly enables
`FUNDING_CHAIN_IDS=143,8453,42161`. Ethereum private-funded Earn also requires its
explicit fee-policy qualification. See
[network enablement and rollback](BACKEND_RUNTIME.md#funding-network-enablement).

Before general enablement, run funded Base/Arbitrum single-source and mixed-source
journeys, real gas/fee and private settlement/refund checks, and device background,
process-death and Resume checks. This is qualification of the new networks; it
does not invalidate the existing Monad flow. Full simulator execution is unavailable
on this host because no iPhone simulator runtime is installed.

Historical evidence consolidated on 2026-10-08. Source references reviewed on
2026-11-14; no native builds, application suites or live/device checks were rerun
for this documentation review.
Counts describe the recorded revisions, not current suite totals. Replacement and
retired signer results are separated because they prove different boundaries.
Later dated Earn/withdrawal evidence is maintained in
[Confidential Earn](CONFIDENTIAL_EARN.md) and
[confidential withdrawals](CONFIDENTIAL_WITHDRAWALS.md#recorded-verification).
These records do not establish full iOS/Android parity or independent security
acceptance. Current architecture: [signer overview](NATIVE_SIGNER.md). Setup:
[local development](../app-guide/MOBILE_LOCAL_DEVELOPMENT.md).

## Current maintainer-confirmed status

On 15 November 2026, the maintainer confirmed that physical-iPhone testing is
complete and that AWS deployment and networking are configured. The API is
`https://api.gizu.io`. This supersedes the blanket iPhone acceptance and deployment
gaps in the older records. No new test runs are recorded here; historical records
retain their original dates and scope. Cross-platform backup interoperability and
independent security review remain separate requirements.

The subsequently integrated iOS public-cashout implementation has its own funded
physical-iPhone acceptance requirement. The earlier device confirmation does not
establish live settlement for that new feature; see
[cashout deployment and limits](CONFIDENTIAL_WITHDRAWALS.md#deployment-and-limits).

## Stored-wallet implementation evidence

| Date / slice                   | Recorded verification                                                                                                                        | Limitation                                                                                                                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-09-25 isolation           | 182 Jest tests/25 suites; Android arm64 build and binary inspection excluded the retired signer; autolinking excluded it on both platforms   | Replacement was contract-only then; no iOS rebuild/device test. Expo Doctor external metadata/DNS checks failed.                                                                                          |
| 2026-09-25 storage             | 11 Rust tests and Clippy; 12 JVM tests; 21 focused app tests; APK inspection confirmed replacement-only registration                         | User-reported create/open/cancel/restart; no Keystore instrumentation or backup/transaction acceptance at this stage.                                                                                     |
| 2026-09-25 backup              | 18 JVM tests, 193 Jest tests/28 suites and focused five-test onboarding suite; arm64 build                                                   | Tampering, wrong PRF, healthy-wallet overwrite and old storage compatibility covered. User reported backup/reconnect success; lock and second-device restore unverified.                                  |
| 2026-09-25 transfers           | 27 JVM, 206 Jest/30 suites, 11 Rust and 12 focused transfer tests; arm64 build                                                               | Covered lost responses, exact-byte retry, nonce conflicts and stale revisions. User reported cancellation/withdrawal/history/background checks; multi-step and uncertain-submission hardware checks open. |
| 2026-09-25 durable writes      | 32 JVM tests and arm64 build; sync/close/rename/directory-sync/read-back failure injection, archive failures and unresolved-record retention | Asserted no broadcast after commit failures. No device filesystem fault injection; JS/Rust unchanged and not rerun.                                                                                       |
| 2026-09-28 iOS                 | 10 native simulator, 33 Android JVM, 11 Rust and 237 JS tests; iOS device/simulator libraries and unsigned simulator app built               | Registration/Pods/symbol inspection included only stored signer. No physical iPhone, provider, Files or recovery acceptance; no transaction sent.                                                         |
| 2026-09-28 Release preparation | 249 app tests, 13 Release native tests, coverage/type/lint/format, Expo Doctor 21/21 and unsigned iPhone Release archive                     | Test-only visibility used for tests, not app archive. No distribution or signed-device/provider proof.                                                                                                    |

The iOS tests covered assertion rejection, corrupt storage/missing key, shared
backup/derivation fixtures, expiry/cancellation, restart, stale revision and
identical-byte recovery. Android and iOS shared backup fixtures, but this did not
establish cross-platform provider recovery compatibility.

Historical tool failures included Expo 57.0.24 versus expected 57.0.25 and an unused
`colors` import in `WaveBackdrop.tsx`; these are dated observations, not current
bugs. Local CI configuration/builds did not establish a remote CI run.

## Superseded release configuration

September 28 used a testnet-only Release flag and recorded pending signing,
association and distribution setup. September 30 replaced that flag with
`GizuWalletEnabled`, shared production/TestFlight identity and `gizu.io`.
Do not apply the older release instructions or treat their pending deployment
statements as current. Current identities and signing procedure live in
[passkey configuration](../app-guide/PASSKEY_CONFIGURATION.md).

## Retired signer automated evidence

| Slice, 2026-09-24    | Recorded checks                                                                                                                                                                     | Scope limitation                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| N1                   | 4 Rust tests, formatting/Clippy, independent viem recovery of 16 synthetic signatures, 123 Jest tests/15 suites, coverage, TS/lint, Android arm64 and unsigned iOS simulator builds | No physical iOS, secret-boundary instrumentation or audit                         |
| N2                   | 10 Rust tests, synthetic EIP-1559 decoding/hash/signer checks, 138 Jest tests/17 suites, coverage and both builds                                                                   | Native review implemented; hostile-bridge acceptance incomplete                   |
| N2 follow-up         | 12 Rust tests, 8 Android JVM tests, 25 focused Jest tests, TS/scoped lint, arm64 APK                                                                                                | Transport/funding/cancellation checks; no new iOS or 13-transfer acceptance       |
| N3 access            | 13 Rust tests, 157 Jest tests/19 suites, coverage, native bindings, Android JVM/build and unsigned iOS simulator                                                                    | Mocked access tests do not establish provider behavior                            |
| N3 transfers/history | 14 Rust tests, 170 Jest tests/21 suites, coverage, TS/lint/format, Android JVM/build and unsigned iOS simulator                                                                     | Live approval through the newly integrated screen not established by installation |

Synthetic checks use reference inputs only, never real passkey secrets in JS.
The transfer vector example and `scripts/verify-transfer.mjs` independently decode
and recover native outputs. CI native generation/build configuration exists;
local results do not establish hosted CI/Linux success. CI's ephemeral Android
signing key must not be published in domain associations.

Previously recorded failure: Expo Doctor 20/21, installed Expo 57.0.24 versus
expected 57.0.25. This is historical until rerun, not a newly observed result.

## Retired signer physical Android evidence

N1 user reported success on A142 / Android 16. Provider identity, exact revision,
prompt count and boundary instrumentation were not fully recorded.

N2 user completed a 0.001 MON transfer after funding Account 0. Historical read-only
RPC checks confirmed successful receipt, chain 10143, 21,000 gas and a block below
the finalized head:

- Sender: `0x90ad2f19302ED5439B69659Bbc5D6d8c5b7dDf95`
- Recipient: `0x0e4e77B43a94A704E2a7a005238038F3EF00f407`
- Hash: `0xb3b9b115ec88086227c30cb712ba832b3604b2baaae771d9b70bf1b4ddbe9cb6`

User reported one unlock and one native approval for two further 0.001 MON transfers.
Historical RPC checks confirmed the same sender/recipient and consecutive nonces 1, 2:

- `0x6f67dafae7bb847dae6e6a1c6ebda51947fc98eccfc46e0c83028962252eee97`
- `0x1bd53bddc7b452dac29f69ce1de2ab5e9ad357275d11dd84bf942ed090602bdb`

User reported three finalized records after reopening and still three after
cancelling before approval. This supports completed-record persistence and one
cancellation case, not process-death safety during uncertain submission.
N3 screenshots showed a different zero-balance account and recovery of the funded
Account 0 with 19.990574 testnet MON: Android access/balance evidence only.

Earlier 2026-09-23 JavaScript-probe success proved derivation/recovery/test signing
on one provider; it does not prove the replacement native secret boundary.

## Retired signer main-app evidence

At that revision, Home, Account, Deposit/Withdraw and Activity used native adapters. Functional
coverage mocks those boundaries and exercises validation, duplicate prevention,
status display, missing legacy details, refresh failure, leaving a page during an
operation, disconnect and stale results. Native-only signing policy is unchanged.
Main-app physical acceptance was outstanding in that record; debug-harness
evidence did not complete it. The later maintainer-confirmed status is recorded above. Installation/build success is not an accepted live journey.

## Historical acceptance gaps

These were open in the original records. They are not a current release-blocker
list. The 15 November 2026 maintainer confirmation above supersedes the blanket iPhone
gap; the original records below retain their scenario-specific evidence limits.

- Physical iOS PRF create/open/recovery, review, cancellation and provider behavior.
- Android provider/device/revision/prompt record and native synthetic-secret
  instrumentation across returns, events, errors, logs and generated bindings.
- Hostile JS: removed bridge/secret exports inaccessible; no approve bypass, altered
  chain/recipient/value/fees/index, extra steps, replay, expiry or concurrent escalation.
- Review accessibility, overlay/touch protections, provider pauses versus background,
  teardown and late callbacks on both platforms.
- 13-transfer one-unlock batch: not run. Synthetic 16-signature proof is different.
- Partial-batch cancellation and uncertain-submission restart: not run. Preserve
  already-broadcast hashes, stop remaining authority, reconcile without resending.
- Insufficient funds on an unfunded account: explicit device acceptance still open.
- Independent FFI/memory/dependency/license/update-trust review and security audit.
- Signed production builds, recovery/domain loss/account discovery, web isolation
  and privacy decisions before real-funds release.

Record future results with revision, device/OS/provider, build type, prompts and
public hashes/statuses. Never capture real credential secrets or heap dumps.
