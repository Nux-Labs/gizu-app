import { distributionDepositSnapshot } from "./depositDistribution";
import type { EarnChainId, VaultDescriptorV1, VaultRefV1 } from "@/domain/earn/vaults";

export function vaultDepositSnapshot(chainId: EarnChainId = 8453) {
  const base = distributionDepositSnapshot();
  const descriptor: VaultDescriptorV1 = {
    vaultId: `eip155:${chainId}:0x${"11".repeat(20)}`,
    chainId,
    address: `0x${"11".repeat(20)}`,
    family: "erc4626",
    asset: {
      address: `0x${"22".repeat(20)}`,
      symbol: "USDT",
      decimals: 6,
      assetId: "nep141:test-usdt.near",
    },
    shareDecimals: 6,
    executionPolicyId: "test-native-gas-v1",
    descriptorHash: `0x${"33".repeat(32)}`,
  };
  const vault: VaultRefV1 = {
    vaultId: descriptor.vaultId,
    descriptorHash: descriptor.descriptorHash,
    registryRevision: "1",
  };
  const deposits = base.review.deposits.map((d) => ({
    ...d,
    maximumFeeAtoms: "1000000000000000",
    withdrawalReserveAtoms: "1000000000000000",
    assetCostAtoms: "100000",
  }));
  const review = {
    ...base.review,
    deposits,
    deposit: {
      ...base.review.deposit,
      maximumFeeAtoms: "2000000000000000",
      withdrawalReserveAtoms: "2000000000000000",
      assetCostAtoms: "200000",
    },
  };
  return {
    ...base,
    version: 3,
    profileId: undefined,
    vault,
    descriptor,
    gasAsset: {
      symbol: chainId === 43114 ? "AVAX" : chainId === 143 ? "MON" : "ETH",
      decimals: 18,
    },
    destinations: base.destinations.map((d) => ({ ...d, chainId })),
    review,
  };
}

/** An early source fills gas only; later credit fills the same saved slot budget. */
export function gasVaultDepositSnapshot() {
  const raw = vaultDepositSnapshot(1);
  const reserve = "10000";
  const suballocation = (purpose: string) => ({
    purpose,
    distributionBudgetAtoms: raw.budgetAtoms,
    slotGasInputUsdcAtoms: reserve,
  });
  const original = raw.review.sources[0]!;
  const privateAllocations = original.allocations.map((a, slot) => {
    const input = slot === 0 ? 4300n : 5700n;
    return {
      ...a,
      inputAtoms: input.toString(),
      minimumOutputAtoms: "0",
      estimatedOutputAtoms: "0",
      sublegs: [
        {
          ...a,
          inputAtoms: input.toString(),
          minimumOutputAtoms: "1000000000000000",
          estimatedOutputAtoms: "1000000000000000",
          suballocation: suballocation("gas-reserve"),
        },
      ],
    };
  });
  const publicAllocations = original.allocations.map((a, slot) => {
    const before = slot === 0 ? 4300n : 5700n;
    const input = BigInt(a.inputAtoms) - before;
    const gas = BigInt(reserve) - before;
    return {
      ...a,
      inputAtoms: input.toString(),
      sublegs: [
        {
          ...a,
          inputAtoms: gas.toString(),
          minimumOutputAtoms: "1000000000000000",
          estimatedOutputAtoms: "1000000000000000",
          suballocation: suballocation("gas-reserve"),
        },
        {
          ...a,
          inputAtoms: (input - gas).toString(),
          suballocation: suballocation("vault-underlying"),
        },
      ],
    };
  });
  return {
    ...raw,
    review: {
      ...raw.review,
      gasReserve: {
        slotGasInputUsdcAtoms: reserve,
        gasAsset: {
          chainId: 1,
          address: `0x${"0".repeat(40)}`,
          assetId: "nep141:eth.omft.near",
          symbol: "ETH",
          decimals: 18,
          kind: "native",
          delivery: "direct-native",
          feeRoute: "gasReserve1",
        },
      },
      sources: [
        {
          ...original,
          kind: "private",
          operationId: "private_first",
          accountIndex: -1,
          address: "",
          budgetAtoms: "10000",
          amountAtoms: "10000",
          maximumFeeAtoms: "0",
          retainedAtoms: "0",
          minimumCreditAtoms: "10000",
          allocations: privateAllocations,
        },
        {
          ...original,
          budgetAtoms: "2990000",
          amountAtoms: "2970000",
          minimumCreditAtoms: "2960000",
          allocations: publicAllocations,
        },
      ],
    },
  };
}
