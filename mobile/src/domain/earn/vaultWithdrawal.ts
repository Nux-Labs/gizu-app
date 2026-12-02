import {
  parseVaultRef,
  sameVaultRef,
  parseVaultDescriptor,
  type RegisteredEarnVault,
  type VaultRefV1,
} from "./vaults";

function requireField(test: unknown): asserts test {
  if (!test) throw new Error("Invalid native vault withdrawal details.");
}
function object(value: unknown) {
  requireField(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function atoms(value: unknown, positive = false) {
  requireField(
    typeof value === "string" &&
      /^(0|[1-9][0-9]{0,77})$/.test(value) &&
      BigInt(value) < 2n ** 256n &&
      (!positive || value !== "0"),
  );
  return value;
}
function portions(value: unknown, vault: VaultRefV1) {
  requireField(Array.isArray(value) && value.length <= 256);
  const keys = new Set<string>();
  let generation: string | undefined;
  return value.map((v: unknown) => {
    const row = object(v);
    requireField(
      sameVaultRef(parseVaultRef(row.vault), vault) &&
        typeof row.intentId === "string" &&
        row.intentId.length > 0 &&
        row.intentId.length <= 1024 &&
        typeof row.walletGeneration === "string" &&
        row.walletGeneration.length > 0 &&
        row.walletGeneration.length <= 128 &&
        (!generation || row.walletGeneration === generation) &&
        Number.isSafeInteger(row.cycleIndex) &&
        Number(row.cycleIndex) >= 0 &&
        (row.investmentSlot === undefined ||
          (Number.isSafeInteger(row.investmentSlot) &&
            Number(row.investmentSlot) >= 0 &&
            Number(row.investmentSlot) <= 4)),
    );
    generation = row.walletGeneration;
    const key = JSON.stringify([row.walletGeneration, row.cycleIndex, row.investmentSlot]);
    requireField(!keys.has(key));
    keys.add(key);
    return {
      row,
      assets: atoms(row.assetsAtoms, true),
      shares: atoms(row.capacitySharesAtoms, true),
    };
  });
}
export function parseWithdrawalBalances(value: unknown, vault: VaultRefV1) {
  const data = object(value);
  requireField(data.earnContractVersion === 3 && sameVaultRef(parseVaultRef(data.vault), vault));
  return atoms(
    portions(data.positions, vault)
      .reduce((total, p) => total + BigInt(p.assets), 0n)
      .toString(),
  );
}

const phases = ["review", "withdrawing", "returning", "paused", "cancelled", "completed"] as const;
export function parseVaultWithdrawal(
  value: unknown,
  walletId: string,
  target: RegisteredEarnVault,
  id?: string,
) {
  const data = object(value),
    descriptor = parseVaultDescriptor(data.descriptor),
    gas = object(data.gasAsset);
  requireField(
    data.version === 3 &&
      data.walletId === walletId &&
      sameVaultRef(parseVaultRef(data.vault), target.vault) &&
      JSON.stringify(descriptor) === JSON.stringify(parseVaultDescriptor(target.descriptor)) &&
      descriptor.descriptorHash === target.vault.descriptorHash &&
      descriptor.vaultId === target.vault.vaultId,
  );
  requireField(
    typeof data.withdrawalId === "string" &&
      /^[\w-]{1,128}$/.test(data.withdrawalId) &&
      (!id || data.withdrawalId === id) &&
      typeof data.revision === "number" &&
      Number.isSafeInteger(data.revision) &&
      data.revision >= 1 &&
      phases.some((p) => p === data.phase),
  );
  requireField(
    typeof gas.symbol === "string" &&
      /^[A-Za-z0-9]{1,16}$/.test(gas.symbol) &&
      typeof gas.decimals === "number" &&
      Number.isInteger(gas.decimals) &&
      gas.decimals >= 0 &&
      gas.decimals <= 36,
  );
  const parts = portions(data.portions, target.vault).map(({ row, assets, shares }) => {
    const amount = atoms(row.amountAtoms, true),
      selected = atoms(row.selectedSharesAtoms, true),
      minimum = atoms(row.minimumAssetsAtoms, true),
      fee = atoms(row.maximumAssetFeeAtoms),
      gasFee = atoms(row.maximumGasFeeAtoms),
      credit = atoms(row.minimumPrivateCreditAtoms, true);
    requireField(
      BigInt(amount) <= BigInt(assets) &&
        BigInt(selected) <= BigInt(shares) &&
        (amount !== assets || selected === shares) &&
        BigInt(minimum) >= BigInt(amount) &&
        BigInt(fee) < BigInt(minimum),
    );
    return {
      intentId: row.intentId,
      walletGeneration: row.walletGeneration,
      cycleIndex: row.cycleIndex,
      slot: row.investmentSlot,
      assets,
      shares,
      minimum,
      amount,
      selected,
      fee,
      gasFee,
      credit,
    };
  });
  const sum = (key: "amount" | "credit" | "gasFee" | "fee" | "selected") =>
    parts.reduce((a, p) => a + BigInt(p[key]), 0n).toString();
  requireField(
    sum("amount") === atoms(data.amountAtoms, true) &&
      sum("credit") === atoms(data.minimumPrivateCreditAtoms, true),
  );
  requireField(
    data.expiresAtMs === undefined ||
      (typeof data.expiresAtMs === "number" &&
        Number.isSafeInteger(data.expiresAtMs) &&
        data.expiresAtMs > 0),
  );
  return {
    expiresAtMs: data.expiresAtMs as number | undefined,
    recoveryRequired: data.phase === "paused" && data.pauseReason === "recoveryRequired",
    id: data.withdrawalId,
    revision: data.revision,
    phase: data.phase as (typeof phases)[number],
    amount: data.amountAtoms as string,
    minimumPrivateCredit: data.minimumPrivateCreditAtoms as string,
    gasSymbol: gas.symbol,
    gasDecimals: gas.decimals,
    gasFee: sum("gasFee"),
    assetFee: sum("fee"),
    selectedShares: sum("selected"),
    parts,
  };
}
export type VaultWithdrawalSnapshot = ReturnType<typeof parseVaultWithdrawal>;
export type WithdrawalAmount = { kind: "max" } | { kind: "assets"; atoms: string };
