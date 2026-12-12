import { demoModeEnabled } from "@/config/demo";
import {
  creatorFeeAtoms,
  copyValue,
  percentText,
  type AccountScope,
  type CopyQuote,
  type PerformanceEvent,
  type PublicStrategy,
  type StrategyAccount,
  type StrategyCopy,
} from "@/domain/strategyDemo";
import { swapDemo } from "@/features/swap/demo/swapDemo";

type Dependencies = {
  now: () => number;
  observePublisher?: (owner: string) => {
    valueAtoms: string;
    capitalInAtoms: string;
    capitalOutAtoms: string;
  };
  balance: (owner: string, scope: AccountScope) => bigint;
  debit: (owner: string, scope: AccountScope, amount: bigint) => void;
  credit: (owner: string, scope: AccountScope, amount: bigint) => void;
};
type Allocation = { version: number; assets: { symbol: string; chainId: number; bps: number }[] };
const initialAllocations = () =>
  new Map<number, Allocation>([
    [
      1,
      {
        version: 0,
        assets: [
          { symbol: "WETH", chainId: 8453, bps: 6000 },
          { symbol: "USDC", chainId: 8453, bps: 4000 },
        ],
      },
    ],
    [
      2,
      {
        version: 0,
        assets: [
          { symbol: "WETH", chainId: 8453, bps: 3000 },
          { symbol: "USDC", chainId: 8453, bps: 7000 },
        ],
      },
    ],
    [
      3,
      {
        version: 0,
        assets: [
          { symbol: "WETH", chainId: 8453, bps: 6000 },
          { symbol: "AMZN", chainId: 4663, bps: 4000 },
        ],
      },
    ],
  ]);
const DAY = 86_400_000;
const GAS_ALLOWANCE = 150_000n; // Three estimated 0.03-USDC executions, plus 0.06 headroom.
const GAS_COST = 30_000n;

function fixture(
  id: number,
  name: string,
  author: string,
  values: number[],
  now: number,
  copyable = true,
): PublicStrategy {
  const returns = { "1d": values[0]!, "3d": values[1]!, "7d": values[2]!, "30d": values[3]! };
  const series = Object.fromEntries(
    Object.entries(returns).map(([window, bps]) => [
      window,
      Array.from(
        { length: 30 },
        (_, i) =>
          100 +
          (bps / 100) * (i / 29) +
          Math.sin(i * 0.7 + id) * Math.sin((Math.PI * i) / 29) * 0.45,
      ),
    ]),
  ) as PublicStrategy["series"];
  return {
    id,
    name,
    author,
    avatar: ["af31c984bd17", "51bc93a028f4", "cd7241b9a610"][id - 1]!,
    description: [
      "Patient decisions. A longer view.",
      "A measured approach to changing markets.",
      "Finding opportunity across markets.",
    ][id - 1]!,
    startedAt: now - (id === 1 ? 94 : 62) * DAY,
    reportAt: Math.floor(now / 3_600_000) * 3_600_000,
    coverageStart: now - 30 * DAY,
    returns,
    series,
    copyable,
    coverage: copyable
      ? "Base · complete registered scope"
      : "Multiple chains · complete registered scope",
    proofStatus: "pending",
    calculationVersion: "pnl-v1",
    commitment: `scope-${id}-7c9e…a132`,
    followers: [128, 86, 54][id - 1]!,
    likes: [42, 28, 19][id - 1]!,
  };
}

