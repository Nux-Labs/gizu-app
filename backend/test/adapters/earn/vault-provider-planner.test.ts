import type { ReturnCandidate } from "../../../src/adapters/postgres/pg-vault-return-archive.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { verifyExitEvents } from "../../../src/adapters/earn/vault-provider-planner.ts";
import { owner, vault } from "../../fixtures/earn-vaults.ts";
test("exit proof requires both an exact vault burn and underlying transfer", () => {
  const descriptor = vault();
  const redeem = {
    action: "redeem" as const,
    sharesAtoms: "5",
    minAssetsAtoms: "9",
  };
  const events = [{ owner, receiver: owner, shares: 5n, assets: 10n }];
  assert.equal(
    verifyExitEvents(
      redeem,
      owner,
      events,
      [{ from: descriptor.address, to: owner, value: 10n }],
      descriptor,
    ),
    10n,
  );
  assert.throws(() =>
    verifyExitEvents(
      redeem,
      owner,
      events,
      [{ from: descriptor.address, to: owner, value: 12n }],
      descriptor,
    ),
  );
  assert.throws(() =>
    verifyExitEvents(
      { ...redeem, sharesAtoms: "6" },
      owner,
      events,
      [{ from: descriptor.address, to: owner, value: 10n }],
      descriptor,
    ),
  );
});

import {
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  parseAbi,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  VaultProviderPlanner,
  vaultReturnAuthorization,
} from "../../../src/adapters/earn/vault-provider-planner.ts";
import {
  ethereumUsdcAssetId,
  privateUsdcAssetId,
} from "../../../src/adapters/aurora/assets.ts";
import { ETHEREUM_PROFILE } from "../../../src/adapters/earn/vault.ts";
import { descriptorHash } from "../../../src/domain/earn-vaults.ts";
import type { ProviderPlanRequest } from "../../../src/http/routes/earn-vaults.routes.ts";
import type { PreparedPrivatePayout } from "../../../src/adapters/earn/private-payout.ts";
import type { NativeFusionBinding } from "../../../src/adapters/earn/fusion-native.ts";
const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
const hash = `0x${"99".repeat(32)}` as const,
  blockHash = `0x${"12".repeat(32)}` as const;
