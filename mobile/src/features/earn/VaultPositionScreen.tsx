import { View } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Screen } from "@/components/templates/Screen";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { Surface } from "@/components/molecules/Surface";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import { earnProfiles } from "@/domain/earn/types";
import {
  portfolioAssetAmount,
  portfolioVaultPosition,
  vaultNames,
} from "@/domain/wallet/portfolioValue";
import { useMainnetWallet } from "@/features/wallet/MainnetWalletProvider";
import { VaultPositionSummary } from "@/features/wallet/VaultPositionCard";
import { WithdrawalStatusNotice } from "./WithdrawalStatusNotice";
import { useSharedWithdrawalState } from "./useVaultPosition";

/** Viewing an investment does not select or resume a withdrawal cycle. */
export function VaultPositionScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStackParamList, "VaultPosition">) {
  const { profileId, vault } = route.params;
  const profile = profileId ? earnProfiles[profileId] : vault?.descriptor;
  const portfolio = useMainnetWallet();
  const coverage = useSharedWithdrawalState();
  const position = profile
    ? portfolioVaultPosition(portfolio.snapshot, vault?.vault ?? profileId!)
    : null;
  const amount = position ? portfolioAssetAmount(position, true) : null;
  const canWithdraw = profileId
    ? coverage.canWithdraw(profileId)
    : vault
      ? coverage.registeredCanWithdraw(vault.vault, amount)
      : false;
  const pendingDeposit = vault ? coverage.registeredPendingDeposit(vault.vault) : undefined;
  const hasBalance = amount !== null && BigInt(amount) > 0n;
  const withdrawal = vault ? { vault } : { profileId: profileId! };
  return (
    <Screen>
      <BackAction fallback="Vaults" />
      <Typography variant="title">
        {profile ? (vault?.name ?? vaultNames[profileId!]) : "Vault unavailable"}
      </Typography>
      <Surface>
        <View className="gap-3 p-5">
          <Typography variant="heading">Your vault position</Typography>
          {position ? (
            <VaultPositionSummary position={position} loading={portfolio.loading} />
          ) : (
            <Typography>
              {portfolio.loading
                ? "Checking vault position…"
                : "Vault position unavailable. Refresh to check your balance."}
            </Typography>
          )}
        </View>
      </Surface>
      {vault && pendingDeposit && (
        <Button
          label="Continue saved deposit"
          variant="secondary"
          onPress={() =>
            navigation.navigate("EarnInvestment", { intentId: pendingDeposit.intentId, vault })
          }
        />
      )}
      <WithdrawalStatusNotice
        attention={
          profileId
            ? coverage.attentionFor(profileId)
            : vault
              ? coverage.registeredAttention(vault.vault)
              : null
        }
        onOpenWithdrawal={() => navigation.navigate("VaultWithdrawal", withdrawal)}
        canCheckPastReturn={profileId ? coverage.hasPastReturn(profileId) : false}
        onCheckPastReturn={() =>
          navigation.navigate(
            "VaultWithdrawal",
            profileId ? { profileId, historyOnly: true } : { ...withdrawal, historyOnly: true },
          )
        }
      />
      {position?.readOnly ? (
        <Typography>Recovered position · read-only</Typography>
      ) : (
        hasBalance && (
          <Typography>Your funds remain invested until you choose to withdraw.</Typography>
        )
      )}
      <Button
        label="Withdraw"
        disabled={!profile || !canWithdraw}
        onPress={() => navigation.navigate("VaultWithdrawal", withdrawal)}
      />
      <Button
        label="Refresh position"
        variant="quiet"
        disabled={portfolio.loading}
        onPress={() => void portfolio.refresh()}
      />
    </Screen>
  );
}
