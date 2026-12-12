import { EarnInvestmentScreen } from "@/features/earn/EarnInvestmentScreen";
import { UnavailableScreen } from "./UnavailableScreen";
import { AccountPageScreen } from "@/features/account/AccountPageScreen";
import { NotificationsScreen } from "@/features/notifications/NotificationsScreen";
import { TransactionScreen } from "@/features/transactions/TransactionScreen";
import { RequestAccessScreen } from "@/features/access/RequestAccessScreen";
import { VaultDetailScreen } from "@/features/investments/VaultDetailScreen";
import { ActivityScreen } from "@/features/investments/ActivityScreen";
import { OpportunityDetailScreen } from "@/features/opportunities/OpportunityDetailScreen";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { useSession } from "@/application/SessionProvider";
import { WelcomeScreen } from "@/features/access/WelcomeScreen";
import { MainTabs } from "./MainTabs";
import { EarnScreen } from "@/features/earn/EarnScreen";
import { VaultWithdrawScreen } from "@/features/earn/VaultWithdrawScreen";
import type { RootStackParamList } from "./types";
import { Platform } from "react-native";
import { durations } from "@/theme/motion";
import { demoModeEnabled } from "@/config/demo";
import { StrategiesScreen } from "@/features/strategies/StrategiesScreen";
import { StrategyProfileScreen } from "@/features/strategies/StrategyProfileScreen";
import { StrategyCopyScreen } from "@/features/strategies/StrategyCopyScreen";

// Modals rise as a sheet on both platforms; iOS keeps its native card sheet.
const modal = {
  presentation: "modal",
  animation: Platform.OS === "ios" ? "default" : "slide_from_bottom",
} as const;
const Stack = createNativeStackNavigator<RootStackParamList>();
export function RootNavigator() {
  const { session } = useSession();
  const native = session?.kind === "testnet" || session?.kind === "mainnet";
  return (
    <Stack.Navigator
      initialRouteName={session ? "Main" : "Welcome"}
      // Pushed screens slide in over a parallax-shifted parent (the iOS card motion,
      // emulated on Android) while ScreenReveal lifts the new content into place.
      // Native gestures, swipe-back and reduced motion keep working.
      screenOptions={{
        headerShown: false,
        animation: "ios_from_right",
        animationDuration: durations.screen,
        fullScreenGestureEnabled: true,
      }}
    >
      {session ? (
        <Stack.Group navigationKey={session.kind + ":" + session.accountId}>
          <Stack.Screen name="AccountPage" component={AccountPageScreen} />
          <Stack.Screen
            name="Strategies"
            component={demoModeEnabled() ? StrategiesScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="StrategyDetail"
            component={demoModeEnabled() ? StrategyProfileScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="StrategyCopy"
            component={demoModeEnabled() ? StrategyCopyScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="Earn"
            component={native && session.chainId === 143 ? EarnScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="EarnInvestment"
            component={native && session.chainId === 143 ? EarnInvestmentScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="VaultWithdraw"
            component={native && session.chainId === 143 ? VaultWithdrawScreen : UnavailableScreen}
          />
          <Stack.Screen
            name="Notifications"
            component={NotificationsScreen}
            options={{ animation: "fade_from_bottom" }}
          />
          <Stack.Screen name="Transaction" component={TransactionScreen} options={modal} />
          <Stack.Screen
            name="VaultDetail"
            component={native ? UnavailableScreen : VaultDetailScreen}
            options={{ title: "Vault details" }}
          />
          <Stack.Screen
            name="OpportunityDetail"
            component={OpportunityDetailScreen}
            options={{ title: "Vault details" }}
          />
          <Stack.Screen
            name="Activity"
            component={ActivityScreen}
            options={{ title: "Activity" }}
          />
          <Stack.Screen
            name="Main"
            component={MainTabs}
            options={{ headerShown: false, animation: "fade" }}
          />
        </Stack.Group>
      ) : (
        <Stack.Group navigationKey="guest">
          <Stack.Screen name="Welcome" component={WelcomeScreen} options={{ title: "Gizu" }} />
          <Stack.Screen name="RequestAccess" component={RequestAccessScreen} options={modal} />
        </Stack.Group>
      )}
    </Stack.Navigator>
  );
}