const unsigned = vault("erc4626", 1);
const eth = {
  ...unsigned,
  asset: {
    ...unsigned.asset,
    address: ETHEREUM_PROFILE.usdc.toLowerCase(),
    assetId: ethereumUsdcAssetId,
    symbol: "USDC" as const,
  },
};
eth.descriptorHash = descriptorHash(eth);
const common = {
  earnContractVersion: 3 as const,
  vault: {
    descriptorHash: eth.descriptorHash,
    vaultId: eth.vaultId,
    registryRevision: "1",
  },
  operationId: "vault-op",
  revision: 1,
  owner: signer.address,
  deadline: "1100",
};
const unsupported = async (): Promise<never> => {
  throw Error("unexpected provider call");
};
function services() {
  return {
    payout: { prepare: unsupported, prepareVault: unsupported },
    fusion: { quote: unsupported },
    gateway: { vaultReturnQuote: unsupported },
    client: (): PublicClient => {
      throw Error();
    },
    settlement: { sealVerifiedReturn: () => "settled-binding" },
    registryJson: () => "historical-manifest",
  };
}
test("gas planner uses Ethereum investment owner, exact USDC input and independently bounded native resolver cost", async () => {
  const input = {
    ...common,
    action: "gas-bootstrap" as const,
    maxUsdcAtoms: "50",
    inputUsdcAtoms: "45",
    minimumNativeAtoms: "100",
    maxGasFeeAtoms: "8",
    resolverGasPriceWei: "2",
    confidentialAccount: owner,
  };
  const planner = new VaultProviderPlanner(
    "02".repeat(32),
    {
      ...services(),
      fusion: {
        quote: async (request) => {
          assert.equal((request as { inputAtoms: string }).inputAtoms, "45");
          return {
            owner: signer.address,
            inputAtoms: "45",
            minimumEthWei: "105",
            deadline: "1100",
            expiresAt: 1060,
            executable: true,
            recoveryEnvelope: "fusion",
            resolverGasCostWei: "6",
            resolverProfitWei: "2",
          } as NativeFusionBinding;
        },
      },
    },
    () => 1000000,
  );
  assert.equal((await planner.plan(input, eth)).deadline, "1060");
  await assert.rejects(
    planner.plan({ ...input, maxGasFeeAtoms: "7" }, eth),
    /gas quote/,
  );
  await assert.rejects(
    planner.plan({ ...input, maxUsdcAtoms: "44" }, eth),
    /amount/,
  );
  await assert.rejects(planner.plan(input, vault()), /asset route/);
});
test("payout planner reuses source and distribution proof, checks actual destination units", async () => {
  const input = {
    ...common,
    action: "private-payout",
    grossUsdcAtoms: "100",
    minAssetsAtoms: "98",
    maxProviderFeeBps: 10,
    funding: {
      operationId: common.operationId,
      revision: 1,
      profileChainId: 1,
      recipient: common.owner,
      leg: "invest:0",
    },
  } as Extract<ProviderPlanRequest, { action: "private-payout" }>;
  const planner = new VaultProviderPlanner(
    "02".repeat(32),
    {
      ...services(),
      payout: {
        prepareVault: unsupported,
        prepare: async (funding) => {
          assert.equal(funding.leg, "invest:0");
          return {
            quote: {
              operationId: common.operationId,
              revision: 1,
              destinationChainId: 1,
              privateTokenId:
                "imt:" + "88".repeat(32) + ":" + privateUsdcAssetId,
              destinationRecipient: common.owner,
              destinationToken: eth.asset.address,
              destinationAsset: ethereumUsdcAssetId,
              amountAtoms: "100",
              minimumDestinationAtoms: "98",
              feeBps: 4,
              deadlineMs: 1100000,
              expiresAtMs: 1090000,
            },
          } as PreparedPrivatePayout;
        },
      },
    },
    () => 1000000,
  );
  assert.equal((await planner.plan(input, eth)).deadline, "1090");
  await assert.rejects(
    planner.plan({ ...input, minAssetsAtoms: "99" }, eth),
    /bounds/,
  );
});
test("private return binds finalized approved exit to the source owner and a single private-credit quote", async () => {
  const withdraw = parseAbi([
    "event Withdraw(address indexed sender,address indexed receiver,address indexed owner,uint256 assets,uint256 shares)",
  ]);
  const topics = encodeEventTopics({
    abi: withdraw,
    eventName: "Withdraw",
    args: { sender: owner, receiver: signer.address, owner: signer.address },
  });
  const logs = [
    {
      address: eth.address,
      topics,
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        [10n, 5n],
      ),
    },
    {
      address: eth.asset.address,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from: eth.address as `0x${string}`, to: signer.address },
      }),
      data: encodeAbiParameters([{ type: "uint256" }], [10n]),
    },
  ];
  let clockMs = 1000000,
    pendingNonce = 1,
    minedNonce = 1,
    quotes = 0;
  const rows = new Map<number, ReturnCandidate>();
  const client = {
    estimateGas: async () => 21000n,
    estimateFeesPerGas: async () => ({
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
    }),
    getBalance: async () => 60000n,
    getTransactionCount: async ({ blockTag }: { blockTag: string }) =>
      blockTag === "pending" ? pendingNonce : minedNonce,
    getCode: async () => "0x",
    readContract: async ({ args }: { args: string[] }) =>
      args[0] === signer.address ? 20n : 0n,
    getChainId: async () => 1,
    getTransaction: async () => ({
      hash,
      from: signer.address,
      to: owner,
      input: "0x12",
      value: 0n,
      blockHash,
    }),
    getTransactionReceipt: async () => ({
      transactionHash: hash,
      blockHash,
      blockNumber: 42n,
      status: "success",
      logs,
    }),
    getBlock: async () => ({
      hash: blockHash,
      number: 50n,
      transactions: [hash],
      timestamp: 1120n,
    }),
  } as unknown as PublicClient;
  const planner = new VaultProviderPlanner(
    "02".repeat(32),
    {
      ...services(),
      client: () => client,
      archive: {
        claimWinner: async () => {},
        async candidate(_key, revision) {
          return revision === undefined
            ? Array.from(rows.values()).at(-1)
            : rows.get(revision);
        },
        async append(_key, row) {
          rows.set(row.revision, row);
          return row;
        },
        async putManifest() {
          return "digest";
        },
        async manifest() {
          return "historical-manifest";
        },
      },
      gateway: {
        vaultReturnQuote: async (_descriptor, request) => {
          quotes++;
          return {
            operationId: common.operationId,
            revision: request.revision,
            amountAtoms: request.amountAtoms,
            chainId: 1,
            token: ETHEREUM_PROFILE.usdc,
            originAsset: ethereumUsdcAssetId,
            refundOwner: signer.address,
            confidentialAccount: owner,
            recipient: ETHEREUM_PROFILE.router,
            quoteId: hash,
            authenticatedBodyHash: hash,
            minimumCreditAtoms: "9",
            maximumCreditAtoms: "10",
            providerFeeBps: 0,
            expiresAt: Math.floor(clockMs / 1000) + 90,
            recoveryEnvelope: "quote",
          };
        },
      },
    },
    () => clockMs,
  );
  const receiptEnvelope = await planner.sealExit(common, {
    earnContractVersion: 3,
    action: "redeem",
    descriptor: eth,
    owner: signer.address,
    snapshot: { blockNumber: "40" } as never,
    deadline: "1100",
    sharesAtoms: "5",
    minAssetsAtoms: "9",
    calls: [{ to: owner, data: "0x12", value: 0n }],
  });
  const input = {
    ...common,
    action: "private-return" as const,
    assetsAtoms: "10",
    minCreditUsdcAtoms: "9",
    maxProviderFeeBps: 10,
    maxGasCostAtoms: "50000",
    receiptEnvelope,
    exitTransactionHash: hash,
    confidentialAccount: owner,
    ownerSignature: "",
  };
  input.ownerSignature = await signer.signMessage({
    message: vaultReturnAuthorization(input),
  });
  const result = await planner.plan(input, eth);
  assert.equal(quotes, 1);
  assert.deepEqual(await planner.plan(input, eth), result);
  assert.equal(quotes, 1);
  clockMs = 1110000;
  pendingNonce = 2;
  const recovery = await planner.plan(input, eth);
  assert.equal("recoveryOnly" in recovery && recovery.recoveryOnly, true);
  const renewal = {
    ...input,
    revision: 2,
    deadline: "1210",
    minCreditUsdcAtoms: "8",
  };
  renewal.ownerSignature = await signer.signMessage({
    message: vaultReturnAuthorization(renewal),
  });
  const replaced = await planner.plan(renewal, eth);
  assert.equal(
    (replaced.proposal as { transfer: { nonce: number } }).transfer.nonce,
    1,
  );
  assert.equal(quotes, 2);
  assert.equal(
    (await planner.plan(input, eth)).recoveryEnvelope,
    result.recoveryEnvelope,
  );
  assert.equal(
    (await planner.plan(renewal, eth)).recoveryEnvelope,
    replaced.recoveryEnvelope,
  );
  clockMs = 1300000;
  minedNonce = 2;
  const consumed = { ...renewal, revision: 3, deadline: "1410" };
  consumed.ownerSignature = await signer.signMessage({
    message: vaultReturnAuthorization(consumed),
  });
  await assert.rejects(planner.plan(consumed, eth), /nonce already mined/);
  assert.equal(result.deadline, "1090");
  await assert.rejects(
    planner.plan({ ...input, minCreditUsdcAtoms: "1" }, eth),
    /authorization/,
  );
});
test("six-chain prefunded gas bootstrap requires a fresh canonical balance and prepares zero spending calls", async () => {
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  for (const chainId of [1, 143, 4663, 8453, 42161, 43114] as const) {
    const route = providerAsset(chainId),
      d = vault("erc4626", chainId);
    Object.assign(d.asset, {
      address: route.token,
      symbol: route.symbol,
      assetId: route.assetId,
    });
    const client = {
      getChainId: async () => chainId,
      getBlock: async () => ({ number: 1n, timestamp: 1000n, hash }),
      getBalance: async () => 100n,
    } as unknown as PublicClient;
    const planner = new VaultProviderPlanner(
      "13".repeat(32),
      { ...services(), client: () => client },
      () => 1000000,
    );
    const input = {
      ...common,
      action: "gas-bootstrap" as const,
      gasMode: "existing-native-balance" as const,
      minimumNativeAtoms: "100",
    };
    const result = await planner.plan(input, d);
    assert.deepEqual((result.proposal as any).calls, []);
    assert.equal((result.proposal as any).spendingAuthorized, false);
    await assert.rejects(
      planner.plan({ ...input, minimumNativeAtoms: "101" }, d),
      /reserve unavailable/,
    );
  }
});
test("Robinhood sponsorship preview quotes only sealed vault calls and enforces the USDG fee ceiling", async () => {
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  const route = providerAsset(4663),
    d = vault("erc4626", 4663);
  Object.assign(d.asset, {
    address: route.token,
    symbol: route.symbol,
    assetId: route.assetId,
  });
  const approval = {
    ...common,
    vault: {
      ...common.vault,
      vaultId: d.vaultId,
      descriptorHash: d.descriptorHash,
    },
  };
  const calls = [{ to: owner, data: "0x01" as const, value: 0n }];
  const planner = new VaultProviderPlanner(
    "13".repeat(32),
    {
      ...services(),
      sponsorPreview: async (o, c) => {
        assert.equal(o, signer.address);
        assert.deepEqual(c, [{ to: owner, data: "0x01" }]);
        return {
          feeCap: 4n,
          fees: { maxFeePerGas: 3n, maxPriorityFeePerGas: 1n },
        } as never;
      },
    },
    () => 1000000,
  );
  const vaultCallEnvelope = planner.sealGasCalls(approval, {
    earnContractVersion: 3,
    action: "deposit",
    descriptor: d,
    owner: signer.address,
    deadline: "1100",
    snapshot: {} as never,
    calls,
  });
  const input = {
    ...approval,
    action: "gas-bootstrap" as const,
    gasMode: "usdg-sponsorship-preview" as const,
    vaultCallEnvelope,
    maxFeeUsdgAtoms: "4",
  };
  const preview = await planner.plan(input, d);
  assert.equal((preview.proposal as any).executionAvailable, false);
  assert.equal((preview.proposal as any).feeCapUsdgAtoms, "4");
  await assert.rejects(
    planner.plan({ ...input, maxFeeUsdgAtoms: "3" }, d),
    /fee cap/,
  );
  await assert.rejects(
    planner.plan({ ...input, revision: 2 }, d),
    /Changed sponsored/,
  );
});

