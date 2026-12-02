import { Image, TextInput, View } from "react-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Screen } from "@/components/templates/Screen";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { Spinner } from "@/components/atoms/Spinner";
import { ProgressLadder } from "@/components/molecules/ProgressLadder";
import { Surface } from "@/components/molecules/Surface";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import { earnProfiles, type EarnProfileId } from "@/domain/earn/types";
import type { DepositPhase } from "@/domain/earn/depositJourney";
import { formatUsdc, holdingAmount } from "@/domain/wallet/amounts";
import type { RegisteredEarnVault } from "@/domain/earn/vaults";
import { protocolLogo } from "@/features/opportunities/protocolLogos";
import { PrivateBalanceRefresh } from "@/features/wallet/PrivateBalanceRefresh";
import { depositPauseCopy, useDepositJourney } from "./useDepositJourney";
import colors from "@/theme/colors.json";
const stages = [
  ["funding", "Convert USDC to private balance"],
  ["credit", "Verify confidential credit"],
  ["payouts", "Hold 10% and route 90%"],
  ["deposit", "Deposit wallet 2 into the vault"],
] as const;
const phaseCopy: Partial<Record<DepositPhase, string>> = {
  preparing: "Preparing deposit review",
  authorizing: "Approve deposit on your device",
  funding: "Converting USDC to private balance",
  settlingCredit: "Verifying confidential credit",
  payouts: "Routing separate wallet payouts",
  depositing: "Depositing into the vault",
  paused: "Deposit paused",
  invested: "Invested",
};
const currentStage: Partial<Record<DepositPhase, (typeof stages)[number][0]>> = {
  funding: "funding",
  settlingCredit: "credit",
  payouts: "payouts",
  depositing: "deposit",
};
function shareAmount(atoms: string, decimals: number) {
  const p = atoms.padStart(decimals + 1, "0");
  if (!decimals) return p;
  const fraction = p.slice(-decimals).replace(/0+$/, "");
  return p.slice(0, -decimals) + (fraction ? "." + fraction : "");
}
export function DepositJourneyScreen({
  profileId,
  vault,
  savedJourneyId,
}: (
  { profileId: EarnProfileId; vault?: never } | { vault: RegisteredEarnVault; profileId?: never }
) & {
  savedJourneyId?: string;
}) {
  const target = vault ?? profileId!;
  const v = useDepositJourney(target, savedJourneyId),
    navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const row = v.snapshot,
    review = row?.review,
    profile = vault
      ? {
          vault: vault.descriptor.address,
          symbol: vault.descriptor.asset.symbol,
          decimals: vault.descriptor.asset.decimals,
        }
      : earnProfiles[profileId!],
    unsigned = v.editable,
    invested = row?.phase === "invested",
    paused = row?.phase === "paused";
  const holdMinimum =
    review?.sources
      .reduce((sum, s) => sum + BigInt(s.hold?.minimumOutputAtoms ?? "0"), 0n)
      .toString() ?? "0";
  const distribution = row?.distribution;
  const assetAmount = (atoms: string) =>
    profile.decimals === 6 ? formatUsdc(atoms) : holdingAmount(atoms, profile.decimals);
  const gas = row?.gasAsset ?? {
    symbol: profileId === "robinhood-usdg" ? "USDG" : "ETH",
    decimals: profileId === "robinhood-usdg" ? 6 : 18,
  };
  const gasFunding = review?.sources
    .flatMap((source) => source.allocations ?? [])
    .flatMap((allocation) => allocation.sublegs ?? [])
    .filter((child) => child.suballocation.purpose === "gas-reserve")
    .reduce(
      (sum, child) => ({
        input: sum.input + BigInt(child.inputAtoms),
        minimum: sum.minimum + BigInt(child.minimumOutputAtoms),
      }),
      { input: 0n, minimum: 0n },
    );
  const gasAmount = (atoms: string) =>
    gas.decimals === 6 ? formatUsdc(atoms) : holdingAmount(atoms, gas.decimals);
  return (
    <Screen refreshing={v.balanceRefreshing} onRefresh={() => void v.refreshBalance()}>
      <BackAction fallback="Vaults" />
      <View className="flex-row items-center gap-3">
        {(!vault || vault.descriptor.family !== "erc4626") && (
          <Image
            source={protocolLogo("Morpho")}
            accessibilityLabel="Morpho"
            className="h-10 w-10"
            resizeMode="contain"
          />
        )}
        <View className="flex-1 gap-1">
          <Typography variant="title">Deposit</Typography>
          <Typography variant="row">
            {vault?.name ?? (profileId === "robinhood-usdg" ? "Steakhouse USDG" : "Pendle USDC")}
          </Typography>
        </View>
      </View>
      {v.loading ? (
        <Typography accessibilityLiveRegion="polite">Checking deposit availability…</Typography>
      ) : !v.available && !row ? (
        <Typography accessibilityRole="alert">{depositPauseCopy.unsupportedCapability}</Typography>
      ) : null}
      {unsigned && (
        <Surface>
          <View className="gap-3 p-5">
            <Typography variant="label11">Amount in USDC</Typography>
            <TextInput
              accessibilityLabel="USDC deposit amount"
              value={v.amount}
              onChangeText={v.setAmount}
              editable={unsigned && !distribution}
              keyboardType="decimal-pad"
              placeholder="0.00"
              placeholderTextColor={colors.fg[45]}
              className="min-h-20 rounded-2xl bg-well px-4 py-3 font-sans text-[36px] text-text"
              maxLength={38}
            />
            <Typography variant="caption">
              {v.balance !== null
                ? `Available: ${v.balance} USDC`
                : "Your balance will be checked when you review this deposit."}
            </Typography>
            {v.balanceBreakdown && (
              <Typography variant="caption">
                Private {v.balanceBreakdown.privateBalance} USDC · Public{" "}
                {v.balanceBreakdown.publicBalance} USDC
              </Typography>
            )}
            <PrivateBalanceRefresh />
          </View>
        </Surface>
      )}
      {review && (row?.phase === "review" || (paused && v.details)) && (
        <Surface>
          <View className="gap-3 p-5">
            <Typography variant="heading">
              {paused ? "Remaining deposit limits" : "Review deposit"}
            </Typography>
            <Typography variant="value">
              Source budget: {formatUsdc(review.sourceBudgetAtoms)} USDC
            </Typography>
            {!distribution && (
              <Typography>
                At least {assetAmount(holdMinimum)} {profile.symbol} held
              </Typography>
            )}
            {distribution && (
              <Typography>Investment wallets: {distribution.weightsBps.length}</Typography>
            )}
            {review.gasReserve && gasFunding && (
              <Typography variant="caption">
                Automatic gas funding: {formatUsdc(gasFunding.input.toString())} USDC for at least{" "}
                {gasAmount(gasFunding.minimum.toString())} {review.gasReserve.gasAsset.symbol}
              </Typography>
            )}
            <Typography>
              At least {assetAmount(review.deposit.minimumAssetsAtoms)} {profile.symbol} invested
            </Typography>
            <Typography variant="caption">
              Vault gas cap: {gasAmount(review.deposit.maximumFeeAtoms)} {gas.symbol}
            </Typography>
            <Typography variant="caption">
              Withdrawal reserve: {gasAmount(review.deposit.withdrawalReserveAtoms)} {gas.symbol}
            </Typography>
            {v.details && (
              <Typography variant="caption">
                Minimum shares:{" "}
                {shareAmount(review.deposit.minimumSharesAtoms, review.deposit.shareDecimals)}
              </Typography>
            )}
            {v.details &&
              review.deposits?.map((deposit) => (
                <View key={deposit.slot} className="gap-1 rounded-xl bg-well p-3">
                  <Typography variant="row">
                    Wallet {deposit.slot + 1} · {distribution!.weightsBps[deposit.slot]! / 100}%
                  </Typography>
                  <Typography selectable variant="caption">
                    {deposit.recipient}
                  </Typography>
                  <Typography>
                    At least {assetAmount(deposit.minimumAssetsAtoms)} {profile.symbol} invested
                  </Typography>
                  <Typography variant="caption">
                    Gas cap: {gasAmount(deposit.maximumFeeAtoms)} {gas.symbol} · withdrawal reserve:{" "}
                    {gasAmount(deposit.withdrawalReserveAtoms)} {gas.symbol}
                  </Typography>
                </View>
              ))}
            <Typography variant="micro">
              Review and approve on your device · Fees and limits included
            </Typography>
          </View>
        </Surface>
      )}
      {row?.indicativeReview && !review && (row.phase === "preparing" || paused) && (
        <Surface>
          <View className="gap-3 p-5" accessibilityLiveRegion="polite">
            <Typography variant="heading">Preliminary deposit estimate</Typography>
            {!distribution && (
              <Typography>
                Estimated 10% held: {assetAmount(row.indicativeReview.holdEstimatedAtoms)}{" "}
                {profile.symbol}
              </Typography>
            )}
            <Typography>
              {distribution
                ? "Estimated investment before vault fees: "
                : "Estimated 90% before vault fees: "}
              {assetAmount(row.indicativeReview.investEstimatedAtoms)} {profile.symbol}
            </Typography>
            <Typography variant="caption">
              {row.phase === "preparing" || v.preparing
                ? "Calculating vault fees and the withdrawal reserve…"
                : "Review again for current vault fees and the withdrawal reserve."}
            </Typography>
            <Typography variant="micro">Estimate only · Final review before approval</Typography>
          </View>
        </Surface>
      )}
      {row && !unsigned && (
        <Surface>
          <View className="gap-4 p-5">
            {v.details && (
              <View className="flex-row flex-wrap items-center gap-2">
                <View className="rounded-full bg-neon-deep px-3 py-1.5">
                  <Typography variant="eyebrow" className="text-accent">
                    {invested ? "INVESTED" : paused ? "NEEDS ATTENTION" : "INVESTING"}
                  </Typography>
                </View>
                <View className="rounded-full border border-cardEdge bg-well px-3 py-1.5">
                  <Typography variant="eyebrow">
                    {distribution
                      ? `${profile.symbol} · ${distribution.weightsBps.length} investment wallets`
                      : `${profile.symbol} · 10 / 90`}
                  </Typography>
                </View>
              </View>
            )}
            <Typography variant="heading" accessibilityLiveRegion="polite">
              {v.authorizing
                ? "Approve deposit on your device"
                : invested
                  ? "Invested"
                  : paused
                    ? "Deposit paused"
                    : "Deposit in progress"}
            </Typography>
            {!paused && !invested && !v.authorizing && (
              <View className="flex-row items-center gap-3" accessibilityLiveRegion="polite">
                <Spinner size="sm" />
                <Typography variant="row" className="flex-1">
                  {phaseCopy[row.phase] ?? "Continuing your deposit"}
                </Typography>
              </View>
            )}
            {v.details && (
              <ProgressLadder
                steps={stages.map(([stage, legacyLabel]) => {
                  const label =
                    distribution && stage === "payouts"
                      ? "Route funds to investment wallets"
                      : distribution && stage === "deposit"
                        ? "Deposit every wallet into the vault"
                        : legacyLabel;
                  const done = row.completedSteps.includes(stage);
                  const active = !v.authorizing && !done && currentStage[row.phase] === stage;
                  return {
                    id: stage,
                    label,
                    state: done ? "complete" : active ? "active" : "pending",
                  };
                })}
              />
            )}
            {v.details &&
              row.investments?.map((investment) => (
                <View key={investment.slot} className="gap-1">
                  <Typography>
                    Wallet {investment.slot + 1}:{" "}
                    {investment.status === "invested"
                      ? "Invested"
                      : investment.status === "received"
                        ? "Funding verified"
                        : investment.status === "depositing"
                          ? "Depositing"
                          : investment.status === "paused"
                            ? "Needs attention"
                            : "Pending"}
                  </Typography>
                  {investment.status === "invested" && (
                    <Typography variant="caption">
                      {assetAmount(investment.depositedAtoms)} {profile.symbol} invested
                    </Typography>
                  )}
                  {investment.transactionHash && (
                    <Typography selectable variant="caption">
                      {investment.transactionHash}
                    </Typography>
                  )}
                </View>
              ))}
            <View className="gap-3 rounded-2xl bg-well p-4">
              <View className="flex-row items-center justify-between gap-3">
                <Typography variant="rowTitle">Steps verified</Typography>
                <Typography variant="rowValue">{row.completedSteps.length} / 4</Typography>
              </View>
              <View
                className="h-1.5 overflow-hidden rounded-full bg-glassSoft"
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel="Verified deposit steps"
                accessibilityValue={{ min: 0, max: 4, now: row.completedSteps.length }}
              >
                <View
                  className="h-full rounded-full bg-neon"
                  style={{ width: `${row.completedSteps.length * 25}%` }}
                />
              </View>
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Typography variant="caption">USDC budget</Typography>
                <Typography variant="rowValue">{formatUsdc(row.budgetAtoms)} USDC</Typography>
              </View>
            </View>
            {!paused && !invested && (
              <Typography variant="caption">
                Continues automatically within your approval limits. Keep Gizu open.
              </Typography>
            )}
            {invested && (
              <>
                {!distribution && (
                  <Typography>
                    {assetAmount(row.holdReceivedAtoms)} {profile.symbol} held
                  </Typography>
                )}
                <Typography>
                  {assetAmount(row.depositedAtoms)} {profile.symbol} invested
                </Typography>
                <Typography variant="caption">
                  Your funds stay invested until you withdraw.
                </Typography>
              </>
            )}
          </View>
        </Surface>
      )}
      {v.preparing && (
        <Typography accessibilityLiveRegion="polite">Preparing deposit review</Typography>
      )}
      {paused && !v.preparing && (
        <Typography accessibilityRole="alert">
          {row.pauseReason === "uneconomicAmount" && row.message
            ? row.message
            : depositPauseCopy[row.pauseReason ?? "recoveryRequired"]}
        </Typography>
      )}
      {v.message !== "" && <Typography accessibilityRole="alert">{v.message}</Typography>}
      {v.discoveryFailed && <Button label="Retry saved progress" onPress={v.retryDiscovery} />}
      {v.canChangeAmount && (
        <Button
          label="Change amount"
          variant="secondary"
          disabled={v.busy}
          onPress={() => void v.changeAmount()}
        />
      )}
      {row?.phase === "review" ? (
        <Button
          label="Confirm deposit"
          disabled={!v.canConfirm}
          loading={v.busy}
          onPress={() => void v.confirm()}
        />
      ) : unsigned ? (
        <Button
          label="Review deposit"
          disabled={!v.canReview}
          loading={v.busy}
          onPress={() => void v.review()}
        />
      ) : invested ? (
        <Button
          label="View investment"
          onPress={() =>
            navigation.navigate("VaultPosition", vault ? { vault } : { profileId: profileId! })
          }
        />
      ) : paused &&
        !["recoveryRequired", "unsupportedCapability"].includes(row.pauseReason ?? "") ? (
        <Button
          label="Review remaining steps"
          disabled={v.busy}
          loading={v.busy}
          onPress={() => void v.resume()}
        />
      ) : null}
      {row?.phase === "review" && !v.canConfirm && !v.busy && (
        <>
          <Typography accessibilityRole="alert">
            The review expired or the amount changed. Refresh the estimates before confirming.
          </Typography>
          <Button
            label="Refresh deposit review"
            variant="secondary"
            onPress={() => void v.review()}
          />
        </>
      )}
      {row && !unsigned && !invested && (
        <Button
          label="Check progress"
          variant="quiet"
          disabled={v.busy}
          onPress={() => void v.refresh()}
        />
      )}
      {row && !invested && !unsigned && (
        <Button label="Pause deposit" variant="secondary" onPress={v.cancel} />
      )}
      <Button
        label={v.details ? "Hide details" : "Details"}
        variant="quiet"
        onPress={() => v.setDetails(!v.details)}
      />
      {v.details && (
        <Surface>
          <View className="gap-3 p-5">
            <Typography variant="caption">
              {row && !distribution
                ? "Two fresh wallets are created for this investment. The 10/90 split applies to verified private credit after source fees."
                : "Your amount is distributed across fresh investment wallets. Each wallet invests after routing fees, gas and its withdrawal reserve."}
            </Typography>
            <Typography variant="caption">
              The withdrawal reserve stays in each investment wallet. It is not an already-paid fee.
            </Typography>
            <Typography variant="caption">
              One device approval authorizes the displayed limits for up to 15 minutes while the app
              stays open. Withdrawal needs a separate review.
            </Typography>
          </View>
        </Surface>
      )}
      {v.details && row && (
        <Surface>
          <View className="gap-2 p-5">
            {!review?.deposits?.length &&
              row.destinations.map((destination, slot) => (
                <View key={destination.address} className="gap-1">
                  <Typography variant="row">
                    Wallet {slot + 1} · {destination.role}
                  </Typography>
                  <Typography selectable variant="caption">
                    {destination.address}
                  </Typography>
                </View>
              ))}
            <Typography variant="caption">Vault contract</Typography>
            <Typography selectable variant="caption">
              {profile.vault}
            </Typography>
            {review?.fundingSources?.map((source) => (
              <View key={source.operationId} className="gap-1">
                <Typography variant="caption">
                  {source.sourceChainId === 143
                    ? "Monad"
                    : source.sourceChainId === 8453
                      ? "Base"
                      : "Arbitrum"}{" "}
                  funding
                </Typography>
                <Typography selectable variant="caption">
                  {source.address}
                </Typography>
                <Typography variant="caption">
                  Budget {formatUsdc(source.budgetAtoms)} USDC · gas cap{" "}
                  {formatUsdc(source.maximumFeeAtoms)} USDC · retained{" "}
                  {formatUsdc(source.retainedAtoms)} USDC
                </Typography>
              </View>
            ))}
            {review?.sources.map((source) => (
              <View key={source.operationId} className="gap-1">
                {source.kind === "private" ? (
                  <Typography variant="caption">
                    {review.version === 2 && source.operationId === review.combinedSourceId
                      ? "Combined private USDC"
                      : "Private USDC source"}{" "}
                    · {formatUsdc(source.budgetAtoms)} USDC
                  </Typography>
                ) : (
                  <>
                    <Typography selectable variant="caption">
                      {source.address}
                    </Typography>
                    <Typography variant="caption">
                      Budget {formatUsdc(source.budgetAtoms)} USDC · gas cap{" "}
                      {formatUsdc(source.maximumFeeAtoms)} USDC · retained{" "}
                      {formatUsdc(source.retainedAtoms)} USDC
                    </Typography>
                  </>
                )}
              </View>
            ))}
            {row.depositTransactionHash && (
              <Typography selectable variant="caption">
                {row.depositTransactionHash}
              </Typography>
            )}
            <Typography variant="caption">
              Public chains and routing providers can observe amounts and timing. Each destination
              uses its own transaction. Withdrawal and return need a separate review.
            </Typography>
          </View>
        </Surface>
      )}
    </Screen>
  );
}
