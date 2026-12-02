import { parseVaultRef, sameVaultRef, type VaultRefV1 } from "./vaults";

export type WithdrawalCapacity = {
  intentId: string;
  cycleIndex: number;
  investmentSlot?: number;
  assetsAtoms: string;
  afterReturnOperationId?: string;
};
export type WithdrawalPortion = WithdrawalCapacity & { amountAtoms: string; allShares: boolean };
export type WithdrawalSelection = {
  version: 1;
  walletId: string;
  profileId: "robinhood-usdg";
  requestId: string;
  amountAtoms: string;
  portions: WithdrawalPortion[];
};
export const withdrawalPortionKey = (
  row: Pick<WithdrawalCapacity, "intentId" | "investmentSlot">,
) => `${row.intentId}:${row.investmentSlot ?? "legacy"}`;
const atoms = (value: unknown): value is string =>
  typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) < 1n << 256n;
export function allocateWithdrawal(
  amountAtoms: string,
  positions: WithdrawalCapacity[],
): WithdrawalPortion[] {
  if (!atoms(amountAtoms) || BigInt(amountAtoms) <= 0n)
    throw new Error("Enter a positive withdrawal amount.");
  let remaining = BigInt(amountAtoms);
  const portions: WithdrawalPortion[] = [];
  for (const position of positions) {
    if (!atoms(position.assetsAtoms)) throw new Error("Withdrawal balances changed.");
    const available = BigInt(position.assetsAtoms);
    if (available === 0n || remaining === 0n) continue;
    const amount = remaining < available ? remaining : available;
    portions.push({ ...position, amountAtoms: amount.toString(), allShares: amount === available });
    remaining -= amount;
  }
  if (remaining !== 0n)
    throw new Error("The amount exceeds your current withdrawable vault balance.");
  return portions;
}
export function parseWithdrawalSelection(value: unknown, walletId: string): WithdrawalSelection {
  const r = value as WithdrawalSelection;
  if (
    !r ||
    r.version !== 1 ||
    r.walletId !== walletId ||
    r.profileId !== "robinhood-usdg" ||
    !/^[-a-zA-Z0-9_]{1,128}$/.test(r.requestId) ||
    !atoms(r.amountAtoms) ||
    BigInt(r.amountAtoms) === 0n ||
    !Array.isArray(r.portions) ||
    r.portions.length < 1 ||
    r.portions.length > 256
  )
    throw new Error("Saved withdrawal request is invalid.");
  validatePortions(r);
  return r;
}

function validatePortions(r: Pick<WithdrawalSelection, "portions" | "amountAtoms">) {
  const seen = new Set<string>();
  let total = 0n;
  for (const row of r.portions) {
    if (
      !row ||
      typeof row.intentId !== "string" ||
      !row.intentId ||
      row.intentId.length > 1024 ||
      !Number.isSafeInteger(row.cycleIndex) ||
      row.cycleIndex < 0 ||
      (row.investmentSlot !== undefined &&
        (!Number.isInteger(row.investmentSlot) ||
          row.investmentSlot < 0 ||
          row.investmentSlot > 4)) ||
      !atoms(row.assetsAtoms) ||
      !atoms(row.amountAtoms) ||
      BigInt(row.amountAtoms) === 0n ||
      BigInt(row.amountAtoms) > BigInt(row.assetsAtoms) ||
      row.allShares !== (row.amountAtoms === row.assetsAtoms) ||
      seen.has(withdrawalPortionKey(row))
    )
      throw new Error("Saved withdrawal portion is invalid.");
    if (
      row.afterReturnOperationId !== undefined &&
      !/^[-a-zA-Z0-9_]{1,128}$/.test(row.afterReturnOperationId)
    )
      throw new Error("Invalid past return reference.");
    seen.add(withdrawalPortionKey(row));
    total += BigInt(row.amountAtoms);
  }
  if (total !== BigInt(r.amountAtoms)) throw new Error("Saved withdrawal total changed.");
}

export type VaultWithdrawalCapacity = WithdrawalCapacity & {
  vault: VaultRefV1;
  walletGeneration: string;
  /** Fixed native-reported share capacity; UI data never authorizes signing. */
  capacitySharesAtoms: string;
};
export type WithdrawalSelectionV2 = {
  version: 2;
  walletId: string;
  walletGeneration: string;
  vault: VaultRefV1;
  asset: { address: string; decimals: number };
  shareDecimals: number;
  requestId: string;
  requestKind: "assets" | "max";
  amountAtoms: string;
  portions: (VaultWithdrawalCapacity & WithdrawalPortion)[];
};
type VaultWithdrawalInput = Omit<
  WithdrawalSelectionV2,
  "version" | "requestKind" | "amountAtoms" | "portions"