test("Base investment sponsorship uses sealed calls and an independently bounded USDC allowance", async () => {
  const { validateVaultSponsorAllowance } =
    await import("../../../src/adapters/earn/robinhood-paymaster.ts");
  for (const [prior, max, estimate] of [
    [0n, 5n, 4n],
    [1n, 5n, 4n],
    [4n, 5n, 4n],
    [5n, 5n, 4n],
  ])
    validateVaultSponsorAllowance(prior!, max!, estimate!);
  for (const [prior, max, estimate] of [
    [6n, 5n, 4n],
    [0n, 5n, 6n],
  ])
    assert.throws(() => validateVaultSponsorAllowance(prior!, max!, estimate!));
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  const route = providerAsset(8453),
    d = vault("erc4626", 8453);
  Object.assign(d.asset, {
    address: route.token,
    symbol: route.symbol,
    assetId: route.assetId,
  });
  const binding = {
    ...common,
    vault: {
      ...common.vault,
      vaultId: d.vaultId,
      descriptorHash: d.descriptorHash,
    },
  };
  const calls = [{ to: owner, data: "0x1234" as const, value: 0n }];
  const runtimeHash = "0x" + "ab".repeat(32);
  const baseSponsorPins = {
    entryPoint: "0x4337084d9e255ff0702461cf8895ce9e3b5ff108",
    implementation: "0xe6cae83bde06e4c305530e199d7217f42808555b",
    paymaster: "0x888888888888ec68a58ab8094cc1ad20ba3d2402",
    gasToken: route.token.toLowerCase(),
    codeHashes: {
      entryPoint: runtimeHash,
      implementation: runtimeHash,
      paymaster: runtimeHash,
      gasToken: runtimeHash,
    },
  } as const;
  const planner = new VaultProviderPlanner(
    "13".repeat(32),
    {
      ...services(),
      baseSponsorPins,
      async baseVaultSponsor(o, c, maximum) {
        assert.equal(o, signer.address);
        assert.equal(maximum, 5n);
        assert.deepEqual(c, [{ to: owner, data: "0x1234" }]);
        return {
          feeCap: 4n,
          operation: {
            callData: "0x1234",
            sender: signer.address,
            nonce: "0x0",
          },
          authorizationRequired: true,
          authorizationNonce: 2,
          delegation: baseSponsorPins.implementation,
        } as never;
      },
    },
    () => 1000000,
  );
  const vaultCallEnvelope = planner.sealGasCalls(binding, {
    earnContractVersion: 3,
    action: "deposit",
    descriptor: d,
    owner: signer.address,
    deadline: "1100",
    snapshot: {} as never,
    calls,
  });
  const input = {
    ...binding,
    action: "gas-bootstrap" as const,
    gasMode: "base-usdc-sponsored-vault" as const,
    vaultCallEnvelope,
    maxFeeUsdcAtoms: "5",
  };
  const result = await planner.plan(input, d);
  assert.equal((result.proposal as any).paymasterDataStatus, "stub");
  assert.equal((result.proposal as any).maxFeeUsdcAtoms, "5");
  await assert.rejects(planner.plan({ ...input, operationId: "other" }, d));
});

