# Wallet discovery and recovery

## Funding source identities (2026-11-26)

Base and Arbitrum reuse the existing Account 1 derivation
`m/44'/60'/0'/0/1`; they do not create new wallet secrets or addresses. A source is
identified by network, exact native-USDC token, account index and owner, so equal
addresses on different networks do not collide. New networks admit Account 1
only. Existing eligible Monad return accounts preserve their discovery policy.

Account 2 remains the shared private owner. Funding-expansion parents and all
signed children are stored through the existing encrypted journals and recovery
system. Old envelope AAD and legacy decoding remain unchanged. Signed reservations
survive timeouts and restart; completed credits are replayed from saved evidence,
not inferred again from today's balance after spending. Cancelling future work
does not erase an uncertain signed transfer.

Android exposes capability-gated sync, catalogue restore and read-only discovery.
iOS exposes read-only discovery after encrypted backup restore. Native apps must
be rebuilt to include the discovery methods.

## Ownership and privacy

The device owns the encrypted wallet catalogue, derivation metadata, discovery
cursors and execution journals. Addresses are derived when needed; the backend
has no readable wallet catalogue or user-to-wallet mapping. Addresses may still
be processed transiently by quote, sponsorship, settlement and RPC providers.
This does not provide transaction unlinkability on public chains or hide addresses
from the providers serving those reads.

Native code derives independent recovery locator, bearer and encryption material
from the root entropy using domain-separated HKDF-SHA256. The encryption key,
credentials, portable journals and decrypted recovery metadata do not cross the
JavaScript bridge. The remote store receives opaque identifiers and authenticated
ciphertext. Objects sharing a bearer digest are linkable as one unknown recovery
credential, without revealing their addresses or plaintext.

The original exported backup and its original passkey remain necessary. Recovery
sync does not upload the root entropy or replace that backup. An older exported
backup can derive the same recovery material and retrieve subsequently synced
metadata. Loss of both the local wallet and its usable exported backup remains
unrecoverable through the backend alone.

## Persistence and execution

Encrypted local catalogue and journal files use immutable pages with an atomic
root. Migration preserves released storage and backup formats. Allocation checks
count pending operations rather than lifetime history. Signed or uncertain work
is preserved; settled transfer overflow is archived under its existing native
format.

Recovery sync uploads immutable encrypted pages before publishing a root with
compare-and-swap. Page allocation and cleanup intentions are journaled before
network mutations. Current and two previous root page sets are retained; cleanup
failures survive restart and eventually block further allocation at a bounded
backlog. The current native snapshot bound is 16 MiB, divided into 64 KiB chunks.
Exceeding a bound fails safely rather than discarding history.

Fresh funding requires acknowledged metadata sync. Submission requires the exact
signed journals to be synced before broadcast. Backend/storage outages therefore
block new spending; read-only portfolio and reconciliation remain available.
Restoration merges allocation high-water marks monotonically, imports exact signed
history into the current native generation and reconciles it read-only. Existing
native resume controls require fresh authorization where applicable; restore and
discovery never broadcast transactions.

## Discovery and older backups

Discovery checks deposit cycles on Ethereum, Robinhood, Monad, Base, Arbitrum One and Avalanche.
It checks the legacy and distribution-v1 derivation namespaces. Candidates include historical
hold/invest/confidential roles and five distribution investment slots. Shared
cycles use main-list Account 2 for private cash; their normal owned-portfolio reads
do not add unused legacy private identities. The bounded recovery scanner still
checks historical candidates explicitly, with signing/read validation for the
actual owned address. Conflicting private identity markers
fail recovery rather than changing an existing cycle. Native consent covers one bounded
foreground session; pause, background, lock and destruction revoke it. Durable
per-chain/per-candidate cursors allow interrupted scans to resume.

Only descriptors with observed activity and compact cursors are retained. Public
token/native balances, supported vault shares and authenticated confidential
balances are checked. Portfolio readers include discovered owners. A scan through
an explicit inclusive bound cannot prove there are no later wallets, historical
activity at now-empty addresses, unsupported assets or unsupported vaults.

Discovery advances the allocation high-water mark and blocks unsafe new allocation
for untracked cycles. It does not invent allocation weights or pending-operation
state. Restoring authenticated catalogue/history can clear that gate once all
discovered identities are covered and reconciliation is safe; unresolved metadata
continues to require recovery. A fresh device cannot prove server freshness from
that server alone, so exported backups and bounded fallback discovery remain
independent recovery paths.

### iOS scan

In Account → Wallet recovery, **Scan for more wallets** checks three deposit cycles
by default. Advanced scan options set an inclusive target, and each approved
foreground session checks at most three cycles. The app checkpoints each completed
candidate and stores positive findings in protected native storage bound to the
wallet generation. Results show supported assets observed in each wallet.
Provider failures leave the affected candidate pending. Pausing, locking, or
backgrounding ends the session, and resuming requires fresh passkey approval.

iOS discovery records the observed cycle and assets in its local scan results.
Earn execution and private cash-out still require authenticated catalogue
recovery and reconciliation. Android also supports uploading new catalogue revisions.

### iOS read-only catalogue restore

