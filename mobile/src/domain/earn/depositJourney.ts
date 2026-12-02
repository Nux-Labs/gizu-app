import { earnProfiles, type EarnDestination, type EarnOwner, type EarnProfileId } from "./types";
import { distributionAmounts, parseEarnDistribution, type EarnDistribution } from "./distribution";
import { fundingSourceIdentity, isFundingChain } from "@/domain/wallet/fundingNetworks";
import type { FundingChainId } from "@/domain/wallet/storedSigner";
import {
  parseVaultDescriptor,
  parseVaultRef,
  type EarnDepositTarget,
  type VaultDescriptorV1,
  type VaultId,
  type VaultRefV1,
} from "./vaults";

export type DepositPhase =
  | "draft"
  | "preparing"
  | "review"
  | "authorizing"
  | "funding"
  | "settlingCredit"
  | "payouts"
  | "depositing"
  | "paused"
  | "invested";
export type DepositStage = "funding" | "credit" | "payouts" | "deposit";
export type DepositPauseCode =
  | "quoteUnavailable"
  | "previewUnavailable"
  | "providerUnavailable"
  | "sponsorshipUnavailable"
  | "insufficientFunds"
  | "uneconomicAmount"
  | "termsChanged"
  | "approvalExpired"
  | "settlementPending"
  | "submissionUnknown"
  | "recoveryRequired"
  | "savedDepositOpen"
  | "unsupportedCapability"
  | "cancelled";
