import { createDemoStrategyService } from "@/services/demo/strategies";
import { creatorFeeAtoms } from "@/domain/strategyDemo";
import {
  swapDemo,
  demoSwapBridge,
  demoTokens,
  demoPortfolioSnapshot,
} from "@/features/swap/demo/swapDemo";
import { demoVaults } from "@/services/demo/vaults";

const owner = "wallet-a";
let now = 1_798_000_000_000;
const cash = new Map<string, bigint>();
let observation = { valueAtoms: "0", capitalInAtoms: "0", capitalOutAtoms: "0" };
const key = (wallet: string, scope: string) => `${wallet}:${scope}`;
function service() {
  return createDemoStrategyService({
    now: () => now,
    observePublisher: () => observation,
    balance: (wallet, scope) => cash.get(key(wallet, scope)) ?? 0n,
    debit: (wallet, scope, amount) => {
      const id = key(wallet, scope);
      const value = cash.get(id) ?? 0n;
      if (value < amount) throw new Error("Not enough USDC.");
      cash.set(id, value - amount);
    },
    credit: (wallet, scope, amount) => {
      const id = key(wallet, scope);
      cash.set(id, (cash.get(id) ?? 0n) + amount);
    },
  });
}
beforeEach(() => {
  process.env.EXPO_PUBLIC_SWAP_DEMO = "1";
  now = 1_798_000_000_000;
  cash.clear();
  observation = { valueAtoms: "0", capitalInAtoms: "0", capitalOutAtoms: "0" };
  cash.set(key(owner, "personal"), 250_000_000n);
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  delete process.env.EXPO_PUBLIC_SWAP_DEMO;
});

test("public reports and follower notifications never disclose investments", () => {
  const s = service();
  const report = s.publicDetail(1)!;
  expect(report.returns["30d"]).toBe(1240);
  const text = JSON.stringify(report);
  expect(text).not.toMatch(
    /WETH|USDC|0x[0-9a-f]{40}|weight|quantity|balance|portfolioValue|transactionHash/,
  );
  s.follow(owner, 1);
  expect(s.account(owner).following).toEqual([1]);
  expect(JSON.stringify(s.feed(owner, true))).not.toMatch(/WETH|USDC|0x[0-9a-f]{40}|allocation/);
  expect(cash.get(key(owner, "personal"))).toBe(250_000_000n);
});

test("publisher activation requires disclosure consent and funding stays separate", () => {
  const s = service();
  expect(() => s.activatePublisher(owner, "My strategy", false)).toThrow(/consent/i);
  s.activatePublisher(owner, "My strategy", true);
  const publisher = s.account(owner).publisher!;
  expect(s.publicDetail(publisher.id)!.returns["30d"]).toBeNull();
  s.fundPublisher(owner, 100_000_000n);
  expect(cash.get(key(owner, "personal"))).toBe(150_000_000n);
  expect(cash.get(key(owner, "publisher"))).toBe(100_000_000n);
  expect(s.account("wallet-b").publisher).toBeNull();
  expect(() => s.fundPublisher(owner, 200_000_000n)).toThrow();
  expect(cash.get(key(owner, "publisher"))).toBe(100_000_000n);
});

test("an activated publisher gets fresh hourly coverage without fabricated history", () => {
  const s = service();
  const p = s.activatePublisher(owner, "New record", true);
  observation = { valueAtoms: "99900000", capitalInAtoms: "100000000", capitalOutAtoms: "0" };
  now += 3_600_000;
  jest.advanceTimersByTime(3_600_000);
  const report = s.publicDetail(p.id)!;
  expect(report.reportAt).toBe(now);
  expect(report.coverageStart).toBe(p.activatedAt);
  expect(report.returns["30d"]).toBeNull();
  expect(report.proofStatus).toBe("pending");
  const previous = s.feed(owner, false).find((e) => e.strategyId === p.id)!.id;
  now += 3_600_000;
  jest.advanceTimersByTime(3_600_000);
  expect(s.feed(owner, false).find((e) => e.strategyId === p.id)!.id).not.toBe(previous);
  s.reset();
});

test("copying needs permission and full Base eligibility before any funds move", () => {
  const s = service();
  expect(() => s.reviewCopy(owner, 1, 100_000_000n, 50, false)).toThrow(/permission/i);
  expect(() => s.reviewCopy(owner, 3, 100_000_000n, 50, true)).toThrow(/Base/i);
  expect(() => s.reviewCopy(owner, 1, 100_000_000n, 0, true)).toThrow(/slippage/i);
  expect(() => s.reviewCopy(owner, 1, 300_000_000n, 50, true)).toThrow(/USDC/i);
  expect(s.account(owner).copies).toEqual([]);
});

