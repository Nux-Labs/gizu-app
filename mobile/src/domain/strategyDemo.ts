export type AccountScope = "personal" | "publisher";
export type PerformanceWindow = "1d" | "3d" | "7d" | "30d";
export const performanceWindows: readonly PerformanceWindow[] = ["1d", "3d", "7d", "30d"];

/** The complete public contract deliberately has no investment fields. */
export type PublicStrategy = {
  id: number;
  name: string;
  author: string;
  avatar: string;
  description: string;
  startedAt: number;
  reportAt: number | null;
  coverageStart: number | null;
  returns: Record<PerformanceWindow, number | null>;
  series: Record<PerformanceWindow, number[]>;
  copyable: boolean;
  coverage: string;
  proofStatus: "pending";
  calculationVersion: string;
  commitment: string;
  followers: number;
  likes: number;
};
export type CopyQuote = {
  id: string;
  strategyId: number;
  budgetAtoms: string;
  gasAllowanceAtoms: string;
  tradeFeeAtoms: string;
  slippageBps: number;
  expiresAt: number;
};
export type CopyPosition = { symbol: "WETH" | "USDC"; valueAtoms: string };
export type CopyEvent = {
  id: string;
  at: number;
  status: "settled" | "failed";
  title: string;
  reason?: string;
};
export type StrategyCopy = {
  id: string;
  strategyId: number;
  status: "active" | "stopped";
  budgetAtoms: string;
  gasRemainingAtoms: string;
  slippageBps: number;
  targetBps: number;
  pendingTargetBps?: number;
  creatorBps: number;
  positions: CopyPosition[];
  events: CopyEvent[];
  netRealizedAtoms: string;
  openLossAtoms: string;
  chargedProfitAtoms: string;
  creatorPaidAtoms: string;
  tradeFeesAtoms: string;
};
export type StrategyAccount = {
  publisher: { id: number; name: string; activatedAt: number } | null;
  following: number[];
  liked: number[];
  copies: StrategyCopy[];
};
export type PerformanceEvent = {
  id: string;
  strategyId: number;
  name: string;
  at: number;
  text: string;
};

export function creatorFeeAtoms(realized: bigint, openLoss: bigint, charged: bigint): bigint {
  const eligible = realized - (openLoss > 0n ? openLoss : 0n) - charged;
  return eligible > 0n ? eligible / 10n : 0n;
}
export function percentText(bps: number | null): string {
  return bps === null ? "—" : `${bps > 0 ? "+" : ""}${(bps / 100).toFixed(2)}%`;
}
export function copyValue(copy: StrategyCopy): bigint {
  return copy.positions.reduce((sum, p) => sum + BigInt(p.valueAtoms), 0n);
}
export function avatarColors(identity: string): [string, string] {
  const hex = identity.toLowerCase().replace(/^0x/, "").padEnd(12, "0");
  const hue = (offset: number) => parseInt(hex.slice(offset, offset + 3), 16) % 360;
  const first = hue(0);
  const second = (first + 40 + (hue(3) % 120)) % 360;
  return [`hsl(${first}, 70%, 55%)`, `hsl(${second}, 70%, 45%)`];
}
