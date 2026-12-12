# Strategy publishing and copying on demo-work

## Intent and authority

Implement the publishing/copying user journeys from the linked Gizu handoff using
the existing mobile simulator approach. The user's latest instruction overrides
the handoff's presentation labels: omit demo labels from the interface, including
strategy screens. Simulated data and unfinished integration remain documented here
and in README. Do not claim a simulated performance report has a verified ZK proof.

## Design and approaches

Adapt the existing `feat/sealed-strategies` mobile presentation to this branch's
components and theme. Preserve Feed / Discover / Following, compact avatar rows,
underline tabs, profile charts, social actions, discovery sheets and restrained
glass styling. Porting the old feature wholesale would retain superseded pricing,
allocation disclosure and execution behavior. A separate showcase would diverge
from working Home, Swap and Earn journeys. Use a typed local simulator behind the
existing `EXPO_PUBLIC_SWAP_DEMO=1` gate instead.

## User journeys

- Strategies is an additional tab in demo mode. Feed contains P&L notifications;
  discovery searches public profile text and filters public record/copy availability.
- Public profiles show 1d/3d/7d/30d performance, start date, coverage, freshness,
  proof information and social controls. Never expose assets, amounts, weights,
  addresses, trades, transaction hashes or portfolio value publicly.
- Following is free. No trial, monthly subscription, seats or allocation reveals.
- Publishing discloses monitoring and consent before activation. Create an empty
  Publisher area, fund it explicitly from Personal, and reuse Swap/Earn in that
  context. The new publisher has no fabricated historical P&L.
- Copying requires an explicit budget, slippage limit, estimated gas allowance,
  10% weekly eligible realized-profit share and 0.05% successful-trade fee consent.
  Only fully Base-executable strategies can be copied. Create the copy account
  only after approval. Copy positions belong to the copier and can disclose assets.
- Initially copy current percentages, then advance confirmed updates independently
  of hourly performance reports. Timers provide presentation-only background state.
  Include an intended adjustment failure, reconciliation before retry, manual
  execution, and an explanation of carried losses/open-loss fee protection.
- Stop future automation, settle already eligible realized-profit fees, retain
  positions and offer manual sale. Later manual sales incur no creator fee.

## State and limits

Separate Personal and Publisher cash, holdings, vaults, operation histories and
in-flight timers within the existing simulator; bind strategy/copy/follow/social
state to the signed-in wallet. Keep all secrets, real transactions, native
derivation and existing live services outside this work. Fixed fixtures are not a
production worker, proof verifier, fee collector or chain integration.

All money uses base-unit BigInt arithmetic. Gas allowance is estimated execution
cost plus headroom, never a portfolio percentage. Prevent duplicate confirmations,
stale quotes, double-copy starts and retry duplication. Preserve meaningful empty,
invalid, blocked, failed, stopped and recovery states; respect reduced motion and
safe areas through existing shared components.

## Validation

Service tests cover scope/funding, public projection privacy, consent, full Base
eligibility, target allocation, fees, timer reconciliation and stop semantics.
Functional tests render actual screens/navigation and exercise publishing, free
following, copy approval, failure/retry and stop/manual sale. Run the existing suite,
typecheck, lint, formatting and Expo exports; inspect native rendering if available.
