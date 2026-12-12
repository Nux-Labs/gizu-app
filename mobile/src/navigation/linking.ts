import { getStateFromPath, type LinkingOptions } from "@react-navigation/native";
import type { RootStackParamList } from "./types";
export function createLinking(signedIn: boolean): LinkingOptions<RootStackParamList> {
  return {
    prefixes: ["gizu://", "gizu-dev://"],
    config: {
      screens: {
        Welcome: "",
        VaultDetail: "vault/:id",
        OpportunityDetail: "opportunity/:id",
        VaultWithdraw: "opportunity/:opportunityId/withdraw",
        Activity: "activity",
        Earn: "earn",
        EarnInvestment: "earn/investment/:intentId",
        Notifications: "notifications",
        Strategies: "strategies/publish",
        StrategyDetail: "strategy/:id",
        StrategyCopy: "strategy/:id/copy",
        Main: {
          screens: {
            Home: "home",
            Vaults: "vaults",
            Exchange: "exchange",
            Settings: "settings",
            StrategyHub: "strategies",
          },
        },
      },
    },
    getStateFromPath(path, options) {
      // No protected destination or unknown input is retained while signed out.
      if (!signedIn) return { routes: [{ name: "Welcome" }] };
      return getStateFromPath(path, options);
    },
  };
}