export type DepositLegReview = {
  recipient: string;
  inputAtoms: string;
  estimatedOutputAtoms: string;
  minimumOutputAtoms: string;
  providerFeeBps: number;
  sublegs?: DepositPayoutSubleg[];
};
export type DepositPayoutSubleg = Omit<DepositLegReview, "sublegs"> & {
  suballocation: {
    purpose: "gas-reserve" | "vault-underlying";
    distributionBudgetAtoms: string;
    slotGasInputUsdcAtoms: string;
  };
};
export type DepositGasReserve = {
  slotGasInputUsdcAtoms: string;
  gasAsset: {
    chainId: number;
    address: string;
    assetId: string;
    symbol: string;
    decimals: number;
    kind: "native" | "erc20";
    delivery: "direct-native" | "erc20-transfer";
    feeRoute: string;
  };
};
export type DepositSourceReview = {
  kind?: "public" | "private";
  operationId: string;
  accountIndex: number;
  address: string;
  budgetAtoms: string;
  amountAtoms: string;
  maximumFeeAtoms: string;
  retainedAtoms: string;
  minimumCreditAtoms: string;
  hold?: DepositLegReview;
  invest?: DepositLegReview;
  allocations?: DepositLegReview[];
};
export type DepositWalletReview = {
  slot: number;
  recipient: string;
  estimatedAssetsAtoms: string;
  minimumAssetsAtoms: string;
  minimumSharesAtoms: string;
  shareDecimals: number;
  maximumFeeAtoms: string;
  withdrawalReserveAtoms: string;
  assetCostAtoms?: string;
};
export type DepositReview = {
  gasReserve?: DepositGasReserve;
  version?: 2;
  combinedSourceId?: string;
  fundedBudgetMinimumAtoms?: string;
  approvedExistingPrivateAtoms?: string;
  fundingSources?: (DepositSourceReview & { sourceChainId: FundingChainId; token: string })[];
  policyVersion: string;
  quotedAtMs: number;
  expiresAtMs: number;
  sourceBudgetAtoms: string;
  sources: DepositSourceReview[];
  deposits?: DepositWalletReview[];
  deposit: {
    estimatedAssetsAtoms: string;
    minimumAssetsAtoms: string;
    minimumSharesAtoms: string;
    shareDecimals: number;
    maximumFeeAtoms: string;
    withdrawalReserveAtoms: string;
    assetCostAtoms?: string;
  };
};
export type DepositIndicativeReview = {
  quotedAtMs: number;
  sourceBudgetAtoms: string;
  holdEstimatedAtoms: string;
  investEstimatedAtoms: string;
  sourceMaximumFeeAtoms: string;
};
export type DepositSnapshot = {
  version: 1 | 3;
  journeyId: string;
  revision: number;
  walletId: string;
  intentId: string;
  profileId: EarnProfileId | VaultId;
  vault?: VaultRefV1;
  descriptor?: VaultDescriptorV1;
  gasAsset?: { symbol: string; decimals: number };
  phase: DepositPhase;
  destinations: [EarnDestination, ...EarnDestination[]];
  distribution?: EarnDistribution;
  investments?: {
    slot: number;
    recipient: string;
    receivedAtoms: string;
    depositedAtoms: string;
    sharesAtoms: string;
    status: "pending" | "received" | "depositing" | "invested" | "paused";
    transactionHash?: string;
  }[];
  budgetAtoms: string;
  creditedAtoms: string;
  holdReceivedAtoms: string;
  investReceivedAtoms: string;
  depositedAtoms: string;
  sharesAtoms: string;
  completedSteps: DepositStage[];
  review?: DepositReview;
  indicativeReview?: DepositIndicativeReview;
  pauseReason?: DepositPauseCode;
  message?: string;
  depositTransactionHash?: string;
};
export type DepositFundingBalance = {
  publicAtoms: string;
  privateAtoms: string;
  totalAtoms: string;
  complete: boolean;
  checkedAtMs: number;
};
export interface EarnDepositService {
  available(target?: EarnDepositTarget): Promise<boolean>;
  /** Saved journal reads do not require current new-start admission. */
  readable?(target: EarnDepositTarget): Promise<boolean>;
  /** Local native journal lookup; null is verified absence, not a failed read. */
  pending(owner: EarnOwner, target: EarnDepositTarget): Promise<DepositSnapshot | null>;
  /** Null means this native build supports public funding only. */
  fundingBalance?(owner: EarnOwner): Promise<DepositFundingBalance | null>;
  prepare(
    owner: EarnOwner,
    target: EarnDepositTarget,
    budgetAtoms: string,
    draftId?: string,
  ): Promise<DepositSnapshot>;
  confirm(owner: EarnOwner, journeyId: string, revision: number): Promise<DepositSnapshot>;
  status(owner: EarnOwner, journeyId: string): Promise<DepositSnapshot>;
  resume(owner: EarnOwner, journeyId: string, revision: number): Promise<DepositSnapshot>;
  cancel(owner: EarnOwner, journeyId: string, revision: number): Promise<DepositSnapshot>;
  discardDraft?(owner: EarnOwner, journeyId: string): Promise<void>;
}
const phases: DepositPhase[] = [
  "draft",
  "preparing",
  "review",
  "authorizing",
  "funding",
  "settlingCredit",
  "payouts",
  "depositing",
  "paused",
  "invested",
];
const stages: DepositStage[] = ["funding", "credit", "payouts", "deposit"];
const pauses: DepositPauseCode[] = [
  "quoteUnavailable",
  "previewUnavailable",
  "providerUnavailable",
  "sponsorshipUnavailable",
  "insufficientFunds",
  "uneconomicAmount",
  "termsChanged",
  "approvalExpired",
  "settlementPending",
  "submissionUnknown",
  "recoveryRequired",
  "savedDepositOpen",
  "unsupportedCapability",
  "cancelled",
];
function fail(): never {
  throw new Error("Invalid native deposit progress. Check saved activity before retrying.");
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  return value as Record<string, unknown>;
}
function text(value: unknown, pattern = /^[-a-zA-Z0-9_:]{1,256}$/): string {
  if (typeof value !== "string" || !pattern.test(value)) fail();
  return value;
}
function atoms(value: unknown, positive = false): string {
  const result = text(value, /^(0|[1-9][0-9]{0,77})$/),
    n = BigInt(result);
  if (n >= 1n << 256n || (positive && n === 0n)) fail();
  return result;
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    fail();
  return value;
}
function address(value: unknown): string {
  const result = text(value, /^0x[0-9a-f]{40}$/i);
  if (/^0x0{40}$/i.test(result)) fail();
  return result;
}
export function parseDepositFundingBalance(value: unknown): DepositFundingBalance {
  const row = object(value);
  const result = {
    publicAtoms: atoms(row.publicAtoms),
    privateAtoms: atoms(row.privateAtoms),
    totalAtoms: atoms(row.totalAtoms),
    complete: row.complete === true,
    checkedAtMs: integer(row.checkedAtMs, 1),
  };
  if (
    typeof row.complete !== "boolean" ||
    BigInt(result.publicAtoms) + BigInt(result.privateAtoms) !== BigInt(result.totalAtoms)
  )
    fail();
  return result;
}
function sourceIdentity(s: Record<string, unknown>) {
  if (s.kind !== undefined && s.kind !== "public" && s.kind !== "private") fail();
  const privateSource = s.kind === "private";
  if (privateSource && s.address !== "") fail();
  return {
    ...(s.kind === undefined ? {} : { kind: s.kind as "private" | "public" }),
    accountIndex: privateSource
      ? integer(s.accountIndex, -2147483647, -1)
      : integer(s.accountIndex, 0, 2147483647),
    address: privateSource ? "" : address(s.address),
  };
}
function sourceCostsInvalid(source: DepositSourceReview): boolean {
  if (source.kind === "private")
    return (
      source.maximumFeeAtoms !== "0" ||
      source.retainedAtoms !== "0" ||
      source.amountAtoms !== source.budgetAtoms ||
      source.minimumCreditAtoms !== source.amountAtoms
    );
  return (
    BigInt(source.minimumCreditAtoms) > BigInt(source.amountAtoms) ||
    BigInt(source.retainedAtoms) < 10000n ||
    BigInt(source.amountAtoms) + BigInt(source.maximumFeeAtoms) + BigInt(source.retainedAtoms) !==
      BigInt(source.budgetAtoms)
  );
}
function leg(
  value: unknown,
  recipient: string,
  expectedInput: bigint,
  zeroOutput = false,
): DepositLegReview {
  const row = object(value),
    result = {
      recipient: address(row.recipient),
      inputAtoms: atoms(row.inputAtoms, true),
      estimatedOutputAtoms: atoms(row.estimatedOutputAtoms, !zeroOutput),
      minimumOutputAtoms: atoms(row.minimumOutputAtoms, !zeroOutput),
      providerFeeBps: integer(row.providerFeeBps, 0, 100),
    };
  if (
    result.recipient.toLowerCase() !== recipient.toLowerCase() ||
    BigInt(result.inputAtoms) !== expectedInput ||
    BigInt(result.minimumOutputAtoms) > BigInt(result.estimatedOutputAtoms)
  )
    fail();
  return result;
}
function review(value: unknown, snapshot: DepositSnapshot): DepositReview {
  if (snapshot.distribution) return distributionReview(value, snapshot);
  const r = object(value),
    d = object(r.deposit),
    sources = r.sources;
  if (!Array.isArray(sources) || !sources.length || sources.length > 256) fail();
  const result: DepositReview = {
    policyVersion: text(r.policyVersion),
    quotedAtMs: integer(r.quotedAtMs),
    expiresAtMs: integer(r.expiresAtMs),
    sourceBudgetAtoms: atoms(r.sourceBudgetAtoms, true),
    sources: [],
    deposit: {
      estimatedAssetsAtoms: atoms(d.estimatedAssetsAtoms, true),
      minimumAssetsAtoms: atoms(d.minimumAssetsAtoms, true),
      minimumSharesAtoms: atoms(d.minimumSharesAtoms, true),
      shareDecimals: integer(d.shareDecimals, 0, 18),
      maximumFeeAtoms: atoms(d.maximumFeeAtoms, true),
      withdrawalReserveAtoms: atoms(d.withdrawalReserveAtoms, true),
    },
  };
  if (
    result.expiresAtMs <= result.quotedAtMs ||
    result.expiresAtMs > result.quotedAtMs + 60000 ||
    result.sourceBudgetAtoms !== snapshot.budgetAtoms
  )
    fail();
  const ids = new Set<string>(),
    indices = new Set<number>(),
    addresses = new Set<string>();
  let offset = 0n,
    budget = 0n,
    minimumInvest = 0n,
    estimatedInvest = 0n;
  for (const raw of sources) {
    const s = object(raw),
      credit = BigInt(atoms(s.minimumCreditAtoms, true)),
      hold = (offset + credit) / 10n - offset / 10n;
    const source: DepositSourceReview = {
      operationId: text(s.operationId),
      ...sourceIdentity(s),
      budgetAtoms: atoms(s.budgetAtoms, true),
      amountAtoms: atoms(s.amountAtoms, true),
      maximumFeeAtoms: atoms(s.maximumFeeAtoms, s.kind !== "private"),
      retainedAtoms: atoms(s.retainedAtoms),
      minimumCreditAtoms: credit.toString(),
      hold: leg(s.hold, snapshot.destinations[0].address, hold),
      invest: leg(s.invest, snapshot.destinations[1]!.address, credit - hold),
    };
    if (
      ids.has(source.operationId) ||
      indices.has(source.accountIndex) ||
      (source.kind !== "private" && addresses.has(source.address.toLowerCase())) ||
      (source.kind !== "private" &&
        snapshot.destinations.some(
          (dest) => dest.address.toLowerCase() === source.address.toLowerCase(),
        )) ||
      sourceCostsInvalid(source)
    )
      fail();
    ids.add(source.operationId);
    indices.add(source.accountIndex);
    addresses.add(source.address.toLowerCase());
    offset += credit;
    budget += BigInt(source.budgetAtoms);
    minimumInvest += BigInt(source.invest!.minimumOutputAtoms);
    estimatedInvest += BigInt(source.invest!.estimatedOutputAtoms);
    result.sources.push(source);
  }
  const costs =
    BigInt(result.deposit.maximumFeeAtoms) + BigInt(result.deposit.withdrawalReserveAtoms);
  if (
    budget !== BigInt(snapshot.budgetAtoms) ||
    BigInt(result.deposit.minimumAssetsAtoms) + costs > minimumInvest ||
    BigInt(result.deposit.minimumAssetsAtoms) > BigInt(result.deposit.estimatedAssetsAtoms) ||
    BigInt(result.deposit.estimatedAssetsAtoms) + costs > estimatedInvest
  )
    fail();
  return result;
}

