import {
  supportedFundingNetworks,
  fundingCapabilityService,
} from "@/services/wallet/fundingCapabilities";
import { getSignerCapabilities } from "@/services/wallet/nativeBridge";
jest.mock("@/services/wallet/nativeBridge", () => ({ getSignerCapabilities: jest.fn() }));

const capabilities = (fundingChainIds: number[]) => ({
  fundingContractVersion: 2,
  fundingChainIds,
});
let epoch = 2000000000000;
beforeEach(() => {
  epoch += 31000;
  jest.spyOn(Date, "now").mockReturnValue(epoch);
  jest.mocked(getSignerCapabilities).mockResolvedValue({
    contractVersion: 1,
    available: true,
    walletStorage: true,
    backup: true,
    transfers: true,
    swaps: true,
    fundingContractVersion: 2,
    fundingChainIds: [143, 8453, 42161],
  });
});
afterEach(() => jest.restoreAllMocks());
test("funding choices require the native and backend intersection", () => {
  expect(
    supportedFundingNetworks(capabilities([143, 8453, 42161]), capabilities([143, 42161])).map(
      (network) => network.chainId,
    ),
  ).toEqual([143, 42161]);
});
test("old hosts and absent backend capability remain Monad only", () => {
  expect(
    supportedFundingNetworks({}, capabilities([143, 8453, 42161])).map(
      (network) => network.chainId,
    ),
  ).toEqual([143]);
  expect(
    supportedFundingNetworks(capabilities([143, 8453, 42161]), {}).map(
      (network) => network.chainId,
    ),
  ).toEqual([143]);
});
test("unqualified and disjoint networks cannot appear as deposit choices", () => {
  expect(supportedFundingNetworks(capabilities([8453]), capabilities([42161]))).toEqual([]);
  expect(supportedFundingNetworks(capabilities([143, 1, 8453]), capabilities([143, 1]))).toEqual(
    [],
  );
});

test("only an absent legacy capability endpoint defaults to Monad", async () => {
  jest.spyOn(global, "fetch").mockResolvedValue({ status: 404, ok: false } as Response);
  expect((await fundingCapabilityService.networks()).map((network) => network.chainId)).toEqual([
    143,
  ]);
});
test("a failed capability endpoint does not guess that networks are enabled", async () => {
  jest.spyOn(global, "fetch").mockResolvedValue({ status: 503, ok: false } as Response);
  await expect(fundingCapabilityService.networks()).rejects.toThrow();
});

test("deposit networks and Ethereum admission share one fresh backend capability read", async () => {
  const fetcher = jest.spyOn(global, "fetch").mockResolvedValue({
    status: 200,
    ok: true,
    json: async () => ({
      fundingContractVersion: 2,
      fundingChainIds: [143, 8453],
      earnPrivateFundingVersion: 2,
      earnPrivateFundingProfileChainIds: [1],
    }),
  } as Response);
  await fundingCapabilityService.networks();
  expect(await fundingCapabilityService.ethereumPrivateFundingAvailable()).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

const permitCapabilities = (ids = [143, 8453, 42161, 43114]) => ({
  fundingContractVersion: 3,
  fundingChainIds: ids,
  fundingTransports: Object.fromEntries(
    ids.map((id) => [String(id), id === 43114 ? "biconomy-permit" : "pimlico-7702"]),
  ),
});
test("contract 3 admits Avalanche only through the native/backend transport intersection", () => {
  expect(
    supportedFundingNetworks(permitCapabilities(), permitCapabilities()).map((n) => n.chainId),
  ).toEqual([143, 8453, 42161, 43114]);
  expect(
    supportedFundingNetworks(capabilities([143, 8453, 42161]), permitCapabilities()).map(
      (n) => n.chainId,
    ),
  ).toEqual([143, 8453, 42161]);
  expect(
    supportedFundingNetworks(permitCapabilities(), capabilities([143, 8453, 42161])).map(
      (n) => n.chainId,
    ),
  ).toEqual([143, 8453, 42161]);
});
test("contract 3 requires exact transports and contract 2 cannot claim Avalanche", () => {
  const bad = permitCapabilities();
  bad.fundingTransports["43114"] = "pimlico-7702";
  expect(supportedFundingNetworks(permitCapabilities(), bad)).toEqual([]);
  expect(
    supportedFundingNetworks(permitCapabilities(), {
      ...permitCapabilities(),
      fundingTransports: {},
    }),
  ).toEqual([]);
  expect(supportedFundingNetworks(permitCapabilities(), capabilities([143, 43114]))).toEqual([]);
});
test("capability reads negotiate contract 3 while preserving Ethereum private qualification", async () => {
  jest.mocked(getSignerCapabilities).mockResolvedValue({
    ...(await getSignerCapabilities()),
    ...permitCapabilities(),
  } as Awaited<ReturnType<typeof getSignerCapabilities>>);
  const fetcher = jest.spyOn(global, "fetch").mockResolvedValue({
    status: 200,
    ok: true,
    json: async () => ({
      ...permitCapabilities(),
      earnPrivateFundingVersion: 2,
      earnPrivateFundingProfileChainIds: [1],
    }),
  } as Response);
  expect((await fundingCapabilityService.networks()).map((n) => n.chainId)).toContain(43114);
  expect(fetcher).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ headers: { "x-gizu-funding-contract": "3" } }),
  );
  expect(await fundingCapabilityService.ethereumPrivateFundingAvailable()).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("new withdrawals require matching contract and share the existing capability request", async () => {
  const local = {
    ...(await getSignerCapabilities()),
    ...permitCapabilities(),
    confidentialWithdrawalContractVersion: 2 as const,
  } as Awaited<ReturnType<typeof getSignerCapabilities>>;
  jest.mocked(getSignerCapabilities).mockResolvedValue(local);
  const fetcher = jest.spyOn(global, "fetch").mockResolvedValue({
    status: 200,
    ok: true,
    json: async () => ({ ...permitCapabilities(), confidentialWithdrawalContractVersion: 2 }),
  } as Response);
  const [funding, withdrawals] = await Promise.all([
    fundingCapabilityService.networks(),
    fundingCapabilityService.withdrawalNetworks(),
  ]);
  expect(withdrawals.map((n) => n.chainId)).toEqual([143, 8453, 42161, 43114]);
  expect(funding).toEqual(withdrawals);
  expect(fetcher).toHaveBeenCalledTimes(1);
  jest
    .mocked(getSignerCapabilities)
    .mockResolvedValue({ ...local, confidentialWithdrawalContractVersion: undefined });
  expect(await fundingCapabilityService.withdrawalNetworks()).toEqual([]);
});
test("legacy backend cannot admit new withdrawals even when its funding is compatible", async () => {
  jest.mocked(getSignerCapabilities).mockResolvedValue({
    ...(await getSignerCapabilities()),
    confidentialWithdrawalContractVersion: 2,
  });
  jest.spyOn(global, "fetch").mockResolvedValue({
    status: 200,
    ok: true,
    json: async () => capabilities([143, 8453, 42161]),
  } as Response);
  expect(await fundingCapabilityService.withdrawalNetworks()).toEqual([]);
});
