import { parseVaultWithdrawal, parseWithdrawalBalances } from "@/domain/earn/vaultWithdrawal";
import { vaultDepositSnapshot } from "../../support/vaultDeposit";

test("rejects a capacity from another vault", () => {
  const { vault } = vaultDepositSnapshot();
  expect(() =>
    parseWithdrawalBalances(
      {
        earnContractVersion: 3,
        vault,
        positions: [
          {
            vault: vaultDepositSnapshot(1).vault,
            assetsAtoms: "1",
            capacitySharesAtoms: "2",
            intentId: "intent",
            walletGeneration: "generation",
            cycleIndex: 1,
            investmentSlot: 0,
          },
        ],
      },
      vault,
    ),
  ).toThrow(/vault/i);
});

function review() {
  const { vault, descriptor, gasAsset } = vaultDepositSnapshot(43114);
  const target = {
    vault,
    descriptor: { ...descriptor, shareDecimals: 18, asset: { ...descriptor.asset, decimals: 8 } },
    name: "USDT",
  };
  const portion = {
    vault,
    cycleIndex: 1,
    investmentSlot: 0,
    intentId: "intent1",
    walletGeneration: "generation1",
    assetsAtoms: "200000000",
    capacitySharesAtoms: "6000000000000000000",
    amountAtoms: "100000000",
    selectedSharesAtoms: "3000000000000000000",
    minimumAssetsAtoms: "100000000",
    maximumAssetFeeAtoms: "2000000",
    maximumGasFeeAtoms: "1000000000000000",
    minimumPrivateCreditAtoms: "970000",
  };
  const snapshot = {
    version: 3,
    vault,
    descriptor: target.descriptor,
    gasAsset,
    walletId: "wallet",
    withdrawalId: "withdrawal_1",
    revision: 1,
    phase: "review",
    amountAtoms: portion.amountAtoms,
    minimumPrivateCreditAtoms: portion.minimumPrivateCreditAtoms,
    portions: [portion],
  };
  return { target, portion, snapshot };
}
test("preserves asset, share, gas, and Base-private amounts independently", () => {
  const { target, snapshot } = review();
  expect(parseVaultWithdrawal(snapshot, "wallet", target)).toMatchObject({
    amount: "100000000",
    selectedShares: "3000000000000000000",
    gasSymbol: "AVAX",
    gasDecimals: 18,
    gasFee: "1000000000000000",
    minimumPrivateCredit: "970000",
  });
});
test("rejects changed owner, duplicate slots, excessive shares, amount totals and unsupported phases", () => {
  const { target, portion, snapshot } = review();
  for (const change of [
    { walletId: "other" },
    { portions: [portion, portion] },
    { portions: [{ ...portion, selectedSharesAtoms: "6000000000000000001" }] },
    { amountAtoms: "100000001" },
    { minimumPrivateCreditAtoms: "970001" },
    { phase: "submitted" },
    { revision: 0 },
  ]) {
    expect(() => parseVaultWithdrawal({ ...snapshot, ...change }, "wallet", target)).toThrow();
  }
});