for (const separate of [false, true])
  test(`Base return authenticates its isolated exit and frozen EntryPoint nonce (separate USDC fee: ${separate})`, async () => {
    const { fixture, key, accounts, expectedCode } =
      await import("../../fixtures/sponsored-vault-origin.ts");
    const { encodeFunctionData, toEventSelector, padHex, numberToHex } =
      await import("viem");
    const { providerAsset } =
      await import("../../../src/adapters/earn/vault-provider-assets.ts");
    const d = vault("erc4626", 8453),
      asset = providerAsset(8453),
      holder = key.address;
    Object.assign(d.asset, {
      address: asset.token,
      symbol: asset.symbol,
      assetId: asset.assetId,
    });
    if (separate)
      Object.assign(d.asset, {
        address: "0x" + "cd".repeat(20),
        assetId: "nep141:test-asset.near",
        symbol: "USDT" as const,
        decimals: 18,
      });
    d.descriptorHash = descriptorHash(d);
    const terms = {
      ...common,
      owner: holder,
      vault: {
        ...common.vault,
        vaultId: d.vaultId,
        descriptorHash: d.descriptorHash,
      },
    };
    const calls = [{ to: owner, data: "0x1234" as const, value: 0n }];
    const encode = (to: `0x${string}`, data: `0x${string}`) =>
      encodeFunctionData({
        abi: parseAbi(["function execute(address,uint256,bytes)"]),
        functionName: "execute",
        args: [to, 0n, data],
      });
    const f = fixture(false, encode(owner, calls[0]!.data), [
      {
        address: d.address as `0x${string}`,
        topics: [
          toEventSelector("Withdraw(address,address,address,uint256,uint256)"),
          padHex(owner),
          padHex(holder),
          padHex(holder),
        ],
        data: encodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }],
          [100n, 5n],
        ),
      },
      {
        address: d.asset.address as `0x${string}`,
        topics: [
          toEventSelector("Transfer(address,address,uint256)"),
          padHex(d.address as `0x${string}`),
          padHex(holder),
        ],
        data: numberToHex(100n, { size: 32 }),
      },
    ]);
    let gasBalance = 20n;
    let now = 1000000,
      nonce = 3n,
      quotes = 0;
    const rows = new Map<number, ReturnCandidate>();
    const p = new VaultProviderPlanner(
      "12".repeat(32),
      {
        ...services(),
        providerAssets: separate
          ? [
              {
                chainId: 8453,
                token: d.asset.address as `0x${string}`,
                symbol: "USDT",
                decimals: 18,
                assetId: d.asset.assetId,
                returnFeeRoute: "return8453USDT",
                payoutFeeRoute: "payout8453USDT",
              },
            ]
          : [],
        baseSponsorPins: { ...accounts, codeHashes: expectedCode },
        client: () =>
          ({
            request: ({ method, params }: any) => f.rpc(method, params),
            getCode: async () => "0x",
            readContract: async ({ address, functionName, args }: any) =>
              functionName === "getNonce"
                ? nonce
                : args[0] === holder
                  ? separate && address === accounts.gasToken
                    ? gasBalance
                    : 100n
                  : 0n,
          }) as unknown as PublicClient,
        archive: {
          claimWinner: async () => {},
          async candidate(_, r) {
            return r === undefined ? [...rows.values()].at(-1) : rows.get(r);
          },
          async append(_, row) {
            rows.set(row.revision, row);
            return row;
          },
          async putManifest() {
            return "digest";
          },
          async manifest() {
            return "historical-manifest";
          },
        },
        async baseVaultSponsor(_, c, cap) {
          const call = c[0]!;
          return {
            feeCap: cap,
            operation: {
              sender: holder,
              nonce: call.to === owner ? "0x2" : numberToHex(nonce),
              callData: encode(
                call.to as `0x${string}`,
                call.data as `0x${string}`,
              ),
            },
            delegation: accounts.implementation,
            authorizationRequired: false,
          } as never;
        },
        gateway: {
          async vaultReturnQuote(_, q, h, u) {
            quotes++;
            assert.equal(h, f.expected.transactionHash);
            assert.equal(u, f.expected.userOperationHash);
            return {
              operationId: q.operationId,
              revision: q.revision,
              chainId: 8453,
              token: d.asset.address,
              originAsset: d.asset.assetId,
              refundOwner: holder,
              confidentialAccount: owner,
              recipient: ETHEREUM_PROFILE.router,
              amountAtoms: q.amountAtoms,
              minimumCreditAtoms: q.amountAtoms,
              maximumCreditAtoms: q.amountAtoms,
              providerFeeBps: 0,
              expiresAt: now / 1000 + 30,
              recoveryEnvelope: "quote",
            } as never;
          },
        },
        settlement: {
          sealVerifiedReturn(binding) {
            assert.equal(
              binding.exitUserOperationHash,
              f.expected.userOperationHash,
            );
            assert.equal(
              binding.expected.sponsoredTransfer?.originalEntryPointNonce,
              "3",
            );
            return "settlement";
          },
        },
      },
      () => now,
    );
    const exit = {
      earnContractVersion: 3 as const,
      action: "redeem" as const,
      descriptor: d,
      owner: holder,
      snapshot: { blockNumber: "15" } as never,
      deadline: "1100",
      sharesAtoms: "5",
      minAssetsAtoms: "99",
      calls,
    };
    const receiptEnvelope = await p.sealExit(terms, exit),
      vaultCallEnvelope = p.sealGasCalls(terms, exit);
    const sponsor = await p.plan(
      {
        ...terms,
        action: "gas-bootstrap",
        gasMode: "base-usdc-sponsored-vault",
        maxFeeUsdcAtoms: "8",
        vaultCallEnvelope,
      },
      d,
    );
    const request = {
      ...terms,
      action: "private-return" as const,
      assetsAtoms: "100",
      minCreditUsdcAtoms: "80",
      maxProviderFeeBps: 0,
      maxGasCostAtoms: "1",
      receiptEnvelope,
      exitTransactionHash: f.expected.transactionHash,
      exitUserOperationHash: f.expected.userOperationHash,
      exitSponsorEnvelope: sponsor.recoveryEnvelope,
      returnTransport: {
        kind: "entrypoint-v0.8" as const,
        maximumFeeTokenAtoms: "10",
      },
      confidentialAccount: owner,
      ownerSignature: "",
    };
    const authorize = async (r: typeof request) => ({
      ...r,
      ownerSignature: await key.signMessage({
        message: vaultReturnAuthorization(r),
      }),
    });
    const signed = await authorize(request);
    await assert.rejects(
      p.plan(
        {
          ...signed,
          returnTransport: {
            ...signed.returnTransport,
            maximumFeeTokenAtoms: "11",
          },
        },
        d,
      ),
      /authorization/,
    );
    await assert.rejects(
      p.plan(await authorize({ ...request, exitUserOperationHash: hash }), d),
    );
    if (separate) {
      gasBalance = 9n;
      await assert.rejects(p.plan(signed, d), /balance/);
      gasBalance = 20n;
    }
    const first = await p.plan(signed, d);
    assert.equal(
      (first.proposal as any).transfer.transferAtoms,
      separate ? "100" : "90",
    );
    assert.deepEqual(await p.plan(signed, d), first);
    assert.equal(quotes, separate ? 2 : 1);
    now += 31000;
    const next = await authorize({
      ...request,
      revision: 2,
      returnTransport: {
        ...request.returnTransport,
        maximumFeeTokenAtoms: "11",
      },
    });
    const second = await p.plan(next, d);
    assert.equal(
      (second.proposal as any).transfer.transferAtoms,
      separate ? "100" : "89",
    );
    assert.equal(
      (second.proposal as any).transfer.originalEntryPointNonce,
      "3",
    );
    now += 31000;
    nonce++;
    await assert.rejects(
      p.plan(await authorize({ ...request, revision: 3 }), d),
      /reconcile/,
    );
    assert.equal(rows.size, 2);
  });

