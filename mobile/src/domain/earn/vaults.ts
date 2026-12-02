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

export type VaultRuntimeAttestationV1 = Readonly<{
  codeHash: string;
  implementation?: Readonly<{ kind: "eip1967"; address: string; codeHash: string }>;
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
  runtime?: VaultRuntimeAttestationV1;
  executionPolicyId: string;
  descriptorHash: string;
}>;

export type EarnPolicyTupleV1 = Readonly<{
  executionPolicyId: string;
  chainId: EarnChainId;
  family: VaultFamily;
  actions: readonly EarnAction[];
}>;

/** Match one complete tuple, never a cross-product of independently supported
 * chains, families or actions. A bridge method alone cannot enable a vault. */
export function earnVaultPolicySupports(
  capabilities: {
    available?: boolean;
    earnVaultContractVersion?: number;
    earnVaultPolicies?: readonly EarnPolicyTupleV1[];
  },
  descriptor: VaultDescriptorV1,
  actions: readonly EarnAction[],
): boolean {
  return (
    capabilities.available === true &&
    capabilities.earnVaultContractVersion === 3 &&
    Array.isArray(capabilities.earnVaultPolicies) &&
    capabilities.earnVaultPolicies.length <= 128 &&
    capabilities.earnVaultPolicies.some(
      (policy) =>
        policy?.executionPolicyId === descriptor.executionPolicyId &&
        policy.chainId === descriptor.chainId &&
        policy.family === descriptor.family &&
        Array.isArray(policy.actions) &&
        actions.every((action) => policy.actions.includes(action)),
    )
  );
}

/** Presentation/recovery identity only; native verifies the signed registry. */
export function parseVaultRef(value: unknown): VaultRefV1 {
  const r = value as VaultRefV1;
  if (
    !r ||
    typeof r !== "object" ||
    Array.isArray(r) ||
    typeof r.vaultId !== "string" ||
    !/^eip155:(1|143|4663|8453|42161|43114):0x[0-9a-f]{40}$/.test(r.vaultId) ||
    /:0x0{40}$/.test(r.vaultId) ||
    typeof r.descriptorHash !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(r.descriptorHash) ||
    typeof r.registryRevision !== "string" ||
    !/^(0|[1-9][0-9]{0,19})$/.test(r.registryRevision)
  ) {
    throw new Error("Saved vault reference is invalid.");
  }
  return {
    vaultId: r.vaultId,
    descriptorHash: r.descriptorHash,
    registryRevision: r.registryRevision,
  };
}

export function sameVaultRef(a: VaultRefV1, b: VaultRefV1): boolean {
  return (
    a.vaultId === b.vaultId &&
    a.descriptorHash === b.descriptorHash &&
    a.registryRevision === b.registryRevision
  );
}

export type RegisteredEarnVault = Readonly<{
  vault: VaultRefV1;
  descriptor: VaultDescriptorV1;
  name: string;
}>;
export type EarnDepositTarget = EarnProfileId | RegisteredEarnVault;
export const earnChainNames: Record<EarnChainId, string> = {
  1: "Ethereum",
  143: "Monad",
  4663: "Robinhood",
  8453: "Base",
  42161: "Arbitrum One",
  43114: "Avalanche",
};
export const earnDepositTargetKey = (target: EarnDepositTarget) =>
  typeof target === "string" ? target : target.vault.vaultId;

function parseVaultRuntime(value: unknown, vault: string): VaultRuntimeAttestationV1 {
  const runtime = value as VaultRuntimeAttestationV1;
  const validHash = (hash: unknown) =>
    typeof hash === "string" &&
    /^0x[0-9a-f]{64}$/.test(hash) &&
    !/^0x0{64}$/.test(hash) &&
    hash !== "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
  if (
    !runtime ||
    typeof runtime !== "object" ||
    Array.isArray(runtime) ||
    !validHash(runtime.codeHash) ||
    Object.keys(runtime).some((key) => !["codeHash", "implementation"].includes(key))
  )
    throw new Error("Invalid signed vault runtime.");
  const implementation = runtime.implementation;
  if (
    implementation !== undefined &&
    (!implementation ||
      typeof implementation !== "object" ||
      Array.isArray(implementation) ||
      implementation.kind !== "eip1967" ||
      typeof implementation.address !== "string" ||
      !/^0x[0-9a-f]{40}$/.test(implementation.address) ||
      /^0x0{40}$/.test(implementation.address) ||
      implementation.address === vault ||
      !validHash(implementation.codeHash) ||
      Object.keys(implementation).some((key) => !["kind", "address", "codeHash"].includes(key)))
  )
    throw new Error("Invalid signed vault implementation.");
  return {
    codeHash: runtime.codeHash,
    ...(implementation
      ? {
          implementation: {
            kind: implementation.kind,
            address: implementation.address,
            codeHash: implementation.codeHash,
          },
        }
      : {}),
  };
}

/** Decode public metadata without forwarding unknown native/private fields. */
export function parseVaultDescriptor(value: unknown): VaultDescriptorV1 {
  const d = value as VaultDescriptorV1;
  if (
    !d ||
    typeof d !== "object" ||
    !d.asset ||
    ![1, 143, 4663, 8453, 42161, 43114].includes(d.chainId) ||
    !["erc4626", "morpho-v1", "morpho-v2"].includes(d.family) ||
    typeof d.address !== "string" ||
    !/^0x[0-9a-f]{40}$/.test(d.address) ||
    /^0x0{40}$/.test(d.address) ||
    d.vaultId !== `eip155:${d.chainId}:${d.address}` ||
    typeof d.asset.address !== "string" ||
    !/^0x[0-9a-f]{40}$/.test(d.asset.address) ||
    /^0x0{40}$/.test(d.asset.address) ||
    d.asset.address === d.address ||
    !["USDC", "USDT", "USDG"].includes(d.asset.symbol) ||
    !Number.isInteger(d.asset.decimals) ||
    d.asset.decimals < 0 ||
    d.asset.decimals > 36 ||
    !Number.isInteger(d.shareDecimals) ||
    d.shareDecimals < 0 ||
    d.shareDecimals > 36 ||
    typeof d.asset.assetId !== "string" ||
    d.asset.assetId.length > 256 ||
    !/^(nep141:[a-z0-9_.-]+|nep245:[a-z0-9_.-]+:[A-Za-z0-9_.:-]+)$/.test(d.asset.assetId) ||
    typeof d.executionPolicyId !== "string" ||
    !/^[a-z0-9][a-z0-9:._-]{0,127}$/.test(d.executionPolicyId) ||
    typeof d.descriptorHash !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(d.descriptorHash)
  )
    throw new Error("Invalid public vault descriptor.");
  return {
    vaultId: d.vaultId,
    chainId: d.chainId,
    address: d.address,
    family: d.family,
    asset: {
      address: d.asset.address,
      symbol: d.asset.symbol,
      decimals: d.asset.decimals,
      assetId: d.asset.assetId,
    },
    shareDecimals: d.shareDecimals,
    ...(d.runtime !== undefined ? { runtime: parseVaultRuntime(d.runtime, d.address) } : {}),
    executionPolicyId: d.executionPolicyId,
    descriptorHash: d.descriptorHash,
  };
}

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