/** Presentation-only service: no RPC, private keys, proving, real permissions or payments. */
export function createDemoStrategyService(deps: Dependencies) {
  const started = deps.now();
  const profiles = new Map(
    [
      fixture(1, "The long view", "Alice", [84, 212, 468, 1240], started),
      fixture(2, "Steady conviction", "Mika", [-32, 96, 284, 815], started),
      fixture(3, "Across the horizon", "Noor", [112, -46, 325, 1628], started, false),
    ].map((p) => [p.id, p]),
  );
  const allocations = initialAllocations();
  const executable = (id: number) => {
    const allocation = allocations.get(id);
    return (
      !!allocation &&
      allocation.assets.reduce((sum, a) => sum + a.bps, 0) === 10_000 &&
      allocation.assets.every((a) => a.chainId === 8453 && ["WETH", "USDC"].includes(a.symbol))
    );
  };
  const targetFor = (id: number) =>
    allocations.get(id)?.assets.find((a) => a.symbol === "WETH")?.bps ?? 0;
  const accounts = new Map<string, StrategyAccount>();
  type Observation = {
    at: number;
    index: number;
    value: bigint;
    capitalIn: bigint;
    capitalOut: bigint;
  };
  const observations = new Map<string, Observation[]>();
  const quotes = new Map<
    string,
    CopyQuote & { owner: string; allocationVersion: number; targetBps: number; copyId?: string }
  >();
  const timers = new Map<string, ReturnType<typeof setTimeout>[]>();
  const comments = new Map<number, { id: number; author: string; text: string }[]>();
  const listeners = new Set<() => void>();
  let version = 0;
  let sequence = 0;
  const emit = () => {
    version++;
    listeners.forEach((fn) => fn());
  };
  const account = (owner: string) => {
    if (!demoModeEnabled()) throw new Error("Strategies are unavailable in this build.");
    if (!owner) throw new Error("Sign in before using strategies.");
    if (!accounts.has(owner))
      accounts.set(owner, { publisher: null, following: [], liked: [], copies: [] });
    return accounts.get(owner)!;
  };
  const profile = (id: number) => {
    const p = profiles.get(id);
    if (!p) throw new Error("Strategy not found.");
    return p;
  };
  const findCopy = (owner: string, id: string) => {
    const copy = account(owner).copies.find((c) => c.id === id);
    if (!copy) throw new Error("Copy account not found.");
    return copy;
  };
  const saveCopy = (owner: string, copy: StrategyCopy) => {
    const a = account(owner);
    a.copies = a.copies.map((c) => (c.id === copy.id ? copy : c));
    emit();
    return copy;
  };
  const event = (
    copy: StrategyCopy,
    title: string,
    status: "settled" | "failed",
    reason?: string,
  ) => [{ id: `${copy.id}-${++sequence}`, at: deps.now(), title, status, reason }, ...copy.events];
  function rebalance(owner: string, id: string, target: number, appreciation: boolean) {
    const copy = findCopy(owner, id);
    if (copy.status !== "active") return copy;
    const stockBefore = BigInt(copy.positions.find((p) => p.symbol === "WETH")?.valueAtoms ?? "0");
    const cash = BigInt(copy.positions.find((p) => p.symbol === "USDC")?.valueAtoms ?? "0");
    const stock = appreciation ? (stockBefore * 108n) / 100n : stockBefore;
    const total = stock + cash;
    const wanted = (total * BigInt(target)) / 10_000n;
    const traded = stock > wanted ? stock - wanted : wanted - stock;
    const fee = (traded * 5n) / 10_000n;
    const available = total - fee;
    const weth = (available * BigInt(target)) / 10_000n;
    const realized = appreciation && stock > wanted ? ((stock - wanted) * 8n) / 108n : 0n;
    if (BigInt(copy.gasRemainingAtoms) < GAS_COST) {
      return saveCopy(owner, {
        ...copy,
        events: event(
          copy,
          "Adjustment not completed",
          "failed",
          "Gas allowance is insufficient. Add funds before retrying.",
        ),
        pendingTargetBps: target,
      });
    }
    return saveCopy(owner, {
      ...copy,
      targetBps: target,
      pendingTargetBps: undefined,
      gasRemainingAtoms: (BigInt(copy.gasRemainingAtoms) - GAS_COST).toString(),
      tradeFeesAtoms: (BigInt(copy.tradeFeesAtoms) + fee).toString(),
      netRealizedAtoms: (BigInt(copy.netRealizedAtoms) + realized - fee - GAS_COST).toString(),
      positions: [
        { symbol: "WETH", valueAtoms: weth.toString() },
        { symbol: "USDC", valueAtoms: (available - weth).toString() },
      ],
      events: event(
        copy,
        `Allocation adjusted to ${target / 100}% WETH · ${100 - target / 100}% USDC`,
        "settled",
      ),
    });
  }
  function ensureReporting() {
    if (timers.has("performance-reports")) return;
    timers.set("performance-reports", [
      setInterval(() => {
        const now = deps.now();
        for (const [id, p] of profiles) if (id < 100) profiles.set(id, { ...p, reportAt: now });
        for (const [owner, a] of accounts) {
          if (!a.publisher) continue;
          const observed = deps.observePublisher?.(owner) ?? {
            valueAtoms: "0",
            capitalInAtoms: "0",
            capitalOutAtoms: "0",
          };
          const history = observations.get(owner)!;
          const last = history[history.length - 1]!;
          const value = BigInt(observed.valueAtoms);
          const capitalIn = BigInt(observed.capitalInAtoms);
          const capitalOut = BigInt(observed.capitalOutAtoms);
          const denominator = last.value + capitalIn - last.capitalIn;
          const numerator = value + capitalOut - last.capitalOut;
          const index =
            denominator > 0n ? (last.index * Number(numerator)) / Number(denominator) : last.index;
          history.push({ at: now, index, value, capitalIn, capitalOut });
          const p = profile(a.publisher.id);
          const returns = { ...p.returns };
          const series = { ...p.series };
          for (const [window, days] of [
            ["1d", 1],
            ["3d", 3],
            ["7d", 7],
            ["30d", 30],
          ] as const) {
            const boundary = now - days * DAY;
            const baseline = [...history].reverse().find((item) => item.at <= boundary);
            returns[window] =
              baseline && baseline.index > 0
                ? Math.round((index / baseline.index - 1) * 10_000)
                : null;
            series[window] = baseline
              ? history
                  .filter((item) => item.at >= baseline.at)
                  .map((item) => (item.index / baseline.index) * 100)
              : [];
          }
          profiles.set(p.id, {
            ...p,
            reportAt: now,
            coverageStart: a.publisher.activatedAt,
            returns,
            series,
          });
        }
        emit();
      }, 3_600_000),
    ]);
  }
  function confirmedAdjustment(
    strategyId: number,
    target: number,
    appreciation: boolean,
    impact: number,
  ) {
    const prior = allocations.get(strategyId)!;
    allocations.set(strategyId, {
      version: prior.version + 1,
      assets: [
        { symbol: "WETH", chainId: 8453, bps: target },
        { symbol: "USDC", chainId: 8453, bps: 10_000 - target },
      ],
    });
    for (const [owner, a] of accounts)
      for (const copy of a.copies) {
        if (copy.strategyId !== strategyId || copy.status !== "active") continue;
        if (copy.slippageBps >= impact) rebalance(owner, copy.id, target, appreciation);
        else
          saveCopy(owner, {
            ...copy,
            events: event(
              copy,
              `Increase WETH to ${target / 100}% · keep ${100 - target / 100}% USDC`,
              "failed",
              `Price moved ${impact / 100}%, above your ${copy.slippageBps / 100}% slippage limit. No trade was submitted; no Gizu trade fee was charged.`,
            ),
            pendingTargetBps: target,
          });
      }
  }
  function settleFees(owner: string, id: string) {
    const copy = findCopy(owner, id);
    if (copy.status !== "active") return copy;
    const fee = creatorFeeAtoms(
      BigInt(copy.netRealizedAtoms),
      BigInt(copy.openLossAtoms),
      BigInt(copy.chargedProfitAtoms),
    );
    if (fee === 0n) return copy;
    const cash = copy.positions.find((p) => p.symbol === "USDC");
    if (fee > BigInt(cash?.valueAtoms ?? "0")) return copy;
    return saveCopy(owner, {
      ...copy,
      creatorPaidAtoms: (BigInt(copy.creatorPaidAtoms) + fee).toString(),
      chargedProfitAtoms: (BigInt(copy.chargedProfitAtoms) + fee * 10n).toString(),
      positions: copy.positions.map((p) =>
        p.symbol === "USDC" ? { ...p, valueAtoms: (BigInt(p.valueAtoms) - fee).toString() } : p,
      ),
      events: event(copy, "Weekly creator profit fee settled", "settled"),
    });
  }
  const api = {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    version: () => version,
    account,
    publicList: () => [...profiles.values()].map((p) => ({ ...p, copyable: executable(p.id) })),
    publicDetail: (id: number) => {
      const p = profiles.get(id);
      return p ? { ...p, copyable: executable(id) } : null;
    },
    balance: (owner: string, scope: AccountScope) => deps.balance(owner, scope),
    follow(owner: string, id: number) {
      ensureReporting();
      const a = account(owner);
      profile(id);
      a.following = a.following.includes(id)
        ? a.following.filter((x) => x !== id)
        : [...a.following, id];
      emit();
    },
    like(owner: string, id: number) {
      const a = account(owner);
      const p = profile(id);
      const liked = a.liked.includes(id);
      a.liked = liked ? a.liked.filter((x) => x !== id) : [...a.liked, id];
      profiles.set(id, { ...p, likes: p.likes + (liked ? -1 : 1) });
      emit();
    },
    comments: (id: number) => comments.get(id) ?? [],
    comment(owner: string, id: number, text: string) {
      account(owner);
      profile(id);
      if (!text.trim() || text.trim().length > 280)
        throw new Error("Write a comment of up to 280 characters.");
      comments.set(id, [
        ...(comments.get(id) ?? []),
        { id: ++sequence, author: "You", text: text.trim() },
      ]);
      emit();
    },
    feed(owner: string, following: boolean): PerformanceEvent[] {
      const a = account(owner);
      return [...profiles.values()]
        .filter((p) => p.reportAt !== null && (!following || a.following.includes(p.id)))
        .map((p) => ({
          id: `report-${p.id}-${p.reportAt}`,
          strategyId: p.id,
          name: p.name,
          at: p.reportAt!,
          text:
            p.returns["7d"] === null
              ? "Performance coverage updated. Building a reporting history."
              : `7d performance ${percentText(p.returns["7d"])}. Hourly performance report updated.`,
        }));
    },
    activatePublisher(owner: string, name: string, consent: boolean) {
      const a = account(owner);
      if (!consent) throw new Error("Monitoring consent is required.");
      if (!name.trim() || name.trim().length > 48)
        throw new Error("Choose a strategy name of up to 48 characters.");
      if (a.publisher) return a.publisher;
      const id = 100 + ++sequence;
      a.publisher = { id, name: name.trim(), activatedAt: deps.now() };
      observations.set(owner, [
        { at: a.publisher.activatedAt, index: 1, value: 0n, capitalIn: 0n, capitalOut: 0n },
      ]);
      ensureReporting();
      const empty = { "1d": null, "3d": null, "7d": null, "30d": null };
      profiles.set(id, {
        ...fixture(1, name.trim(), "You", [0, 0, 0, 0], deps.now()),
        id,
        description: "A new perspective. Building a performance record.",
        startedAt: deps.now(),
        returns: empty,
        series: { "1d": [], "3d": [], "7d": [], "30d": [] },
        reportAt: null,
        coverageStart: null,
        followers: 0,
        likes: 0,
        copyable: false,
        coverage: "Registered investment accounts · history building",
        commitment: `scope-${id}-91af…b205`,
      });
      emit();
      return a.publisher;
    },
    fundPublisher(owner: string, amount: bigint) {
      if (!account(owner).publisher) throw new Error("Activate your Publisher area first.");
      if (amount <= 0n) throw new Error("Enter a positive USDC amount.");
      deps.debit(owner, "personal", amount);
      deps.credit(owner, "publisher", amount);
      emit();
    },
    withdrawPublisher(owner: string, amount: bigint) {
      if (!account(owner).publisher || amount <= 0n)
        throw new Error("Enter an available USDC amount.");
      deps.debit(owner, "publisher", amount);
      deps.credit(owner, "personal", amount);
      emit();
    },
    reviewCopy(
      owner: string,
      strategyId: number,
      budget: bigint,
      slippage: number,
      permission: boolean,
    ): CopyQuote {
      const a = account(owner);
      const p = profile(strategyId);
      if (!permission) throw new Error("Accept the limited trading permission before copying.");
      if (!executable(p.id))
        throw new Error("Every investment must be executable on Base before copying.");
      if (a.copies.some((c) => c.strategyId === strategyId && c.status === "active"))
        throw new Error("You are already copying this strategy.");
      if (!Number.isInteger(slippage) || slippage < 10 || slippage > 500)
        throw new Error("Choose slippage between 0.1% and 5%.");
      if (budget < 10_000_000n || budget + GAS_ALLOWANCE > deps.balance(owner, "personal"))
        throw new Error(
          "Choose at least 10 USDC within your available Personal USDC, including gas allowance.",
        );
      const q = {
        id: `copy-review-${++sequence}`,
        owner,
        allocationVersion: allocations.get(strategyId)!.version,
        targetBps: targetFor(strategyId),
        strategyId,
        budgetAtoms: budget.toString(),
        gasAllowanceAtoms: GAS_ALLOWANCE.toString(),
        tradeFeeAtoms: (
          (((budget * BigInt(targetFor(strategyId))) / 10_000n) * 5n) /
          10_000n
        ).toString(),
        slippageBps: slippage,
        expiresAt: deps.now() + 60_000,
      };
      quotes.set(q.id, q);
      const { owner: _owner, allocationVersion: _version, targetBps: _target, ...publicQuote } = q;
      return publicQuote;
    },
    confirmCopy(owner: string, quoteId: string): StrategyCopy {
      const q = quotes.get(quoteId);
      if (!q || q.owner !== owner) throw new Error("This review belongs to another wallet.");
      if (q.copyId) return findCopy(owner, q.copyId);
      if (deps.now() >= q.expiresAt)
        throw new Error("This review expired. Review your copy again.");
      const a = account(owner);
      if (allocations.get(q.strategyId)?.version !== q.allocationVersion)
        throw new Error("The allocation has changed. Review copying again.");
      if (
        !executable(q.strategyId) ||
        a.copies.some((c) => c.strategyId === q.strategyId && c.status === "active")
      )
        throw new Error("Copy availability changed. Review again.");
      const budget = BigInt(q.budgetAtoms);
      const fee = BigInt(q.tradeFeeAtoms);
      deps.debit(owner, "personal", budget + GAS_ALLOWANCE);
      const total = budget - fee;
      const weth = (total * BigInt(q.targetBps)) / 10_000n;
      const copy: StrategyCopy = {
        id: `copy-${++sequence}`,
        strategyId: q.strategyId,
        status: "active",
        budgetAtoms: q.budgetAtoms,
        slippageBps: q.slippageBps,
        creatorBps: 1000,
        targetBps: q.targetBps,
        gasRemainingAtoms: (GAS_ALLOWANCE - GAS_COST).toString(),
        positions: [
          { symbol: "WETH", valueAtoms: weth.toString() },
          { symbol: "USDC", valueAtoms: (total - weth).toString() },
        ],
        events: [],
        netRealizedAtoms: (-fee - GAS_COST).toString(),
        openLossAtoms: "0",
        chargedProfitAtoms: "0",
        creatorPaidAtoms: "0",
        tradeFeesAtoms: fee.toString(),
      };
      copy.events = event(
        copy,
        `Current allocation copied · ${q.targetBps / 100}% WETH · ${100 - q.targetBps / 100}% USDC`,
        "settled",
      );
      a.copies = [...a.copies, copy];
      ensureReporting();
      q.copyId = copy.id;
      const strategyTimerKey = `strategy-${q.strategyId}`;
      if (!timers.has(strategyTimerKey)) {
        const first = q.strategyId === 2 ? 4000 : 5000;
        const second = q.strategyId === 2 ? 2000 : 7000;
        timers.set(strategyTimerKey, [
          setTimeout(() => confirmedAdjustment(q.strategyId, first, true, 8), 8_000),
          setTimeout(() => confirmedAdjustment(q.strategyId, second, false, 120), 16_000),
        ]);
      }
      timers.set(copy.id, [setInterval(() => settleFees(owner, copy.id), 7 * DAY)]);
      emit();
      return copy;
    },
    retryCopy(owner: string, id: string, acceptedSlippageBps?: number) {
      let copy = findCopy(owner, id);
      if (copy.status === "stopped")
        throw new Error("Copying is stopped. Sell positions manually if you choose.");
      // Reconcile the previous attempt before making a new quote. Settled retries are no-ops.
      if (copy.pendingTargetBps === undefined) return copy;
      if (acceptedSlippageBps !== undefined) {
        if (
          !Number.isInteger(acceptedSlippageBps) ||
          acceptedSlippageBps < 10 ||
          acceptedSlippageBps > 500
        )
          throw new Error("Choose slippage between 0.1% and 5%.");
        copy = saveCopy(owner, { ...copy, slippageBps: acceptedSlippageBps });
      }
      if (copy.slippageBps < 25)
        throw new Error(
          "The fresh quote still exceeds your slippage limit. Your positions are unchanged.",
        );
      return rebalance(owner, id, targetFor(copy.strategyId), false);
    },
    stopCopy(owner: string, id: string) {
      const copy = findCopy(owner, id);
      if (copy.status === "stopped") return copy;
      timers.get(id)?.forEach(clearTimeout);
      timers.delete(id);
      const fee = creatorFeeAtoms(
        BigInt(copy.netRealizedAtoms),
        BigInt(copy.openLossAtoms),
        BigInt(copy.chargedProfitAtoms),
      );
      const cash = copy.positions.find((p) => p.symbol === "USDC");
      if (fee > BigInt(cash?.valueAtoms ?? "0"))
        throw new Error("Realized proceeds are needed to settle the eligible creator fee.");
      return saveCopy(owner, {
        ...copy,
        status: "stopped",
        pendingTargetBps: undefined,
        creatorPaidAtoms: (BigInt(copy.creatorPaidAtoms) + fee).toString(),
        chargedProfitAtoms: (BigInt(copy.chargedProfitAtoms) + fee * 10n).toString(),
        positions:
          fee === 0n
            ? copy.positions
            : copy.positions.map((p) =>
                p.symbol === "USDC"
                  ? { ...p, valueAtoms: (BigInt(p.valueAtoms) - fee).toString() }
                  : p,
              ),
        events: event(copy, "Copying stopped · positions remain open", "settled"),
      });
    },
    sellCopy(owner: string, id: string) {
      const copy = findCopy(owner, id);
      if (copy.status !== "stopped")
        throw new Error("Stop copying before selling retained positions.");
      const stock = BigInt(copy.positions.find((p) => p.symbol === "WETH")?.valueAtoms ?? "0");
      if (!stock) return copy;
      return saveCopy(owner, {
        ...copy,
        positions: [
          { symbol: "USDC", valueAtoms: (copyValue(copy) - (stock * 5n) / 10_000n).toString() },
        ],
        events: event(copy, "WETH sold manually · no creator profit fee", "settled"),
      });
    },
    withdrawCopy(owner: string, id: string) {
      const copy = findCopy(owner, id);
      if (copy.status !== "stopped" || copy.positions.some((p) => p.symbol !== "USDC"))
        throw new Error("Stop copying and sell open positions before withdrawing all cash.");
      const value = copyValue(copy) + BigInt(copy.gasRemainingAtoms);
      if (value === 0n) return copy;
      deps.credit(owner, "personal", value);
      return saveCopy(owner, {
        ...copy,
        positions: [],
        gasRemainingAtoms: "0",
        events: event(copy, "Cash returned to Personal", "settled"),
      });
    },
    reset() {
      timers.forEach((list) => list.forEach(clearTimeout));
      timers.clear();
      accounts.clear();
      observations.clear();
      quotes.clear();
      comments.clear();
      allocations.clear();
      for (const [id, a] of initialAllocations()) allocations.set(id, a);
      profiles.clear();
      const current = deps.now();
      for (const p of [
        fixture(1, "The long view", "Alice", [84, 212, 468, 1240], current),
        fixture(2, "Steady conviction", "Mika", [-32, 96, 284, 815], current),
        fixture(3, "Across the horizon", "Noor", [112, -46, 325, 1628], current, false),
      ])
        profiles.set(p.id, p);
      emit();
    },
  };
  return api;
}

export const demoStrategies = createDemoStrategyService({
  now: () => Date.now(),
  observePublisher: (owner) => swapDemo.observePublisher(owner),
  balance: (owner, scope) => swapDemo.balance(owner, scope),
  debit: (owner, scope, amount) => swapDemo.debit(owner, scope, amount),
  credit: (owner, scope, amount) => swapDemo.credit(owner, scope, amount),
});
