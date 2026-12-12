import { useState } from "react";
import { TextInput, View } from "react-native";
import { CircleCheck, ShieldCheck } from "lucide-react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { Notice } from "@/components/molecules/Notice";
import { Surface } from "@/components/molecules/Surface";
import { BottomSheet } from "@/components/molecules/BottomSheet";
import { StatGrid } from "@/components/molecules/StatGrid";
import { Screen } from "@/components/templates/Screen";
import {
  creatorFeeAtoms,
  copyValue,
  type CopyQuote,
  type StrategyCopy,
} from "@/domain/strategyDemo";
import { parseSwapAmount } from "@/domain/swap";
import { formatUsdc } from "@/domain/wallet/amounts";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import colors from "@/theme/colors.json";
import { Consent } from "./StrategiesScreen";
import { useStrategies, useStrategyAction } from "./useStrategies";
import { reportTime } from "./StrategyProfileScreen";

const usdc = (atoms: string | bigint) => `${formatUsdc(atoms.toString())} USDC`;
const input = "min-h-14 rounded-xl bg-well px-4 py-3 font-sans text-base text-text";
function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row flex-wrap justify-between gap-2">
      <Typography variant="caption">{label}</Typography>
      <Typography variant="rowTitle">{value}</Typography>
    </View>
  );
}
function FeeDetails({ copy }: { copy: StrategyCopy }) {
  const fee = creatorFeeAtoms(
    BigInt(copy.netRealizedAtoms),
    BigInt(copy.openLossAtoms),
    BigInt(copy.chargedProfitAtoms),
  );
  return (
    <View className="gap-4">
      <Fact label="Net realized result" value={usdc(copy.netRealizedAtoms)} />
      <Fact label="Remaining open losses" value={usdc(copy.openLossAtoms)} />
      <Fact
        label="Creator fee eligible now"
        value={copy.status === "stopped" ? "Future fees ended" : usdc(fee)}
      />
      <Fact label="Creator fees paid" value={usdc(copy.creatorPaidAtoms)} />
      <Fact label="Successful trade fees" value={usdc(copy.tradeFeesAtoms)} />
      <Typography variant="caption">
        10% of newly eligible cumulative net realized profit, paid weekly in USDC from realized
        proceeds. Earlier losses carry forward. Open losses reduce eligibility. Unrealized gains and
        profit already charged do not create another fee.
      </Typography>
      <Typography variant="micro">
        Uses your actual fills and attributable costs for this strategy. Deposits and withdrawals do
        not create profit or reset loss history. The accepted 10% rate stays locked for this copying
        relationship.
      </Typography>
      <Typography variant="section">How loss protection works</Typography>
      <Typography variant="caption">
        Example: $100 net realized profit with $120 remaining open losses means no creator fee. With
        $40 open losses and no earlier losses or previously charged profit, $60 is eligible and the
        fee is $6.
      </Typography>
      <Typography variant="micro">
        Gizu charges 0.05% once per successful copied trade: $0.50 per $1,000 traded. This cost is
        included before creator profit sharing. Failed or skipped trades incur no Gizu application
        fee; user-paid gas may still be a cost.
      </Typography>
    </View>
  );
}