After verifying the exported backup with its original passkey, the user chooses
**Restore backup only** or **Restore read-only catalogue** before committing the
restore. Only the second option requests the hosted catalogue. It discloses
that spending stays unavailable on this device, including after payments settle.
A missing catalogue, incomplete download or verification failure stops that
restore. The user can explicitly choose backup-only recovery on another attempt.

The read-only restore takes the higher recipient counter, merges identical or
additional Earn cycles, and stores the exact authenticated snapshot under the
device key with the wallet ID and fresh journal generation as associated data.
The encrypted wallet record carries the catalogue revision. Wallets carrying
that revision have read-only access while their transaction history is staged.
A fresh installation has no independent minimum revision for rollback detection.

The fixtures in `ios/Tests/Fixtures/{android,ios}-wallet-catalogue.json` in the
stored-signer module exercise both directions with synthetic entropy 00 through
1f, a later Earn cycle and a signed transfer record. Each platform produced its
own root and page ciphertext with a random nonce.

**Wallet storage compatibility.** The unified-vault branch and catalogue
restore both introduced encrypted wallet-record version 4. The merged reader
accepts validated v3 vault-cycle metadata, a staged `catalogueRevision`, or both;
older wallet versions remain readable. A catalogue revision still requires the
recovery barrier and survives registry, Earn-chain and discovery updates. Only
validated vault-cycle records receive the larger wallet-record bound; non-vault
records retain the original limit. The remote catalogue wire format remains v1. Catalogue recovery follows the
explicit read-only restore choice above and preserves its spending gate.

Both platforms skip the retired Monad testnet transfer journal when restoring
an older catalogue. Other wallet allocations and supported mainnet history
retain their existing recovery checks. An iOS catalogue restore stays read-only.

### Sync from an original iOS wallet

**Account → Wallet recovery → Sync encrypted wallet activity** publishes
wallet allocations and saved Swap progress after passkey confirmation. This enrolls the original
wallet in automatic Swap sync. During an active Swap, iOS saves the current journal locally and
waits for the catalogue before sending a Swap request. Reviews, pauses, cancellations and
completion also checkpoint the saved progress. A failed sync stops further requests. Account
can retry publication, and the original device can reopen the saved Swap. Settlement that happens
while the app is closed appears after the original device observes and syncs it.

The writer accepts verified original wallets and checks the exact last
acknowledged encrypted root before publishing. Backup-only and read-only
restores cannot publish. A concurrent change or missing committed root stops
the upload. An interrupted root write is retried using the same encrypted
manifest. Page allocation and cleanup are recorded locally under the device key.

After enrollment, an Earn or private withdrawal command that updates activity also publishes the
latest saved journals when it returns. If the command fails after saving progress, iOS attempts
a checkpoint while the wallet session is still authorized. If publication fails, Account can
retry sync independently. Private withdrawal and Earn submission paths also checkpoint the exact saved signature before
contacting the provider, including retries. This covers funding sources, private payouts, gas orders,
vault execution and returns. Settlement observed later requires a subsequent checkpoint.

The snapshot includes private withdrawal allocations, exact signed payloads, nonce history,
and delivery evidence. It includes original and child vault journals, the Earn manifest,
and each reachable funding, payout, registry, transcript, archive and evidence blob.
A missing or damaged referenced blob stops publication. A restored iPhone stages these records
read-only. Android has a shared private withdrawal format. Its current importer cannot consume the
iOS Earn flow and vault formats.

The iOS writer omits retired testnet transfers. It includes the active Swap journal, purchased
holdings and finished Swap summaries, and any outstanding funding reservations. Unknown
generation-scoped journals still prevent publication. A restored iPhone shows the saved Swap phase
in Account. Multi-wallet funding retains the full parent, child states and reservations under their
original generation. Android can import the standalone v1 Swap and holdings records.

After backup restore, Android can also retain an iOS v2 Swap batch, including its signed children,
unstarted funding sources and outstanding reservations. Account shows the parent phase at the last
catalogue sync. The restored wallet is read-only. Continue the Swap on the original iPhone and
restore again on Android to see a newer batch revision. Android keeps this snapshot encrypted and
does not publish over it, import its children into the execution journal, or release its
reservations.

**Writer release dependency.** Android funding reservations store batches with
legs, expiry and signed/completed flags. iOS stores per-source entries with an
optional operation ID. Reconciliation must preserve outstanding ownership,
expiry and signed evidence across both formats before either client can publish
an updated shared catalogue from imported history. The staged reader retains
these bytes for reconciliation. It has no upload or broadcast path.

## Backend rollout

Deploy the backend changes with PostgreSQL available and the same stable
`EARN_GATEWAY_RECOVERY_KEY` on every replica. New tables initialize lazily under
database locks. Do not rotate the key while signed authority remains valid without
a coordinated migration. Recovery upload admission, storage quotas, private log
rules and temporary shared replay guards are described in
[the backend protocol](../../backend/docs/wallet-recovery.md).

Build and distribute the updated Android app only after the backend recovery
routes are available. The current Android implementation combines recovery support with
algorithm-selected deposits. Recovery preserves each saved distribution plan and
wallet slot, and discovery recognizes owners already covered by that plan.
Restored withdrawals retain the selected investment slot and its receiver indices.
This source review does not deploy the backend, modify production data or
establish device/provider acceptance. Terminal minimum-return/refund observations
are validated under their original generation before recovery rebinding; no
restored lifecycle decision creates private-credit evidence or spending authority.