test("Base residual fee allowance is replaced by the exact reviewed maximum on the next operation", async () => {
  const { stabilizePaymasterApproval } =
    await import("../../../src/adapters/evm/token-paymaster.ts");
  const { validateVaultSponsorAllowance, validateVaultSponsorApproval } =
    await import("../../../src/adapters/earn/robinhood-paymaster.ts");
  const { decodeFunctionData } = await import("viem");
  const gasToken = ("0x" + "11".repeat(20)) as `0x${string}`;
  const paymaster = ("0x" + "22".repeat(20)) as `0x${string}`;
  const business = [{ to: owner, data: "0x1234" as const, value: 0n }];
  let allowance = 0n;
  for (const [estimate, charged] of [
    [70n, 70n],
    [40n, 40n],
  ]) {
    let encoded: typeof business = [];
    const result = await stabilizePaymasterApproval({
      initial: {
        callData: "0x" as `0x${string}`,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 0n,
      },
      calls: business,
      allowance,
      token: gasToken,
      paymaster,
      cap: () => estimate!,
      approval: () => 100n,
      approvalUpperBound: () => 100n,
      assertBudget: (cap) =>
        validateVaultSponsorAllowance(allowance, 100n, cap),
      encode: async (calls) => {
        encoded = calls as typeof business;
        return "0xab";
      },
      estimate: async (operation) => operation,
    });
    assert.equal(result.callData, "0xab");
    assert.equal(encoded.length, 2);
    assert.deepEqual(encoded[1], business[0]);
    assert.equal(encoded[0]!.to, gasToken);
    const approval = decodeFunctionData({
      abi: erc20Abi,
      data: encoded[0]!.data,
    });
    assert.equal(approval.functionName, "approve");
    assert.deepEqual(approval.args, [paymaster, 100n]);
    validateVaultSponsorApproval(allowance, 100n, estimate!, 100n);
    allowance = 100n - charged!;
  }
  for (const [prior, max, cap, approved] of [
    [30n, 100n, 40n, 101n],
    [30n, 100n, 40n, 40n],
    [50n, 100n, 40n, 100n],
    [101n, 100n, 40n, 100n],
  ])
    assert.throws(() =>
      validateVaultSponsorApproval(prior!, max!, cap!, approved!),
    );
});
