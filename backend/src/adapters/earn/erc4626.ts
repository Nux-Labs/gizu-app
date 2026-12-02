import { encodeFunctionData, parseAbi, type Address } from "viem";
import type { VaultDescriptorV1 } from "../../domain/earn-vaults.ts";
import { approvalCalls } from "./execution-policy.ts";
import {
  readVaultSnapshot,
  readUint,
  uint,
  validatePlan,
  type VaultActionV3,
  type VaultAdapter,
  type VaultDepositInput,
  type VaultReader,
  type VaultWithdrawInput,
} from "./vault-adapter.ts";
import { ceilDiv } from "./policy.ts";

/** Published ERC4626 Alliance router functions, not direct unbounded vault calls.
 * Qualification must establish runtime provenance and router→vault allowance. */
export const guardedVaultRouterAbi = parseAbi([
  "function depositToVault(address vault,address to,uint256 amount,uint256 minSharesOut) payable returns(uint256)",
  "function withdraw(address vault,address to,uint256 amount,uint256 maxSharesOut) payable returns(uint256)",
  "function redeem(address vault,address to,uint256 shares,uint256 minAmountOut) payable returns(uint256)",
]);
export class Erc4626VaultAdapter implements VaultAdapter {
  constructor(
    protected readonly reader: VaultReader,
    private readonly verifyRouterAllowance = false,
  ) {}
  snapshot(
    descriptor: VaultDescriptorV1,
    owner: Address,
    router: Address,
    blockNumber?: bigint,
  ) {
    return readVaultSnapshot(
      this.reader,
      descriptor,
      owner,
      router,
      blockNumber,
    );
  }
  async planDeposit(input: VaultDepositInput): Promise<VaultActionV3> {
    const amount = uint(input.assetsAtoms, true),
      snapshot = await this.snapshot(
        input.descriptor,
        input.owner,
        input.router,
      );
    validatePlan(input, snapshot);
    if (amount > uint(snapshot.depositCapacityAssets))
      throw new Error("Vault deposit capacity exceeded");
    const preview = readUint(
      await this.reader.read(
        input.descriptor.address as Address,
        "previewDeposit",
        [amount],
        BigInt(snapshot.blockNumber),
      ),
    );
    let minimum = (preview * BigInt(10000 - input.slippageBps)) / 10000n;
    if (input.minSharesAtoms !== undefined) {
      const approved = uint(input.minSharesAtoms, true);
      if (approved > preview)
        throw Error("Approved deposit minimum exceeds preview");
      if (approved > minimum) minimum = approved;
    }
    if (minimum === 0n) throw new Error("Vault deposit below share precision");
    if (this.verifyRouterAllowance) {
      const vaultAllowance = readUint(
        await this.reader.read(
          input.descriptor.asset.address as Address,
          "allowance",
          [input.router, input.descriptor.address],
          BigInt(snapshot.blockNumber),
        ),
      );
      if (vaultAllowance < amount)
        throw Error("Qualified router allowance insufficient for vault");
    }
    const allowance = readUint(
      await this.reader.read(
        input.descriptor.asset.address as Address,
        "allowance",
        [input.owner, input.router],
        BigInt(snapshot.blockNumber),
      ),
    );
    return {
      earnContractVersion: 3,
      action: "deposit",
      descriptor: input.descriptor,
      owner: input.owner,
      snapshot,
      deadline: input.deadline,
      assetsAtoms: amount.toString(),
      minSharesAtoms: minimum.toString(),
      calls: [
        ...approvalCalls(
          input.descriptor.asset.address as Address,
          input.router,
          amount,
          allowance,
          input.zeroReset ?? false,
        ),
        {
          to: input.router,
          value: 0n,
          data: encodeFunctionData({
            abi: guardedVaultRouterAbi,
            functionName: "depositToVault",
            args: [
              input.descriptor.address as Address,
              input.owner,
              amount,
              minimum,
            ],
          }),
        },
      ],
    };
  }
  async planWithdraw(input: VaultWithdrawInput): Promise<VaultActionV3> {
    const snapshot = await this.snapshot(
      input.descriptor,
      input.owner,
      input.router,
    );
    validatePlan(input, snapshot);
    const address = input.descriptor.address as Address;
    if (input.amount.kind === "max") {
      const shares = uint(
        input.amount.sharesAtoms ?? snapshot.redeemableShares,
        true,
      );
      if (shares > uint(snapshot.redeemableShares))
        throw new Error("Saved redemption exceeds current capacity");
      const preview = readUint(
        await this.reader.read(
          address,
          "previewRedeem",
          [shares],
          BigInt(snapshot.blockNumber),
        ),
      );
      let minimum = (preview * BigInt(10000 - input.slippageBps)) / 10000n;
      if (input.minAssetsAtoms !== undefined) {
        const approved = uint(input.minAssetsAtoms, true);
        if (approved > preview)
          throw Error("Approved redemption minimum exceeds preview");
        if (approved > minimum) minimum = approved;
      }
      if (minimum === 0n || preview > uint(snapshot.withdrawableAssets))
        throw new Error("Vault redemption capacity unavailable");
      const allowance = readUint(
        await this.reader.read(
          address,
          "allowance",
          [input.owner, input.router],
          BigInt(snapshot.blockNumber),
        ),
      );
      return {
        earnContractVersion: 3,
        action: "redeem",
        descriptor: input.descriptor,
        owner: input.owner,
        snapshot,
        deadline: input.deadline,
        sharesAtoms: shares.toString(),
        minAssetsAtoms: minimum.toString(),
        calls: [
          ...approvalCalls(
            address,
            input.router,
            shares,
            allowance,
            input.zeroReset ?? false,
          ),
          {
            to: input.router,
            value: 0n,
            data: encodeFunctionData({
              abi: guardedVaultRouterAbi,
              functionName: "redeem",
              args: [address, input.owner, shares, minimum],
            }),
          },
        ],
      };
    }
    const assets = uint(input.amount.atoms, true);
    if (assets > uint(snapshot.withdrawableAssets))
      throw new Error("Vault withdrawal capacity exceeded");
    const preview = readUint(
      await this.reader.read(
        address,
        "previewWithdraw",
        [assets],
        BigInt(snapshot.blockNumber),
      ),
    );
    let maximum = ceilDiv(preview * BigInt(10000 + input.slippageBps), 10000n);
    if (maximum > uint(snapshot.shares)) maximum = uint(snapshot.shares);
    if (input.maxSharesAtoms !== undefined) {
      const approved = uint(input.maxSharesAtoms, true);
      if (approved < maximum) maximum = approved;
    }
    if (preview === 0n || preview > maximum)
      throw new Error("Vault withdrawal share capacity exceeded");
    const allowance = readUint(
      await this.reader.read(
        address,
        "allowance",
        [input.owner, input.router],
        BigInt(snapshot.blockNumber),
      ),
    );
    return {
      earnContractVersion: 3,
      action: "withdraw",
      descriptor: input.descriptor,
      owner: input.owner,
      snapshot,
      deadline: input.deadline,
      assetsAtoms: assets.toString(),
      maxSharesAtoms: maximum.toString(),
      calls: [
        ...approvalCalls(
          address,
          input.router,
          maximum,
          allowance,
          input.zeroReset ?? false,
        ),
        {
          to: input.router,
          value: 0n,
          data: encodeFunctionData({
            abi: guardedVaultRouterAbi,
            functionName: "withdraw",
            args: [address, input.owner, assets, maximum],
          }),
        },
      ],
    };
  }
}
