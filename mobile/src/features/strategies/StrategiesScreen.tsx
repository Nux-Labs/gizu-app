import { useEffect, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { Check, ShieldCheck } from "lucide-react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { Notice } from "@/components/molecules/Notice";
import { Surface } from "@/components/molecules/Surface";
import { Screen } from "@/components/templates/Screen";
import { formatUsdc } from "@/domain/wallet/amounts";
import { parseSwapAmount } from "@/domain/swap";
import { swapDemo } from "@/features/swap/demo/swapDemo";
import { useOptionalMainnetWallet } from "@/features/wallet/MainnetWalletProvider";
import { PortfolioHoldingsSection } from "@/features/wallet/PortfolioHoldingsSection";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import colors from "@/theme/colors.json";
import { useStrategies, useStrategyAction } from "./useStrategies";

export function Consent({
  checked,
  onPress,
  label,
  children,
}: {
  checked: boolean;
  onPress: () => void;
  label: string;
  children: string;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked }}
      onPress={onPress}
      className="min-h-12 flex-row items-start gap-3 py-2"
    >
      <View
        className={`mt-0.5 h-5 w-5 items-center justify-center rounded-md border ${checked ? "border-accent bg-accent/15" : "border-glassBorder"}`}
      >
        {checked && <Check size={15} color={colors.accent} />}
      </View>
      <Typography variant="caption" className="flex-1">
        {children}
      </Typography>
    </Pressable>
  );
}
const input = "min-h-14 rounded-xl bg-well px-4 py-3 font-sans text-base text-text";
export function StrategiesScreen({
  navigation,
}: NativeStackScreenProps<RootStackParamList, "Strategies">) {
  const { owner, account, service } = useStrategies();
  const action = useStrategyAction();
  const wallet = useOptionalMainnetWallet();
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [amount, setAmount] = useState("");
  const [funding, setFunding] = useState<"fund" | "withdraw">("fund");
  const publisher = account.publisher;
  useEffect(() => {
    if (publisher) swapDemo.selectScope("publisher");
  }, [publisher]);
  const atoms = parseSwapAmount(amount.replace(",", "."));
  const available = service.balance(owner, funding === "fund" ? "personal" : "publisher");
  return (
    <Screen>
      <BackAction fallback="StrategyHub" />
      <View className="gap-1">
        <Typography variant="pageTitle">
          {publisher ? publisher.name : "Publish your strategy"}
        </Typography>
        <Typography variant="body">
          {publisher
            ? "Your Publisher area"
            : "Let your performance speak. Keep your investments private."}
        </Typography>
      </View>
      {!publisher ? (
        <>
          <Surface>
            <View className="gap-3 p-5">
              <ShieldCheck size={25} color={colors.accent} />
              <Typography variant="cardTitle">Separate by design</Typography>
              <Typography variant="caption">
                Your Publisher area has its own cash and investment accounts. Your Personal area
                continues as usual.
              </Typography>
            </View>
          </Surface>
          <Typography variant="section">Before you start</Typography>
          <Typography variant="caption">
            Gizu monitors public investment accounts in your Publisher area to calculate performance
            and enable copying. Public viewers see your P&amp;L; your investment details stay
            private.
          </Typography>
          <Typography variant="caption">
            Copiers see their own copied positions and can learn the strategy. Personal investments,
            private-cash balances and spending keys are outside this monitoring. Public-chain
            activity may still allow inference.
          </Typography>
          <TextInput
            accessibilityLabel="Strategy name"
            placeholder="Strategy name"
            placeholderTextColor={colors.fg["35"]}
            value={name}
            onChangeText={setName}
            maxLength={48}
            className={input}
          />
          <Consent
            checked={consent}
            onPress={() => setConsent((v) => !v)}
            label="I agree to Publisher monitoring"
          >
            I understand the monitoring scope and agree to enable my separate Publisher area.
          </Consent>
          <Button
            label="Enable Publisher area"
            disabled={!consent || !name.trim()}
            onPress={() =>
              action.run(() => {
                service.activatePublisher(owner, name, consent);
                swapDemo.selectScope("publisher");
              })
            }
          />
          <Typography variant="micro">
            Following is free. Earn 10% of copiers’ newly eligible net realized profit, settled
            weekly in USDC. No monthly subscription.
          </Typography>
        </>
      ) : (
        <>
          <Surface>
            <View className="gap-3 p-5">
              <Typography variant="label11">Publisher cash</Typography>
              <Typography variant="balance" className="!text-[38px]">
                {formatUsdc(service.balance(owner, "publisher").toString())}
              </Typography>
              <Typography variant="caption">
                {formatUsdc(service.balance(owner, "publisher").toString())} USDC available
              </Typography>
              <Typography variant="micro">Building your record</Typography>
              <Typography variant="micro">
                Your start date is {new Date(publisher.activatedAt).toLocaleDateString()}.
                Performance windows appear as reporting history becomes available.
              </Typography>
            </View>
          </Surface>
          <View className="flex-row gap-2">
            <View className="flex-1">
              <Button
                label="Add funds"
                variant={funding === "fund" ? "secondary" : "quiet"}
                onPress={() => {
                  setFunding("fund");
                  setAmount("");
                }}
              />
            </View>
            <View className="flex-1">
              <Button
                label="Return to Personal"
                variant={funding === "withdraw" ? "secondary" : "quiet"}
                onPress={() => {
                  setFunding("withdraw");
                  setAmount("");
                }}
              />
            </View>
          </View>
          <Typography variant="micro">
            {funding === "fund" ? "Personal" : "Publisher"} available ·{" "}
            {formatUsdc(available.toString())} USDC
          </Typography>
          <TextInput
            accessibilityLabel="Publisher funding amount in USDC"
            placeholder="Amount in USDC"
            placeholderTextColor={colors.fg["35"]}
            keyboardType="decimal-pad"
            value={amount}
            onChangeText={setAmount}
            className={input}
          />
          <Button
            label={funding === "fund" ? "Fund Publisher area" : "Withdraw to Personal"}
            disabled={atoms === null || atoms <= 0n || atoms > available}
            variant="secondary"
            onPress={() =>
              action.run(() => {
                if (!atoms) return;
                if (funding === "fund") service.fundPublisher(owner, atoms);
                else service.withdrawPublisher(owner, atoms);
                setAmount("");
              })
            }
          />
          <Button
            label="Invest in Publisher area"
            onPress={() => {
              swapDemo.selectScope("publisher");
              navigation.navigate("Main", { screen: "Exchange" });
            }}
          />
          <Button
            label="Explore vaults as publisher"
            variant="secondary"
            onPress={() => {
              swapDemo.selectScope("publisher");
              navigation.navigate("Main", { screen: "Vaults" });
            }}
          />
          {wallet && wallet.snapshot?.block === "demo-publisher" && (
            <PortfolioHoldingsSection
              emptyContent={
                <Typography variant="caption">
                  Your Publisher area starts empty. Fund it, then use Swap or Earn to invest.
                </Typography>
              }
              onReviewSale={() => navigation.navigate("Main", { screen: "Exchange" })}
              onWithdraw={(opportunityId) =>
                navigation.navigate("VaultWithdraw", { opportunityId })
              }
            />
          )}
          <Button
            label="View public profile"
            variant="quiet"
            onPress={() => navigation.navigate("StrategyDetail", { id: publisher.id })}
          />
          <Typography variant="micro">
            Only registered public investments enter performance reporting. Purchases, sales and
            vault withdrawals use Publisher cash. Private cash and Personal investments remain
            outside monitoring.
          </Typography>
        </>
      )}
      {!!action.error && <Notice error message={action.error} />}
    </Screen>
  );
}
