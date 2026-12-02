import { getStoredEarnVaultWithdrawalSigner } from "@/services/wallet/nativeBridge";
import {
  parseWithdrawalBalances,
  parseVaultWithdrawal,
  type VaultWithdrawalSnapshot,
  type WithdrawalAmount,
} from "@/domain/earn/vaultWithdrawal";
import {
  earnVaultPolicySupports,
  parseVaultDescriptor,
  parseVaultRef,
  type RegisteredEarnVault,
} from "@/domain/earn/vaults";

export function vaultWithdrawalService(wallet: string, target: RegisteredEarnVault) {
  const ref = parseVaultRef(target.vault),
    descriptor = parseVaultDescriptor(target.descriptor);
  if (ref.vaultId !== descriptor.vaultId || ref.descriptorHash !== descriptor.descriptorHash)
    throw new Error("The vault identity changed.");
  const native = getStoredEarnVaultWithdrawalSigner();
  if (!native || !wallet)
    throw new Error("Registered vault withdrawals require the updated native app.");
  async function qualified() {
    const caps = await native!.capabilities(),
      d = target.descriptor;
    if (
      caps.contractVersion !== 1 ||
      caps.available !== true ||
      !earnVaultPolicySupports(caps, d, ["withdraw", "redeem", "private-return", "gas-bootstrap"])
    )
      throw new Error("Withdrawal is unavailable for this vault.");
  }
  return {
    revoke: native.revoke,
    async pending() {
      const raw = await native.find(wallet, target.vault.vaultId);
      return raw === null ? null : parseVaultWithdrawal(raw, wallet, target);
    },
    async balances() {
      await qualified();
      return parseWithdrawalBalances(await native.balances(wallet, target.vault), target.vault);
    },
    async prepare(amount: WithdrawalAmount) {
      await qualified();
      const row = parseVaultWithdrawal(
        await native.prepare(wallet, { earnContractVersion: 3, vault: target.vault, amount }),
        wallet,
        target,
      );
      if (amount.kind === "assets" && row.amount !== amount.atoms)
        throw new Error("Native withdrawal amount changed.");
      return row;
    },
    async action(
      action: "confirm" | "resume" | "cancel" | "status",
      current: VaultWithdrawalSnapshot,
    ) {
      const raw =
        action === "status"
          ? await native.status(wallet, current.id)
          : await native[action](wallet, current.id, current.revision);
      const row = parseVaultWithdrawal(raw, wallet, target, current.id);
      if (
        row.revision < current.revision ||
        JSON.stringify(row.parts) !== JSON.stringify(current.parts) ||
        row.expiresAtMs !== current.expiresAtMs ||
        row.gasSymbol !== current.gasSymbol ||
        row.gasDecimals !== current.gasDecimals
      )
        throw new Error("Native withdrawal review changed.");
      return row;
    },
  };
}
