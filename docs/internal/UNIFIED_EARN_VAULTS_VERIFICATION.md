# Unified Earn vaults: integration verification

Date: 2026-12-02. Branch: `feat/vault-standardization`.

This records the automated implementation checks for the shared ERC-4626 and
Morpho V1/V2 paths. It does not qualify a production six-chain release. New v3
admission remains disabled: the native release configuration has zero policies,
and all 18 chain/family tuples in `earn-execution-qualification.json` remain
unqualified.

## Review fixes

| Finding                                                     | Result                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Achievable tighter deposit/withdraw/redeem limits rejected  | The backend uses the tighter reviewed bound when the canonical preview satisfies it, and rejects a breached bound.                                                                                                                                                          |
| iOS Base private return exceeded the individual gas cap     | Review and authorization clamp the return to the remaining combined budget, the compiled individual cap and the reviewed cap. Tests preserve USDC retention and alternate-underlying principal.                                                                             |
| Base historical exit sponsorship lost registry authority    | Both hosts retain the original registry. The server authenticates the sealed business action, owner, operation/revision and vault before resolving history; both the exit and sponsorship must be signed-policy actions. Historical deposits remain unavailable.            |
| Registry rollover stranded unchanged pending deposits       | Current admission authenticates the unchanged descriptor and exact saved native policy without rewriting the original journey reference, funding scope, owner or child identity. Removal, disablement, policy/descriptor changes and rollback reject unsigned continuation. |
| Residual paymaster allowance blocked the next Base action   | Backend and Rust accept replacement of an insufficient positive allowance by the exact reviewed maximum. Consecutive native signing tests model maximum 100, charge 70, residual 30 and next cap 40, with hostile approval/owner/balance cases.                             |
| Android estimated an empty Base slot before payout          | Review uses qualified release ceilings without an actual unfunded sponsored estimate. Execution requires sufficient canonical payout and the real funded estimator.                                                                                                         |
| Router gas planning omitted oversized-allowance replacement | Native EOA and Base paths budget normal replacement, or zero reset plus replacement, before the bounded router call.                                                                                                                                                        |
| iOS exact signed retry after registry disablement           | Exact durable generic deposit bytes replay under the existing live grant and call deadline after current admission disappears. Runtime, authorization, revision and canonical nonce/receipt checks remain; unsigned next steps still require current admission.             |

Regression evidence includes observed failing old behavior followed by passing
fixed behavior. Native tests model observed chain/provider results; they do not
submit transactions or establish live provider support.

## Fresh automated checks

| Check                                                                | Result                                                                                                                                                                     |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend `npm test`                                                   | 669 passed, 14 skipped, zero failures.                                                                                                                                     |
| Backend typecheck and production build                               | Passed.                                                                                                                                                                    |
| Backend offline gas checks                                           | Passed, including native diagnostic with Rust 1.94.1.                                                                                                                      |
| Targeted backend registry, v3 route and provider regressions         | 30 passed.                                                                                                                                                                 |
| Mobile `npm run check`                                               | Passed: TypeScript, formatting, lint, Expo Doctor 21/21, coverage thresholds, 119 suites and 1,293 tests.                                                                  |
| Mobile Android and iOS production exports                            | Passed.                                                                                                                                                                    |
| Rust 1.94.1 full locked/offline suite                                | 352 passed, one intentional fixture-export test ignored; doc tests passed.                                                                                                 |
| Rust 1.94.1 Clippy all targets with warnings denied and format check | Passed.                                                                                                                                                                    |
| Android signer suites, Kotlin formatting and app assemblies          | 707 Debug and 707 Release tests passed across 104 suites per variant; Kotlin format check passed. Debug and unsigned Release APKs built with the refreshed native library. |
| Android production arm64 native library                              | Rebuilt from current Rust with production fixture pins absent.                                                                                                             |
| iOS production native build                                          | Device and simulator release libraries and XCFramework built with Rust 1.94.1 and fixture pins absent.                                                                     |
| Swift partial macOS host harness                                     | 113 tests passed, zero failures, linked to the freshly rebuilt fixture core. This remains a partial macOS harness.                                                         |
| Full maintained iOS native SDK typecheck                             | Passed after final recovery changes: 74 maintained native Swift sources plus generated bindings; excludes Expo wrapper and tests.                                          |
| Documentation typecheck and production build                         | Passed; no publication.                                                                                                                                                    |

