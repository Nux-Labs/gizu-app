import { earnProfiles, type EarnProfileId } from "@/domain/earn/types";
import { fundingTokens, isFundingChain } from "./fundingNetworks";
import {
  parseVaultRef,
  parseVaultDescriptor,
  type VaultRefV1,
  type RegisteredEarnVault,
} from "../earn/vaults";
import type {
  MainnetPortfolioSnapshot,
  OwnedPortfolioAsset,
  OwnedPortfolioPosition,
  FundingSourceObservation,
} from "./storedSigner";

export const vaultNames: Record<EarnProfileId, string> = {
  "ethereum-usdc": "Pendle USDC",
  "robinhood-usdg": "Steakhouse USDG",
};
export const vaultNetworks: Record<EarnProfileId, string> = {
  "ethereum-usdc": "Ethereum",
  "robinhood-usdg": "Robinhood",
};

export function vaultPositionProfile(position: OwnedPortfolioPosition): EarnProfileId | null {
  if (position.vault) return null;
  for (const profileId of Object.keys(earnProfiles) as EarnProfileId[]) {
    const profile = earnProfiles[profileId];
    if (
      position.chainId === profile.chainId &&
      position.token.toLowerCase() === profile.vault.toLowerCase()
    )
      return profileId;
  }
  return null;
}

/** Saved native metadata keeps exits discoverable even after catalog removal. */
export function registeredVaultFromPosition(
  position: OwnedPortfolioPosition,
): RegisteredEarnVault | null {
  if (!position.vault || !position.descriptor) return null;
  try {
    const vault = parseVaultRef(position.vault),
      descriptor = parseVaultDescriptor(position.descriptor);
    if (
      vault.vaultId !== descriptor.vaultId ||
      vault.descriptorHash !== descriptor.descriptorHash ||
      position.chainId !== descriptor.chainId ||
      position.token.toLowerCase() !== descriptor.address ||
      position.decimals !== descriptor.asset.decimals
    )
      return null;
    return {
      vault,
      descriptor,
      name: `${descriptor.asset.symbol} vault ${descriptor.address.slice(0, 6)}…${descriptor.address.slice(-4)}`,
    };
  } catch {
    return null;
  }
}
export function portfolioVaultPosition(
  snapshot: MainnetPortfolioSnapshot | null | undefined,
  profileId: EarnProfileId | VaultRefV1,
): OwnedPortfolioPosition | null {
  if (typeof profileId !== "string") {
    let ref: VaultRefV1;
    try {
      ref = parseVaultRef(profileId);
    } catch {
      return null;
    }
    const [, chain, address] = ref.vaultId.split(":");
    const rows = canonicalRows(snapshot?.positions ?? []).filter(
      (row) =>
        row.chainId === Number(chain) &&
        row.token.toLowerCase() === address &&
        row.vault?.vaultId === ref.vaultId &&
        row.vault.descriptorHash === ref.descriptorHash,
    );
    if (!rows.length) return null;
    const sum = (
      key:
        | "balanceAtoms"
        | "shareAtoms"
        | "underlyingAtoms"
        | "observedUnderlyingAtoms"
        | "valueUsdcAtoms"
        | "valueUsdAtoms",
    ) =>
      rows.some((row) => row[key] == null)
        ? null
        : rows.reduce((n, row) => n + BigInt(row[key]!), 0n).toString();
    return {
      ...rows[0]!,
      owner: undefined,
      vault: ref,
      balanceAtoms: sum("balanceAtoms"),
      shareAtoms: sum("shareAtoms"),
      underlyingAtoms: sum("underlyingAtoms"),
      observedUnderlyingAtoms: sum("observedUnderlyingAtoms"),
      valueUsdcAtoms: sum("valueUsdcAtoms"),
      valueUsdAtoms: sum("valueUsdAtoms"),
      observedAtoms: rows.reduce((n, row) => n + BigInt(row.observedAtoms), 0n).toString(),
      complete: rows.every((row) => row.complete),
      stale: rows.some((row) => row.stale),
      checkedAt: Math.min(...rows.map((row) => row.checkedAt)),
      valuationUnavailable: rows.some((row) => row.valuationUnavailable),
    };
  }
  return (
    canonicalRows(snapshot?.positions ?? []).find(
      (position) => vaultPositionProfile(position) === profileId,
    ) ?? null
  );
}

const monadUsdc = "0x754704bc059f8c67012fed69bc8a327a5aafb603";

/** Latest available display amount. Never use observations to authorize spending. */
export function portfolioAssetAmount(row: OwnedPortfolioAsset, vault = false): string | null {
  if (vault) {
    const position = row as OwnedPortfolioPosition;
    return (
      position.underlyingAtoms ??
      (row.checkedAt > 0 ? (position.observedUnderlyingAtoms ?? null) : null)
    );
  }
  return row.balanceAtoms ?? (row.checkedAt > 0 ? row.observedAtoms : null);
}

