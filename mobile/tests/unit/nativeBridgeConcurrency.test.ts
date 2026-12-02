import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo";
import { createEarnDepositService } from "@/services/earn/depositJourney";
import { vaultDepositSnapshot } from "../support/vaultDeposit";
import {
  getStoredSigner,
  getStoredSwapSigner,
  getStoredEarnDepositSigner,
  getStoredWalletRecoverySigner,
  getStoredEarnBalanceSigner,
} from "@/services/wallet/nativeBridge";
jest.mock("expo", () => ({ requireOptionalNativeModule: jest.fn() }));
const originalOS = Platform.OS;
const originalVersion = Platform.Version;
afterEach(() => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: originalOS });
  Object.defineProperty(Platform, "Version", { configurable: true, value: originalVersion });
});
const tick = async () => {
  for (let i = 0; i < 15; i++) await Promise.resolve();
};
test("iOS v3 admission is independent of the Android legacy prepare method", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "ios" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: "18.0" });
  const raw = vaultDepositSnapshot(1);
  const native = {
    getCapabilities: jest.fn().mockResolvedValue({
      contractVersion: 1,
      available: true,
      earnVaultContractVersion: 3,
      earnVaultPolicies: [
        {
          executionPolicyId: raw.descriptor.executionPolicyId,
          chainId: 1,
          family: "erc4626",
          actions: ["deposit", "withdraw", "private-payout", "private-return", "gas-bootstrap"],
        },
      ],
    }),
    prepareEarnDepositV3: jest.fn(),
    findEarnDepositV3: jest.fn(),
    confirmEarnDeposit: jest.fn(),
    getEarnDepositStatus: jest.fn().mockResolvedValue(raw),
    resumeEarnDeposit: jest.fn().mockResolvedValue(raw),
    cancelEarnDeposit: jest.fn(),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const bridge = getStoredEarnDepositSigner();
  expect(bridge).not.toBeNull();
  expect(await bridge!.supportsEarnVault!(raw.descriptor)).toBe(true);
  expect(await bridge!.supportsEarnVault!({ ...raw.descriptor, chainId: 8453 })).toBe(false);
  const service = createEarnDepositService(() => bridge);
  expect(await service.available("ethereum-usdc")).toBe(false);
  expect(
    await service.readable!({ vault: raw.vault, descriptor: raw.descriptor, name: "Saved vault" }),
  ).toBe(true);
  await expect(bridge!.getEarnDepositStatus("wallet", raw.journeyId)).resolves.toMatchObject({
    version: 3,
  });
  await expect(
    bridge!.resumeEarnDeposit("wallet", raw.journeyId, raw.revision),
  ).resolves.toMatchObject({ version: 3 });
});
test("cancelling a balance operation preserves reads while explicit wallet lock revokes them", () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  let readsUnlocked = true;
  const native = {
    getCapabilities: jest.fn(),
    readEarnBalance: jest.fn(),
    cancelWalletOperation: jest.fn(),
    lock: jest.fn(() => {
      readsUnlocked = false;
    }),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  getStoredEarnBalanceSigner()!.lock();
  expect(readsUnlocked).toBe(true);
  expect(native.cancelWalletOperation).toHaveBeenCalledTimes(1);
  getStoredSigner()!.lock();
  expect(readsUnlocked).toBe(false);
  expect(native.lock).toHaveBeenCalledTimes(1);
});
test("old native builds can resume legacy sales but cannot start a public-payout sale under the private UI", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  const native = {
    getCapabilities: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, available: true, swaps: true }),
    startSell: jest.fn(),
    sellSwapHolding: jest.fn(),
    resumeSwap: jest.fn().mockResolvedValue({ phase: "PAUSED" }),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const signer = getStoredSwapSigner()!;
  await expect(signer.startSell("https://backend.test")).rejects.toThrow();
  await expect(signer.sellSwapHolding("saved-holding", "https://backend.test")).rejects.toThrow();
  expect(native.startSell).not.toHaveBeenCalled();
  expect(native.sellSwapHolding).not.toHaveBeenCalled();
  await expect(signer.resumeSwap("https://backend.test")).resolves.toEqual({ phase: "PAUSED" });
});
test("an older native build can read saved deposits but cannot prepare a new distributed deposit", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  const native = {
    getCapabilities: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, available: true, earnDepositJourney: true }),
    prepareEarnDeposit: jest.fn(),
    resumeEarnDeposit: jest.fn(),
    confirmEarnDeposit: jest.fn(),
    getEarnDepositStatus: jest.fn().mockResolvedValue({ phase: "paused" }),
    cancelEarnDeposit: jest.fn(),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const signer = getStoredEarnDepositSigner()!;
  await expect(signer.getEarnDepositStatus("wallet", "saved")).resolves.toEqual({
    phase: "paused",
  });
  await expect(
    signer.prepareEarnDeposit("wallet", "robinhood-usdg", "3000000", null),
  ).rejects.toThrow(/updated native app/);
  expect(native.prepareEarnDeposit).not.toHaveBeenCalled();
});
test("private deposit funding reads require the native capability and its matching method", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  const capabilities = {
    contractVersion: 1,
    available: true,
    earnDepositJourney: true,
    earnDepositPrivateFunding: false,
  };
  const native = {
    getCapabilities: jest.fn(async () => capabilities),
    prepareEarnDeposit: jest.fn(),
    resumeEarnDeposit: jest.fn(),
    confirmEarnDeposit: jest.fn(),
    getEarnDepositStatus: jest.fn(),
    cancelEarnDeposit: jest.fn(),
    readEarnDepositFundingBalance: jest.fn().mockResolvedValue({ totalAtoms: "5000000" }),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const signer = getStoredEarnDepositSigner()!;
  await expect(signer.readEarnDepositFundingBalance({ walletId: "wallet" })).resolves.toBeNull();
  expect(native.readEarnDepositFundingBalance).not.toHaveBeenCalled();
  capabilities.earnDepositPrivateFunding = true;
  await expect(signer.readEarnDepositFundingBalance({ walletId: "wallet" })).resolves.toEqual({
    totalAtoms: "5000000",
  });
  expect(native.readEarnDepositFundingBalance).toHaveBeenCalledWith({ walletId: "wallet" });
  jest
    .mocked(requireOptionalNativeModule)
    .mockReturnValue({ ...native, readEarnDepositFundingBalance: undefined });
  await expect(
    getStoredEarnDepositSigner()!.readEarnDepositFundingBalance({ walletId: "wallet" }),
  ).rejects.toThrow(/updated native app/);
});
test("recovery snapshots stay readable during discovery and pause interrupts its native lane", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const native = {
    getCapabilities: jest.fn().mockResolvedValue({
      contractVersion: 1,
      available: true,
      walletRecovery: true,
      walletDiscovery: true,
    }),
    discoverWallets: jest.fn(() => pending),
    getWalletRecoveryStatus: jest.fn().mockResolvedValue({ phase: "discovering" }),
    syncWalletRecovery: jest.fn(),
    cancelWalletDiscovery: jest.fn().mockResolvedValue({ phase: "paused" }),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const signer = getStoredWalletRecoverySigner()!;
  const discovery = signer.discoverWallets("wallet", 256);
  const interrupted = expect(discovery).rejects.toThrow(/cancelled/);
  await tick();
  try {
    await Promise.all([
      signer.getWalletRecoveryStatus("wallet"),
      signer.getWalletRecoveryStatus("wallet"),
    ]);
    expect(native.getWalletRecoveryStatus).toHaveBeenCalledTimes(1);
    const sync = signer.syncWalletRecovery("wallet");
    const dropped = expect(sync).rejects.toThrow(/cancelled/);
    await tick();
    await expect(signer.cancelWalletDiscovery("wallet")).resolves.toEqual({ phase: "paused" });
    await dropped;
    expect(native.syncWalletRecovery).not.toHaveBeenCalled();
  } finally {
    finish({ phase: "paused" });
    await interrupted;
  }
});
test("older native capabilities cannot execute the new recovery APIs", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  const native = {
    getCapabilities: jest.fn().mockResolvedValue({ contractVersion: 1, available: true }),
    syncWalletRecovery: jest.fn(),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  await expect(getStoredWalletRecoverySigner()!.syncWalletRecovery("wallet")).rejects.toThrow(
    /unavailable/,
  );
  expect(native.syncWalletRecovery).not.toHaveBeenCalled();
});
test("deposit progress reads run during preparation while other mutations stay serialized", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const native = {
    getCapabilities: jest.fn().mockResolvedValue({
      contractVersion: 1,
      available: true,
      earnDepositJourney: true,
      earnDepositDistribution: true,
    }),
    prepareEarnDeposit: jest.fn(() => pending),
    resumeEarnDeposit: jest.fn(),
    confirmEarnDeposit: jest.fn().mockResolvedValue({ phase: "funding" }),
    getEarnDepositStatus: jest.fn().mockResolvedValue({ phase: "preparing" }),
    cancelEarnDeposit: jest.fn(),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const signer = getStoredEarnDepositSigner()!;
  const preparation = signer.prepareEarnDeposit("wallet", "robinhood-usdg", "3000000", null);
  await tick();
  const status = signer.getEarnDepositStatus("wallet", "journey");
  const nextMutation = signer.confirmEarnDeposit("wallet", "journey", 2);
  try {
    await tick();
    expect(native.getEarnDepositStatus).toHaveBeenCalledTimes(1);
    expect(native.confirmEarnDeposit).not.toHaveBeenCalled();
  } finally {
    finish({ phase: "review" });
    await Promise.all([preparation, status, nextMutation]);
  }
});
test("deposit status coalesces and journey cancellation interrupts a pending confirmation", async () => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: "android" });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 35 });
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const native = {
    getCapabilities: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, available: true, earnDepositJourney: true }),
    prepareEarnDeposit: jest.fn(),
    resumeEarnDeposit: jest.fn(),
    confirmEarnDeposit: jest.fn(() => pending),
    getEarnDepositStatus: jest.fn().mockResolvedValue({ phase: "funding" }),
    cancelEarnDeposit: jest.fn().mockResolvedValue({ phase: "paused", pauseReason: "cancelled" }),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const a = getStoredEarnDepositSigner()!,
    b = getStoredEarnDepositSigner()!;
  await Promise.all([
    a.getEarnDepositStatus("wallet", "journey"),
    b.getEarnDepositStatus("wallet", "journey"),
  ]);
  expect(native.getEarnDepositStatus).toHaveBeenCalledTimes(1);
  const confirm = a.confirmEarnDeposit("wallet", "journey", 2);
  const rejected = expect(confirm).rejects.toThrow(/cancelled/);
  await tick();
  await expect(b.cancelEarnDeposit("wallet", "journey", 2)).resolves.toEqual({
    phase: "paused",
    pauseReason: "cancelled",
  });
  expect(native.cancelEarnDeposit).toHaveBeenCalledTimes(1);
  finish({ phase: "funding" });
  await rejected;
});
test.each([
  ["android", "getMainnetPortfolio"],
  ["ios", "getMainnetPortfolio"],
  ["android", "getCachedMainnetPortfolio"],
] as const)("%s coordinates %s calls across separate adapters", async (os, method) => {
  Object.defineProperty(Platform, "OS", { configurable: true, value: os });
  Object.defineProperty(Platform, "Version", { configurable: true, value: 30 });
  let finish!: (value: unknown) => void;
  const observation = new Promise((resolve) => {
    finish = resolve;
  });
  const native = {
    getCapabilities: jest
      .fn()
      .mockResolvedValue({ contractVersion: 1, available: true, walletStorage: true, swaps: true }),
    getMainnetPortfolio: jest.fn(() => observation),
    getCachedMainnetPortfolio: jest.fn(() => observation),
    getSwapStatus: jest.fn().mockResolvedValue({ phase: "NONE" }),
    startSwap: jest.fn().mockResolvedValue({ phase: "PAUSED" }),
    lock: jest.fn(),
  };
  jest.mocked(requireOptionalNativeModule).mockReturnValue(native);
  const a = getStoredSwapSigner()!;
  const b = getStoredSwapSigner()!;
  const first = a[method]!();
  const duplicate = b[method]!();
  await tick();
  expect(native[method]).toHaveBeenCalledTimes(1);
  const status = b.getSwapStatus("gateway");
  const start = a.startSwap("target", "4000000", "gateway");
  await tick();
  expect(native.startSwap).not.toHaveBeenCalled();
  finish({ totalAtoms: "4" });
  await Promise.all([first, duplicate, status, start]);
  expect(native.startSwap).toHaveBeenCalledTimes(1);
  expect(native.startSwap.mock.invocationCallOrder[0]).toBeLessThan(
    native.getSwapStatus.mock.invocationCallOrder[0]!,
  );
  getStoredSigner()!.lock();
  expect(native.lock).toHaveBeenCalledTimes(1);
});