The Rust ignored test explicitly generates recovery fixtures. The 14 skipped
backend tests require opt-in real forks or PostgreSQL infrastructure. The native
gas wrapper first failed with the unsupported default Rust toolchain, then passed
with the required Rust 1.94.1. Documentation dependencies were installed from their
unchanged lockfile to run the build.

## Remaining release qualification

- The official iOS simulator script cannot run because no available iPhone
  simulator/runtime is installed. A macOS host harness is partial coverage and
  excludes passkey/UI, Expo registration and some native suites.
- Full iOS app/simulator and physical Android/iPhone acceptance remain outstanding.
- Exact signed generic replay requires an existing live native grant. Expired,
  revoked or restarted grants remain rejected; this fix adds no new restart
  reapproval flow after current admission disappears.
- No funded end-to-end operation, mainnet transaction, provider qualification,
  controlled-fork qualification or cross-device recovery acceptance was performed.
- Router provenance, exact provider/token/gas combinations, canonical delivery,
  backend infrastructure and release signer/admission evidence remain required by
  [the implementation plan](../feature-plans/UNIFIED_EARN_VAULTS.md) and
  [the admission runbook](../../backend/docs/earn-v3-admission.md).
- Existing React test `act` warnings and the Swift 5 actor-conversion warning in
  `WalletCeremony+EarnVault.swift` remain; they are not passing device evidence.

The two pre-existing certificate edits in
`frontend/public/.well-known/assetlinks.json` and
`mobile/src/config/passkey-identity.json` are outside the vault implementation
commit. The separate `feat/funding-expansion` checkout is unchanged.

## Merge with the iOS catalogue restore change

Main commit `b4736f1` was integrated after the initial verification above. The
three storage conflicts preserve main's opt-in staged catalogue restore, exact
snapshot archival and spending barrier. Compatibility changes retain the
independent vault/discovery fields, accept both version-4 wallet-record forms
and preserve the catalogue marker through wallet updates. No remote catalogue
format, default feature flag or v3 admission setting changed.

New storage regressions reproduced five failures before the compatibility fix;
17 focused storage/catalogue tests then passed. The full available partial macOS
host harness passed 129 tests, including the complete repository storage suite
and main's catalogue tests. All 76 maintained native Swift sources plus generated
bindings typechecked with both default and `GIZU_IOS_CATALOGUE_RESTORE` builds.
The full Android Debug signer suite passed 708 tests with no failures or skips.
The existing Swift actor warning remains. The official simulator suite still
cannot run because no available iPhone runtime is installed. No device or funded
operation was performed for this merge.

## Latest main integration (2026-12-03)

Integrated main at `329b264`, including explicit backup-only/read-only catalogue
restore and read-only restored-payment review. These newer main changes replace
the earlier compile-time restore opt-in with the iOS developer's explicit user
choice. The discovery conflict was a helper relocation: its payment-review
capability is retained in the existing six-chain state helper, without duplicate
state/store definitions or weaker spending gates. Both documentation sections
are retained and describe the current restore behavior.

A regression first failed for the missing payment-review capability, then passed
after the flag was carried into the relocated helper. It verifies availability
after a full six-chain checkpoint while the catalogue spending barrier remains.
Mobile typechecking and all 119 suites/1,294 tests passed. The expanded partial
macOS Swift harness passed 132 tests, and all 77 maintained native Swift sources
plus bindings passed iOS SDK typechecking. The landing changes arriving from main
passed nine tests and a production build. Staged formatting/lint and diff checks
passed. Full iOS simulator/UI tests remain unavailable because no iPhone runtime
is installed; the temporary macOS harness excludes the UIKit restore-choice test
and retains that test unchanged in the repository.
