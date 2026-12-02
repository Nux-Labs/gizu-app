import {
  parseVaultDescriptor,
  parseVaultRef,
  earnVaultPolicySupports,
  type RegisteredEarnVault,
} from "./vaults";
import type { StoredSignerCapabilities } from "@/domain/wallet/storedSigner";

import type { Opportunity } from "@/domain/opportunities";
import { earnProfiles, type EarnProfileId } from "./types";

/** Catalog metadata cannot grant new native execution authority. */
export function catalogEarnProfile(
  vault: Opportunity & { explorerAddress?: string },
): EarnProfileId | null {
  const address = vault.vaultAddress ?? vault.explorerAddress;
  if (!address) return null;
  return (
    (Object.keys(earnProfiles) as EarnProfileId[]).find((id) => {
      const profile = earnProfiles[id];
      return (
        vault.chainId === profile.chainId &&
        address.toLowerCase() === profile.vault.toLowerCase() &&
        (!vault.asset ||
          (vault.asset.address.toLowerCase() === profile.token.toLowerCase() &&
            vault.asset.decimals === profile.decimals &&
            vault.asset.symbol === profile.symbol))
      );
    }) ?? null
  );
}

/** Public backend admission binds the visible asset and vault. Native independently verifies the sealed registry. */
export function catalogRegistration(row: Opportunity): RegisteredEarnVault | null {
  if (
    !row.earnVault ||
    !Number.isSafeInteger(row.earnVaultAdmittedUntilMs) ||
    row.earnVaultAdmittedUntilMs! <= Date.now()
  )
    return null;
  try {
    const vault = parseVaultRef(row.earnVault.vault),
      descriptor = parseVaultDescriptor(row.earnVault.descriptor);
    if (
      descriptor.vaultId !== vault.vaultId ||
      descriptor.descriptorHash !== vault.descriptorHash ||
      descriptor.chainId !== row.chainId ||
      descriptor.address !== row.vaultAddress?.toLowerCase() ||
      descriptor.asset.address !== row.asset?.address.toLowerCase() ||
      descriptor.asset.symbol !== row.asset.symbol ||
      descriptor.asset.decimals !== row.asset.decimals ||
      row.earnVault.name !== row.name
    )
      return null;
    return { vault, descriptor, name: row.name };
  } catch {
    return null;
  }
}

export function catalogEarnVault(
  row: Opportunity,
  caps: StoredSignerCapabilities | null,
): RegisteredEarnVault | null {
  const target = catalogRegistration(row);
  return target &&
    caps?.contractVersion === 1 &&
    earnVaultPolicySupports(caps, target.descriptor, [
      "deposit",
      "withdraw",
      "redeem",
      "private-payout",
      "private-return",
      "gas-bootstrap",
    ])
    ? target
    : null;
}
