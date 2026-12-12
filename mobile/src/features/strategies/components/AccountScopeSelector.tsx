import { View } from "react-native";
import { useSyncExternalStore } from "react";
import { Typography } from "@/components/atoms/Typography";
import { SegmentedControl } from "@/components/molecules/SegmentedControl";
import { demoModeEnabled } from "@/config/demo";
import { swapDemo } from "@/features/swap/demo/swapDemo";
import { demoStrategies } from "@/services/demo/strategies";
import { useOptionalMainnetWallet } from "@/features/wallet/MainnetWalletProvider";

function ScopeSelection() {
  useSyncExternalStore(demoStrategies.subscribe, demoStrategies.version);
  useSyncExternalStore(swapDemo.subscribe, swapDemo.version);
  const wallet = useOptionalMainnetWallet();
  const owner = wallet?.session.walletId ?? wallet?.session.address ?? swapDemo.owner();
  const account = demoStrategies.account(owner);
  if (!account.publisher) return null;
  return (
    <View className="gap-1">
      <SegmentedControl
        options={[
          { key: "personal", label: "Personal" },
          { key: "publisher", label: "Publisher" },
        ]}
        selected={swapDemo.scope()}
        onSelect={(scope) => swapDemo.selectScope(scope)}
      />
      <Typography variant="micro">
        {swapDemo.scope() === "publisher"
          ? "Publisher area · separate cash and investments"
          : "Personal area · excluded from publisher monitoring"}
      </Typography>
    </View>
  );
}
export function AccountScopeSelector() {
  return demoModeEnabled() ? <ScopeSelection /> : null;
}