/** Stablecoins retain their dollar face value when market pricing is unavailable. */
export function portfolioAssetValue(row: OwnedPortfolioAsset, vault = false): string | null {
  if (row.valueUsdAtoms != null) return row.valueUsdAtoms;
  if (row.valueUsdcAtoms !== null) return row.valueUsdcAtoms;
  if (row.decimals !== 6) return null;
  const token = row.token.toLowerCase();
  const stablecoin = vault
    ? vaultPositionProfile(row as OwnedPortfolioPosition) !== null
    : (row.chainId === 8453 && token === "confidential:base-usdc") ||
      (isFundingChain(row.chainId) && token === fundingTokens[row.chainId]) ||
      Object.values(earnProfiles).some(
        (profile) => row.chainId === profile.chainId && token === profile.token.toLowerCase(),
      );
  return stablecoin ? portfolioAssetAmount(row, vault) : null;
}

function canonicalRows<T extends OwnedPortfolioAsset>(rows: readonly T[]): T[] {
  const unique = new Map<string, T>();
  for (const row of rows) {
    // iOS registered vault rows use a stable per-slot asset ID and omit the owner.
    const identity =
      row.owner?.toLowerCase() ?? ("vault" in row && row.vault ? row.assetId : "aggregate");
    const key = `${row.chainId}:${row.token.toLowerCase()}:${identity}`;
    const previous = unique.get(key);
    if (
      !previous ||
      (row.complete && !row.stale && (!previous.complete || previous.stale)) ||
      (row.complete === previous.complete &&
        row.stale === previous.stale &&
        row.checkedAt > previous.checkedAt)
    )
      unique.set(key, row);
  }
  return [...unique.values()];
}

function fundingSources(snapshot: MainnetPortfolioSnapshot): FundingSourceObservation[] {
  const unique = new Map<string, FundingSourceObservation>();
  for (const row of snapshot.fundingSources ?? []) {
    const key = `${row.sourceChainId}:${row.token.toLowerCase()}:${row.owner.toLowerCase()}`;
    const previous = unique.get(key);
    if (
      !previous ||
      (row.complete && !row.stale && (!previous.complete || previous.stale)) ||
      (row.complete === previous.complete &&
        row.stale === previous.stale &&
        row.checkedAt > previous.checkedAt)
    )
      unique.set(key, row);
  }
  return [...unique.values()];
}
function publicObservedAtoms(snapshot: MainnetPortfolioSnapshot): string {
  return snapshot.fundingSources
    ? fundingSources(snapshot)
        .reduce((sum, source) => sum + BigInt(source.observedAtoms ?? "0"), 0n)
        .toString()
    : snapshot.totalAtoms;
}

/** Shared USDC input observation; native action-time checks own spendability and reservations. */
export function portfolioPublicUsdcAtoms(snapshot: MainnetPortfolioSnapshot): string | null {
  if (snapshot.fundingCash) {
    const enabled = snapshot.planningFundingChainIds;
    if (!enabled) return null;
    const sources = fundingSources(snapshot).filter((source) =>
      enabled.includes(source.sourceChainId),
    );
    if (
      enabled.some(
        (chain) =>
          !sources.some((source) => source.sourceChainId === chain && source.accountIndex === 1),
      ) ||
      sources.some(
        (source) =>
          !source.complete || source.stale || source.syncPending || source.availableAtoms === null,
      )
    )
      return null;
    return sources.reduce((sum, source) => sum + BigInt(source.availableAtoms!), 0n).toString();
  }
  return snapshot.balanceComplete === false && snapshot.totalAtoms === "0"
    ? null
    : snapshot.totalAtoms;
}

/** The private USDC figure already shown. A missing observation is not zero. */
export function portfolioPrivateUsdcAtoms(
  snapshot: MainnetPortfolioSnapshot | null | undefined,
): string | null {
  const asset = canonicalRows(snapshot?.ownedAssets ?? []).find(
    (row) => row.chainId === 8453 && row.token.toLowerCase() === "confidential:base-usdc",
  );
  const amount = asset ? portfolioAssetAmount(asset) : null;
  return typeof amount === "string" && /^(0|[1-9]\d*)$/.test(amount) ? amount : null;
}

