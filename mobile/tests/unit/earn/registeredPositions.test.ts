import { createEarnInvestmentPositionsService } from "@/services/wallet/investmentPositions";
import { vaultDepositSnapshot } from "../../support/vaultDeposit";

test("mixed native inventory keeps legacy readers working and exposes registered vault identity separately", async () => {
  const raw = vaultDepositSnapshot();
  const row = {
    earnContractVersion: 3,
    vault: raw.vault,
    descriptor: raw.descriptor,
    walletGeneration: "generation",
    intentId: `earn-v3:generation:${raw.vault.vaultId}:5`,
    cycleIndex: 5,
    investmentSlot: 0,
    activity: "invested",
    recoveryRequired: false,
  };
  const service = createEarnInvestmentPositionsService(() => ({
    listEarnInvestmentPositions: async () => [row],
  }));
  expect(await service.list({ walletId: raw.walletId })).toEqual([]);
  expect((await service.listRegistered!({ walletId: raw.walletId }))[0]).toMatchObject({
    vault: raw.vault,
    walletGeneration: "generation",
    cycleIndex: 5,
  });
});