test("copy approval adopts current percentages and duplicate confirmation cannot spend again", () => {
  const s = service();
  const quote = s.reviewCopy(owner, 1, 100_000_000n, 50, true);
  expect(quote.gasAllowanceAtoms).toBe("150000");
  expect(quote.tradeFeeAtoms).toBe("30000");
  const copy = s.confirmCopy(owner, quote.id);
  expect(copy.positions.map((p) => p.symbol)).toEqual(["WETH", "USDC"]);
  expect(copy.positions[0]!.valueAtoms).toBe("59982000");
  expect(copy.positions[1]!.valueAtoms).toBe("39988000");
  expect(s.confirmCopy(owner, quote.id).id).toBe(copy.id);
  expect(cash.get(key(owner, "personal"))).toBe(149_850_000n);
  expect(s.account("wallet-b").copies).toEqual([]);
});

test("expired and foreign reviews cannot create copy accounts", () => {
  const s = service();
  const quote = s.reviewCopy(owner, 1, 100_000_000n, 50, true);
  expect(() => s.confirmCopy("wallet-b", quote.id)).toThrow();
  now += 60_001;
  expect(() => s.confirmCopy(owner, quote.id)).toThrow(/expired/i);
  expect(s.account(owner).copies).toEqual([]);
});

test("confirmed adjustments run without a screen and failed trades charge no application fee", () => {
  const s = service();
  const quote = s.reviewCopy(owner, 1, 100_000_000n, 50, true);
  const id = s.confirmCopy(owner, quote.id).id;
  jest.advanceTimersByTime(8_000);
  const changed = s.account(owner).copies[0]!;
  expect(changed.events[0]!.status).toBe("settled");
  expect(changed.targetBps).toBe(5000);
  const fees = changed.tradeFeesAtoms;
  jest.advanceTimersByTime(8_000);
  const failed = s.account(owner).copies[0]!;
  expect(failed.events[0]!.status).toBe("failed");
  expect(failed.events[0]!.reason).toMatch(/slippage/i);
  expect(failed.tradeFeesAtoms).toBe(fees);
  s.retryCopy(owner, id);
  const settled = s.account(owner).copies[0]!;
  expect(settled.targetBps).toBe(7000);
  const after = JSON.stringify(settled);
  s.retryCopy(owner, id);
  expect(JSON.stringify(s.account(owner).copies[0])).toBe(after);
});

test("stopping retains positions, cancels future work and charges no creator fee on later sales", () => {
  const s = service();
  const id = s.confirmCopy(owner, s.reviewCopy(owner, 1, 100_000_000n, 50, true).id).id;
  const positions = s.account(owner).copies[0]!.positions;
  s.stopCopy(owner, id);
  jest.advanceTimersByTime(60_000);
  const stopped = s.account(owner).copies[0]!;
  expect(stopped.status).toBe("stopped");
  expect(stopped.positions).toEqual(positions);
  expect(() => s.retryCopy(owner, id)).toThrow(/stopped/i);
  s.sellCopy(owner, id);
  expect(s.account(owner).copies[0]!.positions.map((p) => p.symbol)).toEqual(["USDC"]);
  expect(s.account(owner).copies[0]!.creatorPaidAtoms).toBe("0");
  s.withdrawCopy(owner, id);
  expect(s.account(owner).copies[0]!.positions).toEqual([]);
  expect(cash.get(key(owner, "personal"))! > 249_000_000n).toBe(true);
});

test.each([
  [100_000_000n, 120_000_000n, 0n, 0n],
  [100_000_000n, 40_000_000n, 0n, 6_000_000n],
  [100_000_000n, 0n, 80_000_000n, 2_000_000n],
  [-20_000_000n, 0n, 0n, 0n],
])(
  "creator fees protect open losses and already charged cumulative profit",
  (realized, openLoss, charged, fee) => {
    expect(creatorFeeAtoms(realized, openLoss, charged)).toBe(fee);
  },
);

test("Personal and Publisher swap cash, holdings and in-flight completions stay separate", async () => {
  swapDemo.reset();
  swapDemo.bindWallet(owner);
  swapDemo.credit(owner, "publisher", 50_000_000n);
  swapDemo.selectScope("publisher");
  const started = demoSwapBridge.startSwap(demoTokens[0]!.address, "10000000", "");
  swapDemo.approve();
  swapDemo.selectScope("personal");
  expect(swapDemo.usdcAtoms()).toBe(250_000_000n);
  await jest.advanceTimersByTimeAsync(60_000);
  await started;
  expect(swapDemo.usdcAtoms()).toBe(250_000_000n);
  expect((await demoSwapBridge.getSwapHoldings("")).holdings).toEqual([]);
  swapDemo.selectScope("publisher");
  expect(swapDemo.usdcAtoms()).toBe(40_000_000n);
  expect((await demoSwapBridge.getSwapHoldings("")).holdings).toHaveLength(1);
  swapDemo.reset();
});

