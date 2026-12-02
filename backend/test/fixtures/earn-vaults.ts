import {
  descriptorHash,
  type VaultDescriptorV1,
} from "../../src/domain/earn-vaults.ts";
import type {
  VaultReader,
  VaultBlock,
} from "../../src/adapters/earn/vault-adapter.ts";

export const owner = `0x${"33".repeat(20)}` as const;
export const router = `0x${"44".repeat(20)}` as const;
export const block: VaultBlock = {
  number: 123n,
  hash: `0x${"55".repeat(32)}`,
  timestamp: 1000n,
};
export function vault(
  family: VaultDescriptorV1["family"] = "erc4626",
  chainId: VaultDescriptorV1["chainId"] = 8453,
): VaultDescriptorV1 {
  const input = {
    vaultId: `eip155:${chainId}:0x${"11".repeat(20)}`,
    chainId,
    address: `0x${"11".repeat(20)}`,
    family,
    asset: {
      address: `0x${"22".repeat(20)}`,
      symbol: "USDT" as const,
      decimals: 6,
      assetId: "nep141:test-usdt.omft.near",
    },
    shareDecimals: 18,
    executionPolicyId: "test-guarded-v1",
  };
  return { ...input, descriptorHash: descriptorHash(input) };
}
export function reader(overrides: Record<string, unknown> = {}): VaultReader {
  const values: Record<string, unknown> = {
    asset: `0x${"22".repeat(20)}`,
    assetDecimals: 6,
    decimals: 18,
    balanceOf: 4n * 10n ** 18n,
    previewRedeem: 4_000_000n,
    previewDeposit: 10n ** 18n,
    previewWithdraw: 10n ** 18n,
    maxDeposit: 10_000_000n,
    maxWithdraw: 4_000_000n,
    maxRedeem: 4n * 10n ** 18n,
    allowance: 0n,
    canReceiveAssets: true,
    canSendAssets: true,
    canReceiveShares: true,
    canSendShares: true,
    ...overrides,
  };
  return {
    chainId: async () => 8453,
    block: async () => block,
    read: async (address, name, _args, at) => {
      if (at !== 123n) throw new Error("Reads must use the snapshot block");
      return values[
        name === "decimals" && address === `0x${"22".repeat(20)}`
          ? "assetDecimals"
          : name
      ];
    },
    morphoV2Capacity: async () => ({
      depositAssets: 8_000_000n,
      withdrawAssets: 3_000_000n,
      redeemShares: 3n * 10n ** 18n,
    }),
  };
}
