import type { AccountPage } from "@/features/account/pages";
import type { OperationKind } from "@/domain/transactions";
import type { NavigatorScreenParams } from "@react-navigation/native";
export type MainTabParamList = {
  Home: undefined;
  Vaults: undefined;
  Exchange: undefined;
  StrategyHub: undefined;
  Settings: undefined;
};
export type RootStackParamList = {
  Welcome: undefined;
  RequestAccess: undefined;
  Main: NavigatorScreenParams<MainTabParamList>;
  VaultDetail: { id: string };
  OpportunityDetail: { id: string };
  Activity: undefined;
  Earn: { opportunityId: string } | undefined;
  EarnInvestment: { intentId: string };
  VaultWithdraw: { opportunityId: string };
  Notifications: undefined;
  Strategies: undefined;
  StrategyDetail: { id: number };
  StrategyCopy: { id: number; copyId?: string };
  AccountPage: { page: AccountPage };
  Transaction: { kind?: OperationKind; vaultId?: string; resume?: boolean };
};
