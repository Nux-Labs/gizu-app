import {
  allocateWithdrawal,
  allocateVaultWithdrawal,
  parseWithdrawalSelection,
  parseVaultWithdrawalSelection,
} from "@/domain/earn/withdrawalSelection";
import type { EarnChainId, VaultRefV1 } from "@/domain/earn/vaults";
const positions = [
  { intentId: "cycle_a", cycleIndex: 0, investmentSlot: 0, assetsAtoms: "600000" },
  { intentId: "cycle_a", cycleIndex: 0, investmentSlot: 1, assetsAtoms: "800000" },
];
test("a vault amount consumes only selected portions and leaves the remainder invested", () => {
  expect(allocateWithdrawal("1000000", positions)).toEqual([
    { ...positions[0], amountAtoms: "600000", allShares: true },
    { ...positions[1], amountAtoms: "400000", allShares: false },
  ]);
  expect(allocateWithdrawal("400000", positions)).toEqual([
    { ...positions[0], amountAtoms: "400000", allShares: false },
  ]);
  expect(() => allocateWithdrawal("1400001", positions)).toThrow(/exceeds/i);
  expect(() => allocateWithdrawal("0", positions)).toThrow();
});

describe.each([1, 143, 4663, 8453, 42161, 43114] as EarnChainId[])(
  "vault-bound withdrawal on %s",
  (chainId) => {
    const vault: VaultRefV1 = {
      vaultId: `eip155:${chainId}:0x${"11".repeat(20)}`,
      descriptorHash: `0x${"22".repeat(32)}`,
      registryRevision: "13",
    };
    const request = {
      walletId: "wallet",
      walletGeneration: "generation",
      vault,
      asset: { address: `0x${"33".repeat(20)}`, decimals: 6 },
      shareDecimals: 18,
      requestId: "withdraw_1",
    };
    const balances = positions.map((p) => ({
      ...p,
      vault,
      walletGeneration: "generation",
      capacitySharesAtoms: "1000000000000000000",
    }));
    test("reuses ordered partial allocation and leaves unselected shares invested", () => {
      const selected = allocateVaultWithdrawal(
        { ...request, amount: { kind: "assets", atoms: "1000000" } },
        [...balances].reverse(),
      );
      expect(
        selected.portions.map((p) => [p.intentId, p.investmentSlot, p.amountAtoms, p.allShares]),
      ).toEqual([
        ["cycle_a", 0, "600000", true],
        ["cycle_a", 1, "400000", false],
      ]);
      expect(parseVaultWithdrawalSelection(selected, "wallet", vault)).toEqual(selected);
    });
    test("Max fixes its portions rather than absorbing later balances", () => {
      const selected = allocateVaultWithdrawal({ ...request, amount: { kind: "max" } }, balances);
      expect(selected.amountAtoms).toBe("1400000");
      expect(selected.portions.map((p) => p.capacitySharesAtoms)).toEqual([
        "1000000000000000000",
        "1000000000000000000",
      ]);
      balances[0]!.assetsAtoms = "1600000";
      expect(selected.portions[0]!.assetsAtoms).toBe("600000");
      balances[0]!.assetsAtoms = "600000";
    });
    test("same-symbol second vault and restored generation cannot share a request", () => {
      const other = { ...vault, vaultId: `eip155:${chainId}:0x${"44".repeat(20)}` as const };
      expect(() =>
        allocateVaultWithdrawal({ ...request, amount: { kind: "max" } }, [
          { ...balances[0]!, vault: other },
        ]),
      ).toThrow(/vault/i);
      const selected = allocateVaultWithdrawal({ ...request, amount: { kind: "max" } }, balances);
      expect(() => parseVaultWithdrawalSelection(selected, "wallet", other)).toThrow(/vault/i);
      expect(() =>
        allocateVaultWithdrawal({ ...request, amount: { kind: "max" } }, [
          { ...balances[0]!, walletGeneration: "different" },
        ]),
      ).toThrow(/generation/i);
    });
  },
);
test("reopening restores an exact wallet-scoped request but rejects altered totals or duplicate portions", () => {
  const request = {
    version: 1,
    walletId: "wallet",
    profileId: "robinhood-usdg",
    requestId: "request_1",
    amountAtoms: "1000000",
    portions: allocateWithdrawal("1000000", positions),
  };
  expect(parseWithdrawalSelection(request, "wallet")).toEqual(request);
  expect(() => parseWithdrawalSelection(request, "other")).toThrow();
  expect(() => parseWithdrawalSelection({ ...request, amountAtoms: "999999" }, "wallet")).toThrow();
  expect(() =>
    parseWithdrawalSelection(
      { ...request, portions: [request.portions[0], request.portions[0]] },
      "wallet",
    ),
  ).toThrow();
});
