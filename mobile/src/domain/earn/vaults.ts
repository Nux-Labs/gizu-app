import type { EarnProfileId } from "./types";

export type EarnChainId = 1 | 143 | 4663 | 8453 | 42161 | 43114;
export type VaultFamily = "erc4626" | "morpho-v1" | "morpho-v2";
export type VaultId = `eip155:${EarnChainId}:0x${string}`;
export type EarnAction =
  "deposit" | "withdraw" | "redeem" | "private-payout" | "private-return" | "gas-bootstrap";

export type VaultRefV1 = Readonly<{
  vaultId: VaultId;
  descriptorHash: string;
  registryRevision: string;
}>;

export type VaultDescriptorV1 = Readonly<{
  vaultId: VaultId;
  chainId: EarnChainId;
  address: string;
  family: VaultFamily;
  asset: Readonly<{
    address: string;
    symbol: "USDC" | "USDT" | "USDG";
    decimals: number;
    assetId: string;
  }>;
  shareDecimals: number;
  executionPolicyId: string;
  descriptorHash: string;
}>;

export type EarnPolicyTupleV1 = Readonly<{
  executionPolicyId: string;
  chainId: EarnChainId;
  family: VaultFamily;
  actions: readonly EarnAction[];
}>;

export const legacyVaultIds = {
  "ethereum-usdc": "eip155:1:0x55c1b6e461a6334b567baf0feb5d728715446f05",
  "robinhood-usdg": "eip155:4663:0xbeeff033f34c046626b8d0a041844c5d1a5409dd",
} as const satisfies Record<EarnProfileId, VaultId>;

export function vaultPositionKey(
  ref: VaultRefV1,
  walletGeneration: string,
  cycle: number,
  slot: number,
) {
  return JSON.stringify([walletGeneration, ref.vaultId, ref.descriptorHash, cycle, slot]);
}
