import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { Linking } from "react-native";
import { AppRoot } from "@/application/AppRoot";
import { createStoredWalletAccess } from "@/services/wallet/storedAccess";
import { defaultPreferences } from "@/domain/preferences";
import { swapDemo } from "@/features/swap/demo/swapDemo";
import { demoStrategies } from "@/services/demo/strategies";
import { demoVaults } from "@/services/demo/vaults";

const address = "0x" + "1".repeat(40);
const walletId = "7aafcc2e-0891-4e31-a7d4-03780d7b4f12";
beforeEach(() => {
  process.env.EXPO_PUBLIC_SWAP_DEMO = "1";
  swapDemo.reset(undefined, { sampleHoldings: true });
  demoStrategies.reset();
  demoVaults.reset();
  jest.spyOn(Linking, "getInitialURL").mockResolvedValue(null);
});
afterEach(() => {
  demoStrategies.reset();
  swapDemo.reset();
  demoVaults.reset();
  delete process.env.EXPO_PUBLIC_SWAP_DEMO;
  jest.restoreAllMocks();
  jest.useRealTimers();
});
async function open() {
  const ready = {
    status: "ready",
    walletId,
    accounts: [{ accountIndex: 0, address, chainId: 10143 }],
  };
  const native = {
    getSwapDeposit: jest.fn().mockResolvedValue({ fundingAddress: address }),
    getWalletState: jest.fn().mockResolvedValue(ready),
    openWallet: jest.fn().mockResolvedValue(ready),
    createWallet: jest.fn(),
    backupWallet: jest.fn(),
    restoreWallet: jest.fn(),
    lock: jest.fn(),
  };
  render(
    <AppRoot
      accessService={createStoredWalletAccess(() => native)}
      earnWalletService={{
        load: jest.fn().mockResolvedValue({ status: "absent" }),
        prepare: jest.fn(),
        cancel: jest.fn(),
      }}
      accountDependencies={{
        clipboard: { copy: jest.fn() },
        store: {
          load: jest.fn().mockResolvedValue(defaultPreferences),
          save: jest.fn(),
          clear: jest.fn(),
        },
      }}
    />,
  );
  fireEvent.press(await screen.findByRole("button", { name: "Continue with passkey" }));
  fireEvent.press(await screen.findByRole("button", { name: "Strategies tab" }));
}
async function profile() {
  await open();
  fireEvent.press(await screen.findByRole("tab", { name: "Discover" }));
  fireEvent.press(await screen.findByRole("button", { name: "Open strategy The long view" }));
}

test("discovery profiles and free-follow notifications keep publisher investments hidden", async () => {
  await profile();
  expect(await screen.findByText("Alice")).toBeVisible();
  expect(screen.queryByText(/WETH|AMZN|Allocation|\/mo|trial/i)).toBeNull();
  expect(screen.queryByText(/demo/i)).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Follow for free" }));
  expect(screen.getByRole("button", { name: "Following" })).toBeVisible();
  fireEvent.press(screen.getByRole("tab", { name: "Proof" }));
  expect(screen.getByText("Proof pending")).toBeVisible();
  expect(screen.queryByText(/0x[0-9a-f]{40}/i)).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back" }));
  fireEvent.press(await screen.findByRole("tab", { name: "Following" }));
  expect(screen.getByRole("button", { name: "Open strategy The long view" })).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Home tab" }));
  fireEvent.press(await screen.findByRole("button", { name: "Notifications" }));
  expect(
    await screen.findByRole("button", { name: "The long view performance, unread" }),
  ).toBeVisible();
  expect(screen.queryByText(/WETH|AMZN|Allocation/i)).toBeNull();
});

test("publisher consent precedes activation and explicit funding opens an empty separate area", async () => {
  await open();
  fireEvent.press(await screen.findByRole("button", { name: "Your strategy" }));
  fireEvent.changeText(screen.getByLabelText("Strategy name"), "Quiet conviction");
  expect(screen.getByRole("button", { name: "Enable Publisher area" })).toBeDisabled();
  fireEvent.press(screen.getByRole("checkbox", { name: "I agree to Publisher monitoring" }));
  fireEvent.press(screen.getByRole("button", { name: "Enable Publisher area" }));
  expect(screen.getByText("Quiet conviction")).toBeVisible();
  expect(screen.getByText("Building your record")).toBeVisible();
  fireEvent.changeText(screen.getByLabelText("Publisher funding amount in USDC"), "100");
  fireEvent.press(screen.getByRole("button", { name: "Fund Publisher area" }));
  expect(screen.getByText("100 USDC available")).toBeVisible();
  expect(swapDemo.balance(walletId, "personal")).toBe(150_000_000n);
  fireEvent.press(screen.getByRole("button", { name: "Invest in Publisher area" }));
  expect(await screen.findByRole("tab", { name: "Publisher", selected: true })).toBeVisible();
  expect(await screen.findByText("Balance 100")).toBeVisible();
});

test("copying reviews permissions, retains positions on stop, and supports manual sale", async () => {
  await profile();
  fireEvent.press(screen.getByRole("button", { name: "Start copying" }));
  fireEvent.changeText(await screen.findByLabelText("Copy budget in USDC"), "100");
  expect(screen.getByRole("button", { name: "Review copying" })).toBeDisabled();
  fireEvent.press(
    screen.getByRole("checkbox", { name: "Allow limited trading from my copy account" }),
  );
  fireEvent.press(screen.getByRole("button", { name: "Review copying" }));
  expect(screen.getByText("0.15 USDC")).toBeVisible();
  expect(screen.getByText(/10% of eligible net realized profit/)).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Approve and start copying" }));
  expect(await screen.findByText("Your copied positions")).toBeVisible();
  expect(screen.getByText("WETH")).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Stop copying" }));
  expect(screen.getByText(/Your positions stay open/)).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Confirm stop" }));
  expect(screen.getByText("Copying stopped")).toBeVisible();
  expect(screen.getByText("WETH")).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Sell retained positions" }));
  fireEvent.press(screen.getByRole("button", { name: "Confirm manual sale" }));
  expect(screen.queryByText("WETH")).toBeNull();
  expect(screen.getByRole("button", { name: "Withdraw cash to Personal" })).toBeEnabled();
});

test("a failed adjustment shows its reason and a retry settles once", async () => {
  await profile();
  jest.useFakeTimers();
  await act(async () => {
    const q = demoStrategies.reviewCopy(walletId, 1, 100_000_000n, 10, true);
    demoStrategies.confirmCopy(walletId, q.id);
  });
  fireEvent.press(await screen.findByRole("button", { name: "Manage copying" }));
  await act(() => jest.advanceTimersByTimeAsync(16_000));
  expect(await screen.findByText(/Price moved 1.2%/)).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Retry adjustment" }));
  expect(screen.getByText(/fresh quote still exceeds/)).toBeVisible();
  fireEvent.press(screen.getByRole("button", { name: "Review manual adjustment" }));
  fireEvent.changeText(screen.getByLabelText("Manual adjustment slippage percent"), "0.3");
  fireEvent.press(screen.getByRole("button", { name: "Confirm manual adjustment" }));
  expect(screen.queryByRole("button", { name: "Retry adjustment" })).toBeNull();
  expect(screen.getByText("Allocation adjusted to 70% WETH · 30% USDC")).toBeVisible();
  jest.useRealTimers();
});