test("a larger approved slippage limit can fill the second confirmed adjustment", () => {
  const s = service();
  s.confirmCopy(owner, s.reviewCopy(owner, 1, 100_000_000n, 150, true).id);
  jest.advanceTimersByTime(16_000);
  const copy = s.account(owner).copies[0]!;
  expect(copy.targetBps).toBe(7000);
  expect(copy.events[0]!.status).toBe("settled");
});

test("Publisher vaults and receiving details start separate from Personal fixtures", () => {
  swapDemo.reset(undefined, { sampleHoldings: true });
  demoVaults.reset();
  const address = "0x" + "1".repeat(40);
  const personal = demoPortfolioSnapshot(owner, address);
  expect(personal.positions).toHaveLength(4);
  swapDemo.selectScope("publisher");
  const publisher = demoPortfolioSnapshot(owner, address);
  expect(publisher.positions).toEqual([]);
  expect(publisher.ownedAssets).toEqual([]);
  expect(publisher.fundingAddress).not.toBe(personal.fundingAddress);
  expect(publisher.totalAtoms).toBe("0");
  const vaultOwner = swapDemo.vaultOwner(owner, address);
  const q = demoVaults.reviewDeposit(vaultOwner, "demo-aave-usdc", "25000000", "50000000");
  demoVaults.confirmDeposit(vaultOwner, q.id, "50000000");
  expect(demoPortfolioSnapshot(owner, address).positions).toHaveLength(1);
  expect(demoPortfolioSnapshot(owner, address).positions?.[0]!.valueUsdcAtoms).toBe("24975000");
  swapDemo.selectScope("personal");
  expect(demoPortfolioSnapshot(owner, address).positions).toHaveLength(4);
  swapDemo.reset();
  demoVaults.reset();
});

test("a holding reference from Personal cannot sell a Publisher holding", async () => {
  swapDemo.reset(undefined, { sampleHoldings: true });
  const held = await demoSwapBridge.getSwapHoldings("");
  const reference = held.holdings[0]!.batches[0]!.id;
  swapDemo.selectScope("publisher");
  swapDemo.credit("default", "publisher", 20_000_000n);
  const purchase = demoSwapBridge.startSwap(held.holdings[0]!.token, "10000000", "");
  swapDemo.approve();
  await jest.advanceTimersByTimeAsync(60_000);
  await purchase;
  swapDemo.dismiss();
  await expect(demoSwapBridge.sellSwapHolding(reference, "")).rejects.toThrow(/account|scope/i);
  expect(swapDemo.sheet()).toBeNull();
  swapDemo.reset();
});

test("each strategy supplies its own current allocation and stale reviews require reacceptance", () => {
  const s = service();
  const q = s.reviewCopy(owner, 2, 100_000_000n, 50, true);
  expect(s.confirmCopy(owner, q.id).targetBps).toBe(3000);
  const stale = s.reviewCopy(owner, 1, 50_000_000n, 50, true);
  cash.set(key("second", "personal"), 100_000_000n);
  s.confirmCopy("second", s.reviewCopy("second", 1, 50_000_000n, 50, true).id);
  jest.advanceTimersByTime(8_000);
  expect(() => s.confirmCopy(owner, stale.id)).toThrow(/allocation.*changed/i);
  const fresh = s.reviewCopy(owner, 1, 50_000_000n, 50, true);
  expect(s.confirmCopy(owner, fresh.id).targetBps).toBe(5000);
});

test("manual recovery can explicitly accept a larger slippage limit and weekly eligible fees settle once", () => {
  const s = service();
  const id = s.confirmCopy(owner, s.reviewCopy(owner, 1, 100_000_000n, 10, true).id).id;
  jest.advanceTimersByTime(16_000);
  jest.advanceTimersByTime(7 * 86_400_000);
  expect(() => s.retryCopy(owner, id)).toThrow(/slippage/i);
  s.retryCopy(owner, id, 30);
  expect(s.account(owner).copies[0]!.slippageBps).toBe(30);
  expect(s.account(owner).copies[0]!.targetBps).toBe(7000);
  jest.advanceTimersByTime(7 * 86_400_000);
  const paid = BigInt(s.account(owner).copies[0]!.creatorPaidAtoms);
  expect(paid > 0n).toBe(true);
  jest.advanceTimersByTime(7 * 86_400_000);
  expect(BigInt(s.account(owner).copies[0]!.creatorPaidAtoms)).toBe(paid);
  s.reset();
});