function gasReserve(value: unknown, snapshot: DepositSnapshot): DepositGasReserve | undefined {
  if (value === undefined) return undefined;
  if (snapshot.version !== 3) fail();
  const r = object(value),
    g = object(r.gasAsset);
  const kind = g.kind,
    delivery = g.delivery;
  if (
    (kind !== "native" && kind !== "erc20") ||
    (delivery !== "direct-native" && delivery !== "erc20-transfer") ||
    delivery !== (kind === "native" ? "direct-native" : "erc20-transfer")
  )
    fail();
  const chainId = integer(g.chainId),
    decimals = integer(g.decimals, 0, 36),
    symbol = text(g.symbol);
  const assetId = text(g.assetId, /^nep(141|245):[!-~]{1,250}$/),
    feeRoute = text(g.feeRoute);
  if (
    chainId !== snapshot.descriptor!.chainId ||
    decimals !== snapshot.gasAsset!.decimals ||
    symbol !== snapshot.gasAsset!.symbol ||
    !/^[A-Za-z0-9]{1,12}$/.test(symbol) ||
    !/^nep(141|245):[!-~]{1,250}$/.test(assetId) ||
    feeRoute !== `gasReserve${chainId}`
  )
    fail();
  const token = kind === "native" ? String(g.address) : address(g.address);
  if (kind === "native" && (token !== `0x${"0".repeat(40)}` || decimals !== 18)) fail();
  return {
    slotGasInputUsdcAtoms: atoms(r.slotGasInputUsdcAtoms, true),
    gasAsset: { chainId, address: token, assetId, symbol, decimals, kind, delivery, feeRoute },
  };
}
function splitLeg(
  value: unknown,
  snapshot: DepositSnapshot,
  slot: number,
  input: bigint,
  offset: bigint,
  reserve: DepositGasReserve,
): DepositLegReview {
  const raw = object(value),
    recipient = snapshot.destinations[slot]!.address;
  const parent = leg(raw, recipient, input, true);
  if (!Array.isArray(raw.sublegs) || raw.sublegs.length < 1 || raw.sublegs.length > 2) fail();
  const children = raw.sublegs;
  const cap = BigInt(reserve.slotGasInputUsdcAtoms);
  const total = distributionAmounts(BigInt(snapshot.budgetAtoms), snapshot.distribution!)[slot]!;
  if (cap >= total) fail();
  const before = distributionAmounts(offset, snapshot.distribution!)[slot]!;
  const gas = (before + input < cap ? before + input : cap) - (before < cap ? before : cap);
  const expected = [
    ["gas-reserve", gas],
    ["vault-underlying", input - gas],
  ] as const;
  const nonzero = expected.filter(([, amount]) => amount > 0n);
  if (nonzero.length !== raw.sublegs.length) fail();
  const sublegs = nonzero.map(([purpose, amount], i): DepositPayoutSubleg => {
    const child = object(children[i]),
      binding = object(child.suballocation);
    if (
      binding.purpose !== purpose ||
      binding.distributionBudgetAtoms !== snapshot.budgetAtoms ||
      binding.slotGasInputUsdcAtoms !== reserve.slotGasInputUsdcAtoms ||
      child.sublegs !== undefined
    )
      fail();
    return {
      ...leg(child, recipient, amount),
      suballocation: {
        purpose,
        distributionBudgetAtoms: snapshot.budgetAtoms,
        slotGasInputUsdcAtoms: reserve.slotGasInputUsdcAtoms,
      },
    };
  });
  const underlying = sublegs.find((c) => c.suballocation.purpose === "vault-underlying");
  if (
    parent.minimumOutputAtoms !== (underlying?.minimumOutputAtoms ?? "0") ||
    parent.estimatedOutputAtoms !== (underlying?.estimatedOutputAtoms ?? "0") ||
    parent.providerFeeBps !== Math.max(...sublegs.map((c) => c.providerFeeBps))
  )
    fail();
  return { ...parent, sublegs };
}

