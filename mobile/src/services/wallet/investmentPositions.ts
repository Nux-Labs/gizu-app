import type { EarnOwner } from "@/domain/earn/types";
import type {
  EarnInvestmentPosition,
  EarnInvestmentPositionsService,
  RegisteredEarnInvestmentPosition,
} from "@/domain/earn/investmentPositions";
import { parseVaultDescriptor, parseVaultRef, vaultPositionKey } from "@/domain/earn/vaults";
import { getStoredEarnSigner } from "./nativeBridge";
import { completedExitsStore } from "@/storage/completedExits";

type Bridge = { listEarnInvestmentPositions?(walletId: string): Promise<unknown> };
function registered(value: unknown): boolean {
  const row = value as Record<string, unknown>;
  return (
    !!row &&
    (row.earnContractVersion === 3 || row.vault !== undefined || row.descriptor !== undefined)
  );
}
function parseRegistered(value: unknown, owner: EarnOwner): RegisteredEarnInvestmentPosition {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid registered vault activity.");
  const r = value as Record<string, unknown>;
  const vault = parseVaultRef(r.vault),
    descriptor = parseVaultDescriptor(r.descriptor);
  if (
    r.earnContractVersion !== 3 ||
    (r.walletId !== undefined && r.walletId !== owner.walletId) ||
    typeof r.walletGeneration !== "string" ||
    !r.walletGeneration ||
    r.walletGeneration.length > 128 ||
    typeof r.cycleIndex !== "number" ||
    !Number.isSafeInteger(r.cycleIndex) ||
    r.cycleIndex < 1 ||
    r.cycleIndex > 1000000 ||
    typeof r.investmentSlot !== "number" ||
    !Number.isInteger(r.investmentSlot) ||
    r.investmentSlot < 0 ||
    r.investmentSlot > 4 ||
    descriptor.vaultId !== vault.vaultId ||
    descriptor.descriptorHash !== vault.descriptorHash ||
    r.intentId !== `earn-v3:${r.walletGeneration}:${vault.vaultId}:${r.cycleIndex}` ||
    (r.profileId !== undefined && r.profileId !== vault.vaultId) ||
    !["invested", "redeemed", "returned", "pending"].includes(String(r.activity)) ||
    typeof r.recoveryRequired !== "boolean" ||
    (r.withdrawalComplete !== undefined && typeof r.withdrawalComplete !== "boolean") ||
    (r.withdrawalAttention !== undefined &&
      !["confirming", "unfinished", "returning", "checking", "refunded"].includes(
        String(r.withdrawalAttention),
      )) ||
    [r.lastReturnOperationId, r.lastWithdrawalRequestId].some(
      (id) => id !== undefined && (typeof id !== "string" || !/^[-a-zA-Z0-9_]{1,128}$/.test(id)),
    ) ||
    (r.completedWithdrawalRequestIds !== undefined &&
      (!Array.isArray(r.completedWithdrawalRequestIds) ||
        r.completedWithdrawalRequestIds.length > 256 ||
        r.completedWithdrawalRequestIds.some(
          (id) => typeof id !== "string" || !/^[-a-zA-Z0-9_]{1,128}$/.test(id),
        )))
  )
    throw new Error("Invalid registered vault activity.");
  return {
    earnContractVersion: 3,
    profileId: vault.vaultId,
    vault,
    descriptor,
    walletGeneration: r.walletGeneration,
    intentId: r.intentId as string,
    cycleIndex: r.cycleIndex,
    investmentSlot: r.investmentSlot,
    activity: r.activity as RegisteredEarnInvestmentPosition["activity"],
    recoveryRequired: r.recoveryRequired,
    ...(r.withdrawalComplete === true ? { withdrawalComplete: true } : {}),
    ...(r.withdrawalAttention
      ? {
          withdrawalAttention:
            r.withdrawalAttention as RegisteredEarnInvestmentPosition["withdrawalAttention"],
        }
      : {}),
    ...(typeof r.lastReturnOperationId === "string"
      ? { lastReturnOperationId: r.lastReturnOperationId }
      : {}),
    ...(typeof r.lastWithdrawalRequestId === "string"
      ? { lastWithdrawalRequestId: r.lastWithdrawalRequestId }
      : {}),
    ...(Array.isArray(r.completedWithdrawalRequestIds)
      ? { completedWithdrawalRequestIds: [...r.completedWithdrawalRequestIds] as string[] }
      : {}),
  };
}
export function createEarnInvestmentPositionsService(
  getBridge: () => Bridge | null = getStoredEarnSigner,
): EarnInvestmentPositionsService {
  async function read(owner: EarnOwner) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner.walletId))
      throw new Error("Verified source wallet required.");
    const bridge = getBridge();
    if (!bridge?.listEarnInvestmentPositions)
      throw new Error("Saved vault withdrawal activity requires the updated native build.");
    const result = await bridge.listEarnInvestmentPositions(owner.walletId);
    if (!Array.isArray(result) || result.length > 1280)
      throw new Error("Invalid saved vault activity.");
    return result;
  }
  return {
    async listRegistered(owner) {
      const seen = new Set<string>();
      return (await read(owner)).filter(registered).map((value) => {
        const row = parseRegistered(value, owner);
        const key = vaultPositionKey(
          row.vault,
          row.walletGeneration,
          row.cycleIndex,
          row.investmentSlot!,
        );
        if (seen.has(key)) throw new Error("Duplicate registered vault activity.");
        seen.add(key);
        return row;
      });
    },
    async list(owner: EarnOwner) {
      const result = await read(owner);
      const seen = new Set<string>();
      const positions = result
        .filter((value) => {
          if (!registered(value)) return true;
          parseRegistered(value, owner);
          return false;
        })
        .map((value): EarnInvestmentPosition => {
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("Invalid saved vault activity.");
          const row = value as Record<string, unknown>;
          if (
            (row.profileId !== "ethereum-usdc" && row.profileId !== "robinhood-usdg") ||
            typeof row.cycleIndex !== "number" ||
            !Number.isSafeInteger(row.cycleIndex) ||
            row.cycleIndex < 0 ||
            (row.investmentSlot !== undefined &&
              (typeof row.investmentSlot !== "number" ||
                !Number.isSafeInteger(row.investmentSlot) ||
                row.investmentSlot < 0 ||
                row.investmentSlot > 4)) ||
            !["invested", "redeemed", "returned", "pending"].includes(String(row.activity)) ||
            typeof row.recoveryRequired !== "boolean" ||
            (row.withdrawalComplete !== undefined && typeof row.withdrawalComplete !== "boolean") ||
            (row.lastReturnOperationId !== undefined &&
              (typeof row.lastReturnOperationId !== "string" ||
                !/^[-a-zA-Z0-9_]{1,128}$/.test(row.lastReturnOperationId))) ||
            (row.withdrawalAttention !== undefined &&
              !["confirming", "unfinished", "returning", "checking", "refunded"].includes(
                String(row.withdrawalAttention),
              ))
          )
            throw new Error("Invalid saved vault activity.");
          const expected =
            row.cycleIndex === 0
              ? `earn-v1:${owner.walletId.toLowerCase()}:${row.profileId}`
              : `earn-v2:${owner.walletId.toLowerCase()}:${row.profileId}:${row.cycleIndex}`;
          const key = `${expected}:${row.investmentSlot ?? "legacy"}`;
          if (row.intentId !== expected || seen.has(key))
            throw new Error("Saved vault activity identity changed.");
          seen.add(key);
          return {
            intentId: expected,
            cycleIndex: row.cycleIndex,
            profileId: row.profileId,
            ...(row.investmentSlot !== undefined
              ? { investmentSlot: row.investmentSlot as number }
              : {}),
            activity: row.activity as EarnInvestmentPosition["activity"],
            recoveryRequired: row.recoveryRequired,
            ...(row.withdrawalComplete === true ? { withdrawalComplete: true } : {}),
            ...(Array.isArray(row.completedWithdrawalRequestIds) &&
            row.completedWithdrawalRequestIds.length <= 256 &&
            row.completedWithdrawalRequestIds.every(
              (id: unknown) => typeof id === "string" && /^[-a-zA-Z0-9_]{1,128}$/.test(id),
            )
              ? { completedWithdrawalRequestIds: row.completedWithdrawalRequestIds as string[] }
              : {}),
            ...(typeof row.lastWithdrawalRequestId === "string" &&
            /^[-a-zA-Z0-9_]{1,128}$/.test(row.lastWithdrawalRequestId)
              ? { lastWithdrawalRequestId: row.lastWithdrawalRequestId }
              : {}),
            ...(typeof row.lastReturnOperationId === "string"
              ? { lastReturnOperationId: row.lastReturnOperationId }
              : {}),
            ...(row.withdrawalAttention === "confirming" ||
            row.withdrawalAttention === "unfinished" ||
            row.withdrawalAttention === "returning" ||
            row.withdrawalAttention === "checking" ||
            row.withdrawalAttention === "refunded"
              ? { withdrawalAttention: row.withdrawalAttention }
              : {}),
          };
        });
      return Promise.all(
        positions.map(async (row) => {
          if (
            !row.recoveryRequired &&
            row.activity === "redeemed" &&
            row.withdrawalAttention === "checking" &&
            row.lastReturnOperationId &&
            (await completedExitsStore.hasReturn(
              { ...row, walletId: owner.walletId },
              row.lastReturnOperationId,
            ))
          )
            return { ...row, activity: "returned" as const, withdrawalAttention: undefined };
          return row;
        }),
      );
    },
  };
}