/** A conservative Max observation; a missing source or locked private observation stays unknown. */
export function portfolioAvailableUsdcAtoms(snapshot: MainnetPortfolioSnapshot): string | null {
  const publicAtoms = portfolioPublicUsdcAtoms(snapshot);
  if (publicAtoms === null) return null;
  const privateCash = canonicalRows(snapshot.ownedAssets ?? []).find(
    (row) => row.chainId === 8453 && row.token.toLowerCase() === "confidential:base-usdc",
  );
  if (
    privateCash &&
    (!privateCash.complete || privateCash.stale || privateCash.balanceAtoms === null)
  )
    return null;
  return (BigInt(publicAtoms) + BigInt(privateCash?.balanceAtoms ?? "0")).toString();
}

export function portfolioUsdcBalance(snapshot: MainnetPortfolioSnapshot) {
  const privateCash = canonicalRows(snapshot.ownedAssets ?? []).find(
    (row) => row.chainId === 8453 && row.token.toLowerCase() === "confidential:base-usdc",
  );
  const publicAtoms = publicObservedAtoms(snapshot);
  const privateAtoms = privateCash ? (portfolioAssetAmount(privateCash) ?? "0") : "0";
  if (
    snapshot.fundingCash
      ? !snapshot.fundingSources?.some((row) => row.observedAtoms !== null) && privateAtoms === "0"
      : portfolioPublicUsdcAtoms(snapshot) === null && privateAtoms === "0"
  )
    return null;
  return {
    publicAtoms,
    privateAtoms,
    totalAtoms: (BigInt(publicAtoms) + BigInt(privateAtoms)).toString(),
  };
}

/** Display valuation only. Native totalAtoms remains the spendable Monad balance. */
export function portfolioValue(snapshot: MainnetPortfolioSnapshot) {
  let complete = snapshot.fundingCash
    ? snapshot.fundingCash.complete &&
      !snapshot.fundingCash.stale &&
      !snapshot.fundingCash.syncPending
    : snapshot.balanceComplete !== false && !snapshot.stale && !snapshot.syncPending;
  let estimated = !complete;
  let checkedAt = snapshot.checkedAt;
  for (const source of fundingSources(snapshot))
    if (source.observedAtoms !== null) checkedAt = Math.min(checkedAt, source.checkedAt);
  const sum = (rows: readonly OwnedPortfolioAsset[], vault: boolean): bigint => {
    let total = 0n;
    for (const row of canonicalRows(rows)) {
      if (
        !vault &&
        !snapshot.fundingSources &&
        row.chainId === 143 &&
        row.token.toLowerCase() === monadUsdc
      )
        continue;
      // A verified zero needs no market price. A missing balance is never a zero.
      if (row.complete && !row.stale && row.balanceAtoms === "0" && row.observedAtoms === "0")
        continue;
      checkedAt = Math.min(checkedAt, row.checkedAt);
      const value = portfolioAssetValue(row, vault);
      if (
        !row.complete ||
        row.stale ||
        row.balanceAtoms === null ||
        (row.valueUsdcAtoms === null && row.valueUsdAtoms == null) ||
        row.valuationUnavailable
      ) {
        complete = false;
        estimated = true;
      }
      // A USD market price (e.g. a swapped stock) values the row, but only as an estimate.
      if (row.valueUsdcAtoms === null) estimated = true;
      if (vault && (row as OwnedPortfolioPosition).conversionEstimated) estimated = true;
      if (value !== null) {
        let amount = BigInt(value);
        if (!vault && snapshot.fundingSources) {
          const sources = fundingSources(snapshot).filter(
            (source) =>
              source.sourceChainId === row.chainId &&
              source.token.toLowerCase() === row.token.toLowerCase() &&
              source.observedAtoms !== null &&
              (!row.owner || source.owner.toLowerCase() === row.owner.toLowerCase()),
          );
          const included =
            row.fundingIncludedAtoms !== undefined
              ? sources.length
                ? BigInt(row.fundingIncludedAtoms)
                : 0n
              : sources.reduce((sum, source) => sum + BigInt(source.observedAtoms!), 0n);
          amount -= included < amount ? included : amount;
        }
        total += amount;
      }
    }
    return total;
  };
  const vaultContracts = new Set(
    (snapshot.positions ?? []).map((row) => `${row.chainId}:${row.token.toLowerCase()}`),
  );
  const assets = sum(
    (snapshot.ownedAssets ?? []).filter(
      (row) => !vaultContracts.has(`${row.chainId}:${row.token.toLowerCase()}`),
    ),
    false,
  );
  const vaults = sum(snapshot.positions ?? [], true);
  return {
    totalAtoms: (BigInt(publicObservedAtoms(snapshot)) + assets + vaults).toString(),
    liquidAtoms: publicObservedAtoms(snapshot),
    assetsAtoms: assets.toString(),
    vaultAtoms: vaults.toString(),
    complete,
    estimated,
    checkedAt,
  };
}