function distributionReview(value: unknown, snapshot: DepositSnapshot): DepositReview {
  const r = object(value),
    plan = snapshot.distribution!;
  const sources = r.sources,
    deposits = r.deposits;
  if (r.version !== undefined && r.version !== 2) fail();
  const combined = r.version === 2;
  const reserve = gasReserve(r.gasReserve, snapshot);
  if (
    !Array.isArray(sources) ||
    sources.length < 1 ||
    sources.length > 256 ||
    !Array.isArray(deposits) ||
    deposits.length !== plan.weightsBps.length
  )
    fail();
  const quotedAtMs = integer(r.quotedAtMs),
    expiresAtMs = integer(r.expiresAtMs);
  if (
    expiresAtMs <= quotedAtMs ||
    expiresAtMs > quotedAtMs + 60000 ||
    r.sourceBudgetAtoms !== snapshot.budgetAtoms
  )
    fail();
  let offset = 0n,
    budget = 0n;
  const ids = new Set<string>(),
    indices = new Set<number>(),
    addresses = new Set<string>();
  const minimum = plan.weightsBps.map(() => 0n),
    estimated = [...minimum];
  const checkedSources = sources.map((raw): DepositSourceReview => {
    const s = object(raw),
      credit = BigInt(atoms(s.minimumCreditAtoms, true));
    if (
      !Array.isArray(s.allocations) ||
      s.allocations.length !== plan.weightsBps.length ||
      s.hold !== undefined ||
      s.invest !== undefined
    )
      fail();
    const inputs = distributionAmounts(credit, plan, offset);
    const allocations = s.allocations.map((raw, slot) => {
      if (reserve) return splitLeg(raw, snapshot, slot, inputs[slot]!, offset, reserve);
      if (object(raw).sublegs !== undefined) fail();
      return leg(raw, snapshot.destinations[slot]!.address, inputs[slot]!);
    });
    const source: DepositSourceReview = {
      operationId: text(s.operationId),
      ...sourceIdentity(s),
      budgetAtoms: atoms(s.budgetAtoms, true),
      amountAtoms: atoms(s.amountAtoms, true),
      maximumFeeAtoms: atoms(s.maximumFeeAtoms, s.kind !== "private"),
      retainedAtoms: atoms(s.retainedAtoms),
      minimumCreditAtoms: credit.toString(),
      allocations,
    };
    if (
      ids.has(source.operationId) ||
      indices.has(source.accountIndex) ||
      (source.kind !== "private" && addresses.has(source.address.toLowerCase())) ||
      (source.kind !== "private" &&
        snapshot.destinations.some(
          (d) => d.address.toLowerCase() === source.address.toLowerCase(),
        )) ||
      sourceCostsInvalid(source)
    )
      fail();
    ids.add(source.operationId);
    indices.add(source.accountIndex);
    addresses.add(source.address.toLowerCase());
    allocations.forEach((a, slot) => {
      minimum[slot] = minimum[slot]! + BigInt(a.minimumOutputAtoms);
      estimated[slot] = estimated[slot]! + BigInt(a.estimatedOutputAtoms);
    });
    offset += credit;
    budget += BigInt(source.budgetAtoms);
    return source;
  });
  const checkedDeposits = deposits.map((raw, slot): DepositWalletReview => {
    const d = object(raw);
    const result: DepositWalletReview = {
      slot: integer(d.slot, 0, 4),
      recipient: address(d.recipient),
      estimatedAssetsAtoms: atoms(d.estimatedAssetsAtoms, true),
      minimumAssetsAtoms: atoms(d.minimumAssetsAtoms, true),
      minimumSharesAtoms: atoms(d.minimumSharesAtoms, true),
      shareDecimals: integer(d.shareDecimals, 0, snapshot.version === 3 ? 36 : 18),
      maximumFeeAtoms: atoms(d.maximumFeeAtoms, snapshot.version !== 3),
      withdrawalReserveAtoms: atoms(d.withdrawalReserveAtoms, snapshot.version !== 3),
      ...(snapshot.version === 3 ? { assetCostAtoms: atoms(d.assetCostAtoms) } : {}),
    };
    const costs =
      snapshot.version === 3
        ? BigInt(result.assetCostAtoms!)
        : BigInt(result.maximumFeeAtoms) + BigInt(result.withdrawalReserveAtoms);
    if (
      result.slot !== slot ||
      result.recipient.toLowerCase() !== snapshot.destinations[slot]!.address.toLowerCase() ||
      (snapshot.version === 3 && result.shareDecimals !== snapshot.descriptor!.shareDecimals) ||
      BigInt(result.minimumAssetsAtoms) > BigInt(result.estimatedAssetsAtoms) ||
      BigInt(result.minimumAssetsAtoms) + costs > minimum[slot]! ||
      BigInt(result.estimatedAssetsAtoms) > estimated[slot]!
    )
      fail();
    return result;
  });
  const aggregate = object(r.deposit);
  const sum = (
    key:
      | "estimatedAssetsAtoms"
      | "minimumAssetsAtoms"
      | "minimumSharesAtoms"
      | "maximumFeeAtoms"
      | "withdrawalReserveAtoms",
  ) => checkedDeposits.reduce((n, d) => n + BigInt(d[key]), 0n).toString();
  const deposit: DepositReview["deposit"] = {
    estimatedAssetsAtoms: sum("estimatedAssetsAtoms"),
    minimumAssetsAtoms: sum("minimumAssetsAtoms"),
    minimumSharesAtoms: sum("minimumSharesAtoms"),
    shareDecimals: checkedDeposits[0]!.shareDecimals,
    maximumFeeAtoms: sum("maximumFeeAtoms"),
    withdrawalReserveAtoms: sum("withdrawalReserveAtoms"),
    ...(snapshot.version === 3
      ? {
          assetCostAtoms: checkedDeposits
            .reduce((n, d) => n + BigInt(d.assetCostAtoms!), 0n)
            .toString(),
        }
      : {}),
  };
  let funding: Partial<DepositReview> = {};
  if (combined) {
    if (
      !Array.isArray(r.fundingSources) ||
      !r.fundingSources.length ||
      r.fundingSources.length > 256
    )
      fail();
    const sourceIds = new Set<string>(),
      operationIds = new Set<string>();
    const fundingSources = r.fundingSources.map((raw) => {
      const s = object(raw);
      if (!isFundingChain(s.sourceChainId) || s.kind === "private") fail();
      const token = address(s.token);
      const source = {
        operationId: text(s.operationId),
        ...sourceIdentity(s),
        sourceChainId: s.sourceChainId,
        token,
        budgetAtoms: atoms(s.budgetAtoms, true),
        amountAtoms: atoms(s.amountAtoms, true),
        maximumFeeAtoms: atoms(s.maximumFeeAtoms, true),
        retainedAtoms: atoms(s.retainedAtoms),
        minimumCreditAtoms: atoms(s.minimumCreditAtoms, true),
      };
      const identity = fundingSourceIdentity({
        sourceChainId: source.sourceChainId,
        token,
        accountIndex: source.accountIndex,
        owner: source.address,
      });
      if (
        sourceIds.has(identity) ||
        operationIds.has(source.operationId) ||
        ids.has(source.operationId) ||
        sourceCostsInvalid(source)
      )
        fail();
      sourceIds.add(identity);
      operationIds.add(source.operationId);
      return source;
    });
    const combinedSourceId = text(r.combinedSourceId);
    const selected = checkedSources.find((source) => source.operationId === combinedSourceId);
    if (!selected || checkedSources.some((source) => source.kind !== "private")) fail();
    const approved = BigInt(atoms(r.approvedExistingPrivateAtoms));
    const minimumCombined = fundingSources.reduce(
      (sum, source) => sum + BigInt(source.minimumCreditAtoms),
      approved,
    );
    const maximumCombined = fundingSources.reduce(
      (sum, source) => sum + BigInt(source.amountAtoms),
      approved,
    );
    const selectedAmount = BigInt(selected.amountAtoms);
    const gross =
      fundingSources.reduce((sum, source) => sum + BigInt(source.budgetAtoms), approved) +
      checkedSources
        .filter((source) => source.operationId !== combinedSourceId)
        .reduce((sum, source) => sum + BigInt(source.budgetAtoms), 0n);
    if (
      gross !== BigInt(snapshot.budgetAtoms) ||
      selectedAmount < minimumCombined ||
      selectedAmount > maximumCombined ||
      budget !== BigInt(atoms(r.fundedBudgetMinimumAtoms, true))
    )
      fail();
    funding = {
      version: 2,
      combinedSourceId,
      approvedExistingPrivateAtoms: approved.toString(),
      fundedBudgetMinimumAtoms: budget.toString(),
      fundingSources,
    };
  }
  if (
    (!combined && budget !== BigInt(snapshot.budgetAtoms)) ||
    checkedDeposits.some((d) => d.shareDecimals !== deposit.shareDecimals) ||
    Object.entries(deposit).some(([key, v]) => aggregate[key] !== v)
  )
    fail();
  return {
    ...funding,
    ...(reserve ? { gasReserve: reserve } : {}),
    policyVersion: text(r.policyVersion),
    quotedAtMs,
    expiresAtMs,
    sourceBudgetAtoms: snapshot.budgetAtoms,
    sources: checkedSources,
    deposits: checkedDeposits,
    deposit,
  };
}
/** Public results are decoded by allowlist; native-private payloads never enter screen state. */
export function parseDepositSnapshot(value: unknown, owner: EarnOwner): DepositSnapshot {
  const row = object(value);
  const v3 = row.version === 3;
  const vault = v3 ? parseVaultRef(row.vault) : undefined;
  const descriptor = v3 ? parseVaultDescriptor(row.descriptor) : undefined;
  const gas = v3 ? object(row.gasAsset) : undefined;
  if (
    v3 &&
    (!descriptor ||
      descriptor.vaultId !== vault!.vaultId ||
      descriptor.descriptorHash !== vault!.descriptorHash ||
      typeof gas!.symbol !== "string" ||
      !/^[A-Z0-9]{1,12}$/.test(gas!.symbol))
  )
    fail();
  const profileId = v3 ? vault!.vaultId : row.profileId;
  const legacyProfile =
    profileId === "robinhood-usdg" || profileId === "ethereum-usdc" ? profileId : null;
  const chainId = v3
    ? descriptor!.chainId
    : legacyProfile
      ? earnProfiles[legacyProfile].chainId
      : null;
  const distribution =
    row.distribution === undefined ? undefined : parseEarnDistribution(row.distribution);
  if (
    (row.version !== 1 && !v3) ||
    row.walletId !== owner.walletId ||
    (!v3 && !legacyProfile) ||
    (v3 && !distribution) ||
    !phases.includes(row.phase as DepositPhase) ||
    !Array.isArray(row.destinations) ||
    row.destinations.length !== (distribution?.weightsBps.length ?? 2)
  )
    fail();
  const destinations = row.destinations.map((value, i) => {
    const d = object(value);
    if (
      d.role !== (distribution ? "invest" : i === 0 ? "hold" : "invest") ||
      d.chainId !== chainId ||
      (distribution && d.slot !== i)
    )
      fail();
    return {
      role: d.role,
      chainId: d.chainId,
      address: address(d.address),
      ...(distribution ? { slot: i } : {}),
    } as EarnDestination;
  }) as [EarnDestination, ...EarnDestination[]];
  if (new Set(destinations.map((d) => d.address.toLowerCase())).size !== destinations.length)
    fail();
  if (
    !Array.isArray(row.completedSteps) ||
    row.completedSteps.some((s) => !stages.includes(s as DepositStage)) ||
    new Set(row.completedSteps).size !== row.completedSteps.length
  )
    fail();
  const result: DepositSnapshot = {
    version: v3 ? 3 : 1,
    journeyId: text(row.journeyId),
    revision: integer(row.revision, 1),
    walletId: owner.walletId,
    intentId: text(row.intentId),
    profileId: profileId as EarnProfileId | VaultId,
    ...(v3
      ? {
          vault,
          descriptor,
          gasAsset: { symbol: gas!.symbol as string, decimals: integer(gas!.decimals, 0, 36) },
        }
      : {}),
    phase: row.phase as DepositPhase,
    destinations,
    ...(distribution ? { distribution } : {}),
    budgetAtoms: atoms(row.budgetAtoms, true),
    creditedAtoms: atoms(row.creditedAtoms),
    holdReceivedAtoms: atoms(row.holdReceivedAtoms),
    investReceivedAtoms: atoms(row.investReceivedAtoms),
    depositedAtoms: atoms(row.depositedAtoms),
    sharesAtoms: atoms(row.sharesAtoms),
    completedSteps: row.completedSteps as DepositStage[],
  };
  if (row.review !== undefined && row.review !== null) result.review = review(row.review, result);
  if (row.indicativeReview !== undefined && row.indicativeReview !== null) {
    const i = object(row.indicativeReview);
    const indicative: DepositIndicativeReview = {
      quotedAtMs: integer(i.quotedAtMs),
      sourceBudgetAtoms: atoms(i.sourceBudgetAtoms, true),
      holdEstimatedAtoms: atoms(i.holdEstimatedAtoms, !distribution),
      investEstimatedAtoms: atoms(i.investEstimatedAtoms, true),
      sourceMaximumFeeAtoms: atoms(i.sourceMaximumFeeAtoms),
    };
    if (
      indicative.sourceBudgetAtoms !== result.budgetAtoms ||
      BigInt(indicative.sourceMaximumFeeAtoms) >= BigInt(result.budgetAtoms)
    )
      fail();
    result.indicativeReview = indicative;
  }
  if ((result.phase === "review" || result.phase === "authorizing") && !result.review) fail();
  if (row.pauseReason !== undefined && row.pauseReason !== null) {
    if (!pauses.includes(row.pauseReason as DepositPauseCode)) fail();
    result.pauseReason = row.pauseReason as DepositPauseCode;
  }
  if (row.message !== undefined) result.message = text(row.message, /^[\s\S]{0,1024}$/);
  if (row.depositTransactionHash)
    result.depositTransactionHash = text(row.depositTransactionHash, /^0x[0-9a-f]{64}$/i);
  if (distribution && row.investments !== undefined) {
    if (!Array.isArray(row.investments) || row.investments.length !== destinations.length) fail();
    result.investments = row.investments.map((raw, slot) => {
      const w = object(raw),
        status = w.status;
      if (
        w.slot !== slot ||
        w.recipient !== destinations[slot]!.address ||
        !["pending", "received", "depositing", "invested", "paused"].includes(String(status))
      )
        fail();
      const investment: NonNullable<DepositSnapshot["investments"]>[number] = {
        slot,
        recipient: destinations[slot]!.address,
        receivedAtoms: atoms(w.receivedAtoms),
        depositedAtoms: atoms(w.depositedAtoms),
        sharesAtoms: atoms(w.sharesAtoms),
        status: status as NonNullable<DepositSnapshot["investments"]>[number]["status"],
      };
      if (w.transactionHash !== undefined)
        investment.transactionHash = text(w.transactionHash, /^0x[0-9a-f]{64}$/i);
      if (
        BigInt(investment.depositedAtoms) > BigInt(investment.receivedAtoms) ||
        (status === "invested" &&
          (!investment.transactionHash ||
            BigInt(investment.depositedAtoms) === 0n ||
            BigInt(investment.sharesAtoms) === 0n))
      )
        fail();
      return investment;
    });
  }
  if (
    distribution &&
    (result.holdReceivedAtoms !== "0" ||
      (result.indicativeReview && result.indicativeReview.holdEstimatedAtoms !== "0"))
  )
    fail();
  if (result.phase === "paused" && !result.pauseReason) fail();
  if (
    result.phase === "invested" &&
    ((!distribution && !result.depositTransactionHash) ||
      (distribution &&
        (!result.investments ||
          result.investments.some((w) => w.status !== "invested") ||
          (["receivedAtoms", "depositedAtoms", "sharesAtoms"] as const).some(
            (field) =>
              result.investments!.reduce((sum, w) => sum + BigInt(w[field]), 0n) !==
              BigInt(result[field === "receivedAtoms" ? "investReceivedAtoms" : field]),
          ))) ||
      result.completedSteps.length !== 4 ||
      [
        ...(distribution ? [] : [result.holdReceivedAtoms]),
        result.investReceivedAtoms,
        result.depositedAtoms,
        result.sharesAtoms,
      ].some((a) => BigInt(a) === 0n) ||
      BigInt(result.depositedAtoms) > BigInt(result.investReceivedAtoms))
  )
    fail();
  return result;
}
export function canConfirmDeposit(snapshot: DepositSnapshot, nowMs: number): boolean {
  return (
    snapshot.phase === "review" &&
    !snapshot.pauseReason &&
    !!snapshot.review &&
    Number.isSafeInteger(nowMs) &&
    nowMs >= snapshot.review.quotedAtMs - 5000 &&
    nowMs < snapshot.review.expiresAtMs
  );
}
