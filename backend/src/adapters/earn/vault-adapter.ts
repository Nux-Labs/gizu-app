import {
  getAddress,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { morphoViemExtension } from "@morpho-org/morpho-sdk";
import {
  vaultDescriptorSchema,
  type VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import type { ExactCall } from "./vault.ts";

export const vaultReadAbi = parseAbi([
  "function asset() view returns(address)",
  "function decimals() view returns(uint8)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function previewDeposit(uint256) view returns(uint256)",
  "function previewWithdraw(uint256) view returns(uint256)",
  "function previewRedeem(uint256) view returns(uint256)",
  "function maxDeposit(address) view returns(uint256)",
  "function maxWithdraw(address) view returns(uint256)",
  "function maxRedeem(address) view returns(uint256)",
  "function canReceiveAssets(address) view returns(bool)",
  "function canSendAssets(address) view returns(bool)",
  "function canReceiveShares(address) view returns(bool)",
  "function canSendShares(address) view returns(bool)",
]);
export type VaultBlock = { number: bigint; hash: Hex; timestamp: bigint };
export interface VaultReader {
  chainId(): Promise<number>;
  block(number?: bigint): Promise<VaultBlock>;
  read(
    address: Address,
    name: string,
    args: readonly unknown[],
    blockNumber: bigint,
  ): Promise<unknown>;
  morphoV2Capacity?(
    descriptor: VaultDescriptorV1,
    owner: Address,
    shares: bigint,
    block: VaultBlock,
  ): Promise<{
    depositAssets: bigint;
    withdrawAssets: bigint;
    redeemShares: bigint;
  }>;
}
export class ViemVaultReader implements VaultReader {
  constructor(private readonly client: PublicClient) {}
  chainId() {
    return this.client.getChainId();
  }
  async block(number?: bigint): Promise<VaultBlock> {
    const block = await this.client.getBlock(
      number === undefined ? { blockTag: "latest" } : { blockNumber: number },
    );
    if (block.number === null || block.hash === null)
      throw new Error("Unmined vault snapshot");
    return {
      number: block.number,
      hash: block.hash,
      timestamp: block.timestamp,
    };
  }
  async read(
    address: Address,
    name: string,
    args: readonly unknown[],
    blockNumber: bigint,
  ): Promise<unknown> {
    return this.client.readContract({
      address,
      abi: vaultReadAbi as Abi,
      functionName: name,
      args,
      blockNumber,
    });
  }
  async morphoV2Capacity(
    descriptor: VaultDescriptorV1,
    _owner: Address,
    shares: bigint,
    block: VaultBlock,
  ) {
    const handle = this.client
      .extend(morphoViemExtension())
      .morpho.vaultV2(descriptor.address as Address, descriptor.chainId);
    const { vault: data } = (
      await handle.getData({ blockNumber: block.number })
    ).accrueInterest(block.timestamp);
    const depositAssets = data.maxDeposit((1n << 256n) - 1n).value;
    const withdrawAssets = data.maxWithdraw(shares).value;
    const redeemShares =
      withdrawAssets >= data.toAssets(shares)
        ? shares
        : data.toShares(withdrawAssets, "Down");
    return { depositAssets, withdrawAssets, redeemShares };
  }
}
export type VaultSnapshotV1 = {
  vaultId: string;
  descriptorHash: string;
  chainId: number;
  owner: Address;
  blockNumber: string;
  blockHash: Hex;
  timestamp: string;
  assetDecimals: number;
  shareDecimals: number;
  shares: string;
  assets: string;
  depositCapacityAssets: string;
  withdrawableAssets: string;
  redeemableShares: string;
};
export type VaultActionV3 = {
  earnContractVersion: 3;
  action: "deposit" | "withdraw" | "redeem";
  descriptor: VaultDescriptorV1;
  owner: Address;
  snapshot: VaultSnapshotV1;
  deadline: string;
  calls: ExactCall[];
  assetsAtoms?: string;
  sharesAtoms?: string;
  minSharesAtoms?: string;
  maxSharesAtoms?: string;
  minAssetsAtoms?: string;
};
export type VaultPlanBase = {
  descriptor: VaultDescriptorV1;
  owner: Address;
  router: Address;
  slippageBps: number;
  deadline: string;
  zeroReset?: boolean;
};
export type VaultDepositInput = VaultPlanBase & { assetsAtoms: string; minSharesAtoms?: string };
export type VaultWithdrawInput = VaultPlanBase & {
  maxSharesAtoms?: string;
  minAssetsAtoms?: string;
  amount:
    { kind: "assets"; atoms: string } | { kind: "max"; sharesAtoms?: string };
};
export interface VaultAdapter {
  snapshot(
    descriptor: VaultDescriptorV1,
    owner: Address,
    router: Address,
    blockNumber?: bigint,
  ): Promise<VaultSnapshotV1>;
  planDeposit(input: VaultDepositInput): Promise<VaultActionV3>;
  planWithdraw(input: VaultWithdrawInput): Promise<VaultActionV3>;
}
export function uint(value: unknown, positive = false): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value))
    throw new Error("Invalid vault amount");
  const number = BigInt(value);
  if (number >= 1n << 256n || (positive && number === 0n))
    throw new Error("Invalid vault amount");
  return number;
}
export function readUint(value: unknown): bigint {
  if (typeof value !== "bigint" || value < 0n || value >= 1n << 256n)
    throw new Error("Invalid vault read amount");
  return value;
}
export function validatePlan(input: VaultPlanBase, snapshot: VaultSnapshotV1) {
  getAddress(input.owner);
  getAddress(input.router);
  if (/^0x0{40}$/i.test(input.owner) || /^0x0{40}$/i.test(input.router))
    throw new Error("Invalid vault recipient/router");
  if (
    !Number.isInteger(input.slippageBps) ||
    input.slippageBps < 0 ||
    input.slippageBps > 100
  )
    throw new Error("Invalid vault slippage bound");
  const deadline = uint(input.deadline, true),
    now = uint(snapshot.timestamp);
  if (deadline <= now || deadline > now + 3600n)
    throw new Error("Invalid vault deadline");
}
export async function readVaultSnapshot(
  reader: VaultReader,
  input: VaultDescriptorV1,
  owner: Address,
  router: Address,
  blockNumber?: bigint,
): Promise<VaultSnapshotV1> {
  const descriptor = vaultDescriptorSchema.parse(input);
  if ((await reader.chainId()) !== descriptor.chainId)
    throw new Error("Vault chain mismatch");
  const at = await reader.block(blockNumber);
  const address = descriptor.address as Address,
    asset = descriptor.asset.address as Address;
  const [actualAsset, decimals, assetDecimals, shares] = await Promise.all([
    reader.read(address, "asset", [], at.number),
    reader.read(address, "decimals", [], at.number),
    reader.read(asset, "decimals", [], at.number),
    reader.read(address, "balanceOf", [owner], at.number),
  ]);
  if (
    typeof actualAsset !== "string" ||
    actualAsset.toLowerCase() !== asset ||
    decimals !== descriptor.shareDecimals ||
    assetDecimals !== descriptor.asset.decimals
  ) {
    throw new Error("Vault underlying or decimals changed");
  }
  const owned = readUint(shares),
    assets = readUint(
      await reader.read(address, "previewRedeem", [owned], at.number),
    );
  let deposit: bigint, withdraw: bigint, redeem: bigint;
  if (descriptor.family === "morpho-v2") {
    if (!reader.morphoV2Capacity)
      throw new Error("Morpho V2 liquidity capacity unavailable");
    const capacity = await reader.morphoV2Capacity(
      descriptor,
      owner,
      owned,
      at,
    );
    deposit = readUint(capacity.depositAssets);
    withdraw = readUint(capacity.withdrawAssets);
    redeem = readUint(capacity.redeemShares);
    const [sendAssets, receiveShares, sendShares, receiveAssets] =
      await Promise.all([
        reader.read(address, "canSendAssets", [router], at.number),
        reader.read(address, "canReceiveShares", [owner], at.number),
        reader.read(address, "canSendShares", [owner], at.number),
        reader.read(address, "canReceiveAssets", [owner], at.number),
      ]);
    const canonical = await reader.block(at.number);
    if (canonical.number !== at.number || canonical.hash !== at.hash)
      throw new Error("Morpho V2 capacity block changed");
    if (sendAssets !== true || receiveShares !== true) deposit = 0n;
    if (sendShares !== true || receiveAssets !== true) {
      withdraw = 0n;
      redeem = 0n;
    }
  } else {
    [deposit, withdraw, redeem] = (
      await Promise.all([
        reader.read(address, "maxDeposit", [owner], at.number),
        reader.read(address, "maxWithdraw", [owner], at.number),
        reader.read(address, "maxRedeem", [owner], at.number),
      ])
    ).map(readUint) as [bigint, bigint, bigint];
  }
  if (withdraw > assets) withdraw = assets;
  if (redeem > owned) redeem = owned;
  return {
    vaultId: descriptor.vaultId,
    descriptorHash: descriptor.descriptorHash,
    chainId: descriptor.chainId,
    owner,
    blockNumber: at.number.toString(),
    blockHash: at.hash,
    timestamp: at.timestamp.toString(),
    assetDecimals: descriptor.asset.decimals,
    shareDecimals: descriptor.shareDecimals,
    shares: owned.toString(),
    assets: assets.toString(),
    depositCapacityAssets: deposit.toString(),
    withdrawableAssets: withdraw.toString(),
    redeemableShares: redeem.toString(),
  };
}