> & {
  amount: { kind: "assets"; atoms: string } | { kind: "max" };
};

/** Reuse the existing amount allocator, with native-bound vault isolation and
 * the current chronological cycle/slot order. A saved Max is a fixed selection. */
export function allocateVaultWithdrawal(
  input: VaultWithdrawalInput,
  balances: VaultWithdrawalCapacity[],
): WithdrawalSelectionV2 {
  const vault = parseVaultRef(input.vault);
  if (balances.length > 256 || balances.length === 0)
    throw new Error("No vault withdrawal capacity.");
  const seen = new Set<string>();
  for (const row of balances) {
    if (!sameVaultRef(parseVaultRef(row.vault), vault))
      throw new Error("Withdrawal belongs to a different vault.");
    if (row.walletGeneration !== input.walletGeneration)
      throw new Error("Withdrawal wallet generation changed.");
    if (
      !atoms(row.capacitySharesAtoms) ||
      BigInt(row.capacitySharesAtoms) === 0n ||
      seen.has(withdrawalPortionKey(row))
    )
      throw new Error("Invalid vault withdrawal capacity.");
    seen.add(withdrawalPortionKey(row));
  }
  const ordered = [...balances].sort(
    (a, b) => a.cycleIndex - b.cycleIndex || (a.investmentSlot ?? -1) - (b.investmentSlot ?? -1),
  );
  const total = ordered.reduce((sum, p) => {
    if (!atoms(p.assetsAtoms)) throw new Error("Invalid vault withdrawal capacity.");
    return sum + BigInt(p.assetsAtoms);
  }, 0n);
  const amountAtoms = input.amount.kind === "max" ? total.toString() : input.amount.atoms;
  const portions = allocateWithdrawal(amountAtoms, ordered).map((portion) => ({
    ...portion,
    vault: { ...vault },
    walletGeneration: input.walletGeneration,
    capacitySharesAtoms: ordered.find(
      (p) => withdrawalPortionKey(p) === withdrawalPortionKey(portion),
    )!.capacitySharesAtoms,
  }));
  const selection = {
    version: 2 as const,
    walletId: input.walletId,
    walletGeneration: input.walletGeneration,
    vault,
    asset: { ...input.asset },
    shareDecimals: input.shareDecimals,
    requestId: input.requestId,
    requestKind: input.amount.kind,
    amountAtoms,
    portions,
  };
  return parseVaultWithdrawalSelection(selection, input.walletId, vault);
}

export function parseVaultWithdrawalSelection(
  value: unknown,
  walletId: string,
  expectedVault: VaultRefV1,
): WithdrawalSelectionV2 {
  const r = value as WithdrawalSelectionV2;
  if (
    !r ||
    r.version !== 2 ||
    r.walletId !== walletId ||
    !walletId ||
    typeof r.walletGeneration !== "string" ||
    r.walletGeneration.length < 1 ||
    r.walletGeneration.length > 128 ||
    !sameVaultRef(parseVaultRef(r.vault), parseVaultRef(expectedVault)) ||
    !/^[-a-zA-Z0-9_]{1,128}$/.test(r.requestId) ||
    !["assets", "max"].includes(r.requestKind) ||
    !r.asset ||
    !/^0x[0-9a-f]{40}$/i.test(r.asset.address) ||
    /^0x0{40}$/i.test(r.asset.address) ||
    !Number.isInteger(r.asset.decimals) ||
    r.asset.decimals < 0 ||
    r.asset.decimals > 36 ||
    !Number.isInteger(r.shareDecimals) ||
    r.shareDecimals < 0 ||
    r.shareDecimals > 36 ||
    !atoms(r.amountAtoms) ||
    BigInt(r.amountAtoms) === 0n ||
    !Array.isArray(r.portions) ||
    r.portions.length < 1 ||
    r.portions.length > 256
  ) {
    throw new Error("Saved vault withdrawal request is invalid.");
  }
  validatePortions(r);
  for (const p of r.portions) {
    if (
      !sameVaultRef(parseVaultRef(p.vault), r.vault) ||
      p.walletGeneration !== r.walletGeneration ||
      !atoms(p.capacitySharesAtoms) ||
      BigInt(p.capacitySharesAtoms) === 0n ||
      (r.requestKind === "max" && !p.allShares)
    ) {
      throw new Error("Saved vault withdrawal binding changed.");
    }
  }
  return r;
}