export function StrategyCopyScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStackParamList, "StrategyCopy">) {
  const { owner, service, account } = useStrategies();
  const action = useStrategyAction();
  const id = Number(route.params.id);
  const profile = Number.isSafeInteger(id) && id > 0 ? service.publicDetail(id) : null;
  const [budget, setBudget] = useState("");
  const [slippage, setSlippage] = useState("0.5");
  const [manualSlippage, setManualSlippage] = useState("0.5");
  const [permission, setPermission] = useState(false);
  const [quote, setQuote] = useState<CopyQuote | null>(null);
  const [sheet, setSheet] = useState<"fees" | "stop" | "sell" | "manual" | null>(null);
  const copy = route.params.copyId
    ? account.copies.find((c) => c.id === route.params.copyId && c.strategyId === id)
    : account.copies.find((c) => c.strategyId === id && c.status === "active");
  if (!profile || (route.params.copyId && !copy))
    return (
      <Screen>
        <BackAction fallback="StrategyHub" />
        <Notice error message="This copy account isn’t available for this wallet." />
      </Screen>
    );
  const atoms = parseSwapAmount(budget.replace(",", "."));
  const slipNumber = Number(slippage.replace(",", "."));
  const slipBps = Math.round(slipNumber * 100);
  const canReview =
    profile.copyable &&
    permission &&
    atoms !== null &&
    atoms >= 10_000_000n &&
    atoms + 150_000n <= service.balance(owner, "personal") &&
    Number.isFinite(slipNumber) &&
    slipBps >= 10 &&
    slipBps <= 500;
  const pendingEvent =
    copy?.pendingTargetBps === undefined
      ? undefined
      : copy.events.find((e) => e.status === "failed");
  const latest = pendingEvent ?? copy?.events[0];
  const failed = copy?.status === "active" && pendingEvent !== undefined;
  const retained = copy?.positions.some((p) => p.symbol === "WETH");
  return (
    <Screen>
      <BackAction fallback="StrategyHub" />
      <View className="gap-1">
        <Typography variant="pageTitle">
          {copy
            ? copy.status === "active"
              ? "Your copy account"
              : "Copying stopped"
            : quote
              ? "Review copying"
              : "Copy strategy"}
        </Typography>
        <Typography variant="body">{profile.name}</Typography>
      </View>
      {!copy ? (
        quote ? (
          <>
            <Surface>
              <View className="gap-4 p-5">
                <Fact label="Strategy budget" value={usdc(quote.budgetAtoms)} />
                <Fact label="Recommended gas allowance" value={usdc(quote.gasAllowanceAtoms)} />
                <Fact label="Initial Gizu trade fee" value={usdc(quote.tradeFeeAtoms)} />
                <Fact label="Slippage limit" value={`${quote.slippageBps / 100}%`} />
                <Fact
                  label="Total Personal funding"
                  value={usdc(BigInt(quote.budgetAtoms) + BigInt(quote.gasAllowanceAtoms))}
                />
              </View>
            </Surface>
            <Typography variant="caption">
              10% of eligible net realized profit, settled weekly in USDC. Losses carry forward and
              remaining open losses reduce eligible profit. Unrealized gains are uncharged.
            </Typography>
            <Typography variant="caption">
              0.05% on successful copied trades. No trial, monthly price or additional subscription.
              Gas allowance is estimated execution cost plus headroom; unused allowance remains
              yours.
            </Typography>
            <Notice message="Create and fund a separate public copy account on Base. Limited permission allows strategy trades within your approved budget and slippage. It cannot draw from unrelated Personal funds. On-chain copy transactions are public." />
            <Typography variant="micro">
              Copy the current portfolio percentages first, then follow confirmed changes. Your own
              copied positions and executions will be visible to you. Stopping ends future
              automation and leaves positions open.
            </Typography>
            <Button
              label="Approve and start copying"
              onPress={() =>
                action.run(() => {
                  const started = service.confirmCopy(owner, quote.id);
                  navigation.setParams({ copyId: started.id });
                  setQuote(null);
                })
              }
            />
            <Button
              label="Edit budget and limits"
              variant="quiet"
              onPress={() => {
                setQuote(null);
                action.clear();
              }}
            />
          </>
        ) : (
          <>
            <Surface>
              <View className="gap-3 p-5">
                <ShieldCheck size={25} color={colors.accent} />
                <Typography variant="cardTitle">Your funds. Your limits.</Typography>
                <Typography variant="caption">
                  Start with the current allocation, then follow confirmed portfolio changes.
                  Copying continues without keeping Gizu open.
                </Typography>
              </View>
            </Surface>
            {!profile.copyable && (
              <Notice message="This strategy cannot be copied until every investment is available on Base." />
            )}
            <Typography variant="section">Allocate your budget</Typography>
            <TextInput
              accessibilityLabel="Copy budget in USDC"
              placeholder="Amount in USDC"
              placeholderTextColor={colors.fg["35"]}
              value={budget}
              onChangeText={setBudget}
              keyboardType="decimal-pad"
              className={input}
            />
            <Typography variant="micro">
              Personal available · {usdc(service.balance(owner, "personal"))}. Minimum budget 10
              USDC, plus 0.15 USDC gas allowance.
            </Typography>
            <Typography variant="rowTitle">Maximum slippage (%)</Typography>
            <TextInput
              accessibilityLabel="Maximum slippage percent"
              value={slippage}
              onChangeText={setSlippage}
              keyboardType="decimal-pad"
              maxLength={5}
              className={input}
            />
            <Typography variant="micro">
              Choose 0.1%–5%. An adjustment that cannot fill within your limit stays unfilled.
            </Typography>
            <Consent
              label="Allow limited trading from my copy account"
              checked={permission}
              onPress={() => setPermission((v) => !v)}
            >
              I allow strategy trades within this budget and slippage limit, and accept the 0.05%
              trade fee and 10% eligible realized-profit share.
            </Consent>
            <Button
              label="Review copying"
              disabled={!canReview}
              onPress={() =>
                action.run(() => {
                  if (atoms) setQuote(service.reviewCopy(owner, id, atoms, slipBps, permission));
                })
              }
            />
            <Typography variant="micro">
              No copy account is created until you approve the review.
            </Typography>
          </>
        )
      ) : (
        <>
          <Surface>
            <View className="gap-3 p-5">
              <View className="flex-row items-center gap-2">
                <CircleCheck
                  size={18}
                  color={copy.status === "active" ? colors.accent : colors.fg["45"]}
                />
                <Typography variant="rowTitle">
                  {copy.status === "active" ? "Copying active" : "Automation ended"} · Base
                </Typography>
              </View>
              <Typography variant="balance" className="!text-[38px]">
                {formatUsdc(copyValue(copy).toString())}
              </Typography>
              <Typography variant="micro">Your copied positions · USDC value</Typography>
            </View>
          </Surface>
          <StatGrid
            stats={[
              { label: "Allocated", value: usdc(copy.budgetAtoms) },
              { label: "Slippage", value: `${copy.slippageBps / 100}%` },
              { label: "Gas remaining", value: usdc(copy.gasRemainingAtoms) },
            ]}
          />
          <Typography variant="section">Your copied positions</Typography>
          {copy.positions.map((p) => (
            <Surface key={p.symbol}>
              <View className="flex-row items-center justify-between gap-3 p-4">
                <View className="gap-1">
                  <Typography variant="cardTitle">{p.symbol}</Typography>
                  <Typography variant="micro">Your position · Base</Typography>
                </View>
                <View className="items-end gap-1">
                  <Typography variant="rowTitle">{usdc(p.valueAtoms)}</Typography>
                  <Typography variant="micro">
                    {copyValue(copy) === 0n
                      ? 0
                      : Number((BigInt(p.valueAtoms) * 10_000n) / copyValue(copy)) / 100}
                    % of invested value
                  </Typography>
                </View>
              </View>
            </Surface>
          ))}
          {copy.positions.length === 0 && (
            <Typography variant="caption">
              Cash returned to Personal. This copy account has no positions.
            </Typography>
          )}
          {failed && (
            <>
              <Notice
                error
                message={latest?.reason ?? "The intended adjustment could not complete."}
              />
              <Typography variant="caption">Intended adjustment · {latest?.title}</Typography>
              <Button
                label="Retry adjustment"
                onPress={() =>
                  action.run(() => {
                    service.retryCopy(owner, copy.id);
                  })
                }
              />
              <Button
                label="Review manual adjustment"
                variant="secondary"
                onPress={() => {
                  setManualSlippage((copy.slippageBps / 100).toString());
                  action.clear();
                  setSheet("manual");
                }}
              />
            </>
          )}
          <Button label="Fee breakdown" variant="secondary" onPress={() => setSheet("fees")} />
          {copy.status === "active" ? (
            <>
              <Typography variant="micro">
                Confirmed changes execute independently of hourly P&amp;L reporting. Automation uses
                this account’s cash and required sale proceeds, within your limits.
              </Typography>
              <Button label="Stop copying" variant="destructive" onPress={() => setSheet("stop")} />
            </>
          ) : (
            <>
              <Typography variant="caption">
                Your positions stay open. Future creator fees have ended; you can choose when to
                sell.
              </Typography>
              {retained && (
                <Button
                  label="Sell retained positions"
                  variant="sell"
                  onPress={() => setSheet("sell")}
                />
              )}
              {!retained && (copy.positions.length > 0 || BigInt(copy.gasRemainingAtoms) > 0n) && (
                <Button
                  label="Withdraw cash to Personal"
                  onPress={() =>
                    action.run(() => {
                      service.withdrawCopy(owner, copy.id);
                    })
                  }
                />
              )}
            </>
          )}
          <Typography variant="section">Execution history</Typography>
          {copy.events.map((e) => (
            <View key={e.id} className="gap-1 rounded-2xl border border-glassBorder px-4 py-3">
              <Typography variant="rowTitle">{e.title}</Typography>
              <Typography variant="micro">
                {e.status === "settled" ? "Completed" : "Not completed"} · {reportTime(e.at)}
              </Typography>
            </View>
          ))}
          <BottomSheet
            visible={sheet === "fees"}
            onClose={() => setSheet(null)}
            title="Fees & earnings"
            closeLabel="Close fee breakdown"
          >
            <FeeDetails copy={copy} />
          </BottomSheet>
          <BottomSheet
            visible={sheet === "stop"}
            onClose={() => setSheet(null)}
            title="Stop copying?"
            closeLabel="Keep copying"
            footer={
              <Button
                label="Confirm stop"
                variant="destructive"
                onPress={() =>
                  action.run(() => {
                    service.stopCopy(owner, copy.id);
                    setSheet(null);
                  })
                }
              />
            }
          >
            <Typography variant="caption">
              Your positions stay open. Stop future automation and settle already eligible
              realized-profit fees. No future creator fee applies to later manual sales.
            </Typography>
          </BottomSheet>
          <BottomSheet
            visible={sheet === "sell"}
            onClose={() => setSheet(null)}
            title="Sell retained positions"
            closeLabel="Cancel manual sale"
            footer={
              <Button
                label="Confirm manual sale"
                variant="sell"
                onPress={() =>
                  action.run(() => {
                    service.sellCopy(owner, copy.id);
                    setSheet(null);
                  })
                }
              />
            }
          >
            <Typography variant="caption">
              Sell your remaining token position for USDC in this copy account. Estimated route
              cost: 0.05% of the sale. No creator profit fee applies after stopping.
            </Typography>
          </BottomSheet>
          <BottomSheet
            visible={sheet === "manual"}
            onClose={() => setSheet(null)}
            title="Review adjustment"
            closeLabel="Cancel adjustment"
            footer={
              <Button
                label="Confirm manual adjustment"
                onPress={() =>
                  action.run(() => {
                    service.retryCopy(
                      owner,
                      copy.id,
                      Math.round(Number(manualSlippage.replace(",", ".")) * 100),
                    );
                    setSheet(null);
                  })
                }
              />
            }
          >
            <Typography variant="caption">
              {latest?.title}. Check the previous attempt is settled or cancelled, then obtain a
              fresh quote. Your spending budget stays fixed. You can explicitly accept a new
              slippage limit below.
            </Typography>
            <TextInput
              accessibilityLabel="Manual adjustment slippage percent"
              value={manualSlippage}
              onChangeText={setManualSlippage}
              keyboardType="decimal-pad"
              maxLength={5}
              className={input}
            />
            <Typography variant="micro">
              Confirming accepts this slippage limit for future copying from this account. Choose
              0.1%–5%; fees and spending permission stay as accepted.
            </Typography>
          </BottomSheet>
        </>
      )}
      {!!action.error && <Notice error message={action.error} />}
    </Screen>
  );
}
