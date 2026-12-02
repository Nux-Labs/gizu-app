import type { ReactNode } from "react";
import { useState } from "react";
import { TextInput, View } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "@/navigation/types";
import { BackAction } from "@/navigation/BackAction";
import { Screen } from "@/components/templates/Screen";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { Surface } from "@/components/molecules/Surface";
import { HoldingDetails } from "@/components/molecules/HoldingDetails";
import { formatUsdc, holdingAmount } from "@/domain/wallet/amounts";
import { portfolioVaultPosition, portfolioAssetAmount } from "@/domain/wallet/portfolioValue";
import { useMainnetWallet } from "@/features/wallet/MainnetWalletProvider";
import { PrivateBalanceRefresh } from "@/features/wallet/PrivateBalanceRefresh";
import { useEarn } from "./EarnProvider";
import { WithdrawalLadder } from "./WithdrawalLadder";
import { RobinhoodWithdrawalPanel } from "./RobinhoodWithdrawalPanel";
import { useRequestedWithdrawal } from "./useRequestedWithdrawal";
import colors from "@/theme/colors.json";

export function RequestedVaultWithdrawalScreen({
  navigation,
  route,
  renderSavedWithdrawal,
}: NativeStackScreenProps<RootStackParamList, "VaultWithdrawal"> & {
  renderSavedWithdrawal: () => ReactNode;
}) {
  const target = route.params.vault,
    symbol = target?.descriptor.asset.symbol ?? "USDG",
    decimals = target?.descriptor.asset.decimals ?? 6;
  const display = (atoms: string) => holdingAmount(atoms, decimals);
  const v = useRequestedWithdrawal(target),
    earn = useEarn(),
    portfolio = useMainnetWallet();
  const [childBusy, setChildBusy] = useState(false);
  const position = target ? null : portfolioVaultPosition(portfolio.snapshot, "robinhood-usdg");
  const invested = target
    ? v.loading || v.batch || v.message
      ? null
      : v.total
    : position
      ? portfolioAssetAmount(position, true)
      : null;
  if (v.legacyRecovery) return renderSavedWithdrawal();
  return (
    <Screen>
      <BackAction fallback="Vaults" />
      <Typography variant="title">Withdraw</Typography>
      <Typography variant="caption">{target?.name ?? "Steakhouse USDG"}</Typography>
      {(!target || !v.batch) && (
        <Surface>
          <View className="gap-3 p-5">
            <Typography variant="label11">Your vault position</Typography>
            <Typography variant="value" className="!text-[28px] !leading-9">
              {invested !== null
                ? `${display(invested)} ${symbol}`
                : v.message && target
                  ? "Unavailable"
                  : "Checking deposited amount…"}
            </Typography>
            <Typography variant="caption">
              Returns to your private USDC balance after fees.
            </Typography>
          </View>
        </Surface>
      )}
      {v.loading && (
        <Typography accessibilityLiveRegion="polite">
          Checking withdrawal amounts and saved progress…
        </Typography>
      )}
      {v.message !== "" && <Typography accessibilityRole="alert">{v.message}</Typography>}
      {!v.loading && v.complete ? (
        <>
          <Typography variant="heading">Requested withdrawal complete.</Typography>
          <WithdrawalLadder withdrawn quoteReady sent received paused={false} />
          <Typography>
            Proceeds received as private USDC. Remaining shares stay invested.
          </Typography>
          <Button label="Done" onPress={() => navigation.goBack()} />
        </>
      ) : !v.intent && !v.selection && !v.batch ? (
        <Surface>
          <View className="gap-3 p-5">
            <View className="flex-row items-center justify-between gap-3">
              <Typography variant="label11">Amount in {symbol}</Typography>
              <Button
                label="Max"
                variant="quiet"
                disabled={v.loading || earn.busy || v.total === "0"}
                onPress={v.selectMax}
              />
            </View>
            <TextInput
              accessibilityLabel={`${symbol} withdrawal amount`}
              value={v.amount}
              onChangeText={v.setAmount}
              editable={!v.loading && !earn.busy}
              keyboardType="decimal-pad"
              placeholder="0.00"
              placeholderTextColor={colors.fg[45]}
              className="min-h-16 rounded-2xl bg-well px-4 py-3 font-sans text-[28px] text-text"
              maxLength={38}
            />
            <Typography>
              Available: {display(v.total)} {symbol}
            </Typography>
            <Button
              label="Review withdrawal amount"
              disabled={v.loading || earn.busy || v.total === "0"}
              onPress={() => void v.review()}
            />
          </View>
        </Surface>
      ) : null}
      {target && v.batch && !v.complete && (
        <Surface>
          <View className="gap-3 p-5">
            <Typography variant="heading">Withdrawal review</Typography>
            <Typography>
              Requested: {display(v.batch.amount)} {symbol}
            </Typography>
            <Typography>
              Shares selected:{" "}
              {holdingAmount(v.batch.selectedShares, target.descriptor.shareDecimals)}
            </Typography>
            <Typography>
              Maximum asset fee: {display(v.batch.assetFee)} {symbol}
            </Typography>
            <Typography>
              Maximum network fee: {holdingAmount(v.batch.gasFee, v.batch.gasDecimals)}{" "}
              {v.batch.gasSymbol}
            </Typography>
            <Typography>
              Minimum private return: {formatUsdc(v.batch.minimumPrivateCredit)} USDC
            </Typography>
            {v.batch.recoveryRequired && (
              <Typography accessibilityRole="alert">
                This withdrawal needs recovery. Refresh to check the saved transactions.
              </Typography>
            )}
            {v.batch.phase === "review" && v.batch.expiresAtMs !== undefined && (
              <Typography variant="caption">
                Approval expires {new Date(v.batch.expiresAtMs).toLocaleString()}.
              </Typography>
            )}
            <WithdrawalLadder
              started={v.batch.phase !== "review"}
              withdrawn={v.batch.phase === "returning"}
              quoteReady={v.batch.phase === "returning"}
              sent={false}
              received={false}
              paused={v.batch.phase === "paused"}
            />
            {!v.batch.recoveryRequired && ["review", "paused"].includes(v.batch.phase) && (
              <Button
                label={
                  v.batch.phase === "review"
                    ? "Approve withdrawal and private return"
                    : "Resume withdrawal"
                }
                disabled={v.loading || earn.busy || Boolean(v.message)}
                onPress={() => void v.advance(v.batch!.phase === "review" ? "confirm" : "resume")}
              />
            )}
            {v.batch.phase === "review" && (
              <Button
                label="Choose a different amount"
                variant="quiet"
                disabled={v.loading || Boolean(v.message)}
                onPress={() => void v.advance("cancel")}
              />
            )}
          </View>
        </Surface>
      )}
      {v.selection && !v.complete && (
        <Typography>
          Requested: {formatUsdc(v.selection.amountAtoms)} USDG · {v.completed} of{" "}
          {v.selection.portions.length} portions complete
        </Typography>
      )}
      {!v.loading && v.intent && !v.complete && (
        <RobinhoodWithdrawalPanel
          key={`${v.selection?.requestId ?? "recovery"}:${v.intent.intentId}:${v.intent.investmentSlot ?? "legacy"}`}
          intent={v.intent}
          service={earn.robinhood}
          initialPlan={v.reviewedPlan}
          onBusyChange={setChildBusy}
          withdrawalStartsAfter={v.portion?.afterReturnOperationId}
          withdrawalOptions={
            v.selection && v.portion
              ? {
                  withdrawalRequestId: v.selection.requestId,
                  requestedWithdrawalAtoms: v.portion.amountAtoms,
                  ...(v.portion.allShares ? { withdrawAllShares: true as const } : {}),
                }
              : undefined
          }
          onWithdrawalComplete={v.finish}
        />
      )}
      {v.selection && !v.complete && (
        <Button
          label="Choose a different amount"
          variant="quiet"
          disabled={v.loading || earn.busy || childBusy}
          onPress={() => void v.chooseAnother()}
        />
      )}
      <PrivateBalanceRefresh
        onReadComplete={() => {
          if (!childBusy) void v.refresh();
        }}
      />
      <Button
        label="Refresh withdrawal"
        variant="quiet"
        disabled={v.loading || earn.busy || childBusy}
        onPress={() => void v.refresh()}
      />
      <HoldingDetails label="Withdrawal details" accessibilityLabel="About vault withdrawals">
        <Typography variant="caption">
          Your remaining shares stay invested. Withdrawal proceeds return to your private USDC
          balance in Account 2 after fees.
        </Typography>
        <Typography variant="caption">
          {target
            ? "Review the maximum fees and minimum private USDC return before approving."
            : "Enter the amount before network and private-return fees. Review shows estimated proceeds; the private return quotes its minimum after the vault receipt."}
        </Typography>
      </HoldingDetails>
    </Screen>
  );
}
