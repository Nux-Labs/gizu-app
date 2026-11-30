import {
  parsePublicFundingPlan,
  parseSourceQuote,
  parseSourceFeePlan,
  sourceFundingProposal,
  parseSponsoredOperations,
  privateReturnConfirmed,
} from "@/domain/earn/sourceFunding";
import {
  openWithdrawalAttention,
  vaultWithdrawalAvailable,
} from "@/domain/earn/investmentPositions";
import type { SponsoredOperation } from "@/domain/earn/sourceFunding";
import type { EarnIntent } from "@/domain/earn/types";
const owner = "0x" + "1".repeat(40),
  recipient = "0x" + "5".repeat(40),
  c = "0x" + "4".repeat(40),
  now = 1000000;
const intent: EarnIntent & {
  destinations: [EarnIntent["destinations"][0], EarnIntent["destinations"][0]];
} = {
  status: "prepared",
  version: "gizu-earn-v1",
  intentId: "earn-wallet",
  walletId: "wallet",
  profileId: "ethereum-usdc",
  sourceAddress: owner,
  sourceChainId: 143,
  confidentialAddress: c,
  backupCovered: true,
  destinations: [
    { role: "hold", address: "0x" + "2".repeat(40), chainId: 1 },
    { role: "invest", address: "0x" + "3".repeat(40), chainId: 1 },
  ],
};
const token = "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
  paymaster = "0x888888888888Ec68A58AB8094Cc1AD20Ba3D2402";
function quote() {
  return {
    operationId: "fund_1",
    revision: 1,
    quoteId: "quote-1",
    providerFeeBps: 2 as const,
    recipient,
    chainId: 143,
    token,
    amountAtoms: "989900",
    confidentialAccount: c,
    refundOwner: owner,
    expiresAt: 1100,
    minimumCreditAtoms: "980000",
  };
}
function fee() {
  return {
    version: "gizu-monad-funding-v1",
    chainId: 143,
    owner,
    recipient,
    token,
    amount: "989900",
    budget: "1000000",
    feeCap: "100",
    remainingBudget: "10000",
    entryPoint: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    paymaster,
    delegation: "0xe6Cae83BdE06E4c305530e199D7217f42808555B",
    authorizationRequired: true,
    authorizationNonce: "0",
    referenceBlock: "100",
    referenceHash: "0x" + "a".repeat(64),
    timestampMs: now,
    expiresAtMs: now + 60000,
    paymasterDataStatus: "stub",
    executionAvailable: false,
    operation: {
      sender: owner,
      nonce: "0x0",
      callData: "0x1234",
      callGasLimit: "0x1",
      verificationGasLimit: "0x1",
      preVerificationGas: "0x1",
      paymasterVerificationGasLimit: "0x1",
      paymasterPostOpGasLimit: "0x1",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x0",
      paymaster,
      paymasterData: "0x1234",
      factory: "0x7702",
      factoryData: "0x",
      signature: "DUMMY",
      eip7702Auth: { r: "DUMMY" },
    },
  };
}
test("source funding binds actual quote and budget while removing SDK authorization placeholders", () => {
  const q = parseSourceQuote(quote(), intent, "fund_1", 1, "989900", now),
    p = parseSourceFeePlan(fee(), intent, recipient, "989900", "1000000", now);
  const request = sourceFundingProposal(intent, q, p, "1000000", now);
  expect(request.proposal).toMatchObject({
    kind: "sourceFunding",
    chainId: 143,
    expectedFrom: owner,
    amountAtoms: "989900",
    budgetAtoms: "1000000",
    maximumTokenFeeAtoms: "100",
    withdrawalReserveAtoms: "10000",
    confidentialAccount: c,
    refundOwner: owner,
    recipient,
  });
  expect(request.userOperation!.signature).toBe("0x");
  expect(request.userOperation).not.toHaveProperty("eip7702Auth");
});
test.each([
  { refundOwner: c },
  { recipient: owner },
  { chainId: 10143 },
  { confidentialAccount: owner },
  { amountAtoms: "1" },
  { expiresAt: 999 },
])("rejects changed native quote %j", (change) =>
  expect(() =>
    parseSourceQuote({ ...quote(), ...change }, intent, "fund_1", 1, "989900", now),
  ).toThrow(),
);
test.each([
  { owner: recipient },
  { feeCap: "10101" },
  { remainingBudget: "1" },
  { token: recipient },
  { expiresAtMs: now },
  { paymaster: recipient },
  { referenceHash: "0x1" },
])("rejects changed source economics %j", (change) =>
  expect(() =>
    parseSourceFeePlan({ ...fee(), ...change }, intent, recipient, "989900", "1000000", now),
  ).toThrow(),
);
test("source transaction finality and actual private credit remain separate states", () => {
  const row = {
    operationId: "fund_1",
    walletId: "wallet",
    revision: 3,
    kind: "sourceFunding",
    chainId: 143,
    from: owner,
    amountAtoms: "989900",
    nonce: "0x0",
    blocked: false,
    canResume: false,
    status: "awaitingSettlement",
    userOperationHash: "0x" + "a".repeat(64),
    transactionHash: "0x" + "b".repeat(64),
    actualTokenFeeAtoms: "99",
    creditedAtoms: "0",
  };
  expect(parseSponsoredOperations([row], intent)[0]?.status).toBe("awaitingSettlement");
  expect(() =>
    parseSponsoredOperations([{ ...row, status: "credited", creditedAtoms: "0" }], intent),
  ).toThrow();
  expect(() =>
    parseSponsoredOperations([{ ...row, from: intent.destinations[1].address }], intent),
  ).toThrow();
});

test("native account selection retains separate gas and reserve budgets and rejects duplicate accounts", () => {
  const leg = {
    sourceIndex: 0,
    address: owner,
    budgetAtoms: "500000",
    amountAtoms: "489900",
    feeAtoms: "100",
    reserveAtoms: "10000",
  };
  const selection = {
    fundingBatchId: "batch_1",
    requestedBudgetAtoms: "1000000",
    totalAmountAtoms: "979800",
    totalFeeAtoms: "200",
    totalReserveAtoms: "20000",
    legs: [leg, { ...leg, sourceIndex: 4, address: recipient }],
  };
  expect(parsePublicFundingPlan(selection, "1000000").legs).toHaveLength(2);
  expect(() => parsePublicFundingPlan({ ...selection, legs: [leg, leg] }, "1000000")).toThrow();
  expect(() => parsePublicFundingPlan({ ...selection, totalFeeAtoms: "100" }, "1000000")).toThrow();
  expect(() => parsePublicFundingPlan(selection, "999999")).toThrow();
});

test("native selection distinguishes Account 1 on Base and Monad for a fifteen USDC budget", () => {
  const leg = {
    sourceIndex: 1,
    address: owner,
    budgetAtoms: "7500000",
    amountAtoms: "7489900",
    feeAtoms: "100",
    reserveAtoms: "10000",
    decimals: 6,
  };
  const value = {
    version: 2,
    fundingBatchId: "batch_multi",
    requestedBudgetAtoms: "15000000",
    totalAmountAtoms: "14979800",
    totalFeeAtoms: "200",
    totalReserveAtoms: "20000",
    legs: [
      { ...leg, sourceChainId: 143, token },
      { ...leg, sourceChainId: 8453, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
    ],
  };
  const parsed = parsePublicFundingPlan(value, "15000000");
  expect(parsed.legs.map((row) => row.sourceChainId)).toEqual([143, 8453]);
  expect(() =>
    parsePublicFundingPlan({ ...value, legs: [value.legs[1], value.legs[1]] }, "15000000"),
  ).toThrow();
  expect(() =>
    parsePublicFundingPlan(
      { ...value, legs: [value.legs[0], { ...value.legs[1], sourceIndex: 3 }] },
      "15000000",
    ),
  ).toThrow();
  expect(() =>
    parsePublicFundingPlan(
      { ...value, legs: [value.legs[0], { ...value.legs[1], token }] },
      "15000000",
    ),
  ).toThrow();
});

test("Base funding quote and sponsorship stay on Base while the investment remains Ethereum", () => {
  const source = {
    sourceChainId: 8453 as const,
    token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    accountIndex: 1,
    owner,
  };
  const q = parseSourceQuote(
    { ...quote(), chainId: 8453, token: source.token },
    intent,
    "fund_1",
    1,
    "989900",
    now,
    source,
  );
  const p = parseSourceFeePlan(
    {
      ...fee(),
      version: "gizu-source-funding-v2",
      chainId: 8453,
      sourceChainId: 8453,
      token: source.token,
    },
    intent,
    recipient,
    "989900",
    "1000000",
    now,
    source,
  );
  expect(sourceFundingProposal(intent, q, p, "1000000", now, 1, source).proposal).toMatchObject({
    chainId: 8453,
    profileChainId: 1,
    token: source.token,
    sourceAccountIndex: 1,
  });
  expect(() =>
    parseSourceQuote(
      { ...quote(), chainId: 8453, token },
      intent,
      "fund_1",
      1,
      "989900",
      now,
      source,
    ),
  ).toThrow();
  expect(intent.sourceChainId).toBe(143);
  const saved = {
    operationId: "base_saved",
    walletId: intent.walletId,
    revision: 1,
    kind: "sourceFunding",
    chainId: 8453,
    sourceAccountIndex: 1,
    from: owner,
    amountAtoms: "1000000",
    nonce: "0x0",
    blocked: false,
    canResume: true,
    status: "planned",
  };
  expect(parseSponsoredOperations([saved], intent)[0]?.chainId).toBe(8453);
  expect(() => parseSponsoredOperations([{ ...saved, token }], intent)).toThrow();
});

test("a confirmed return stays complete after its private USDC is spent", () => {
  const returned = {
    operationId: "return_1",
    walletId: "wallet",
    revision: 1,
    kind: "hoodTokenReturn",
    chainId: 4663,
    from: owner,
    amountAtoms: "2150858",
    nonce: "0x1",
    blocked: false,
    canResume: false,
    status: "minimumReceived",
    verifiedMinimumAtoms: "2150858",
  } as SponsoredOperation;
  expect(privateReturnConfirmed([returned])).toBe(true);
  expect(privateReturnConfirmed([{ ...returned, verifiedMinimumAtoms: "0" }])).toBe(false);
  expect(privateReturnConfirmed([{ ...returned, status: "credited", creditedAtoms: "123" }])).toBe(
    true,
  );
  expect(privateReturnConfirmed([{ ...returned, status: "awaitingSettlement" }])).toBe(false);
  expect(privateReturnConfirmed([{ ...returned, blocked: true }])).toBe(false);
  const row = {
    intentId: "earn",
    cycleIndex: 0,
    profileId: "robinhood-usdg" as const,
    investmentSlot: 0,
    activity: "invested" as const,
    recoveryRequired: false,
    withdrawalAttention: "confirming" as const,
  };
  expect(openWithdrawalAttention([row], { "earn:0": true })).toBeNull();
  expect(openWithdrawalAttention([row], {})).toBe("confirming");
  const empty = {
    amountAtoms: "0",
    positions: [row],
    covered: { "earn:0": true as const },
    profileId: "robinhood-usdg" as const,
    checked: true,
  };
  expect(vaultWithdrawalAvailable(empty)).toBe(false);
  expect(vaultWithdrawalAvailable({ ...empty, checked: false, covered: {} })).toBe(false);
  expect(vaultWithdrawalAvailable({ ...empty, covered: {} })).toBe(true);
  expect(
    vaultWithdrawalAvailable({
      ...empty,
      positions: [{ ...row, withdrawalAttention: undefined }],
      covered: {},
    }),
  ).toBe(false);
  expect(vaultWithdrawalAvailable({ ...empty, amountAtoms: "1", covered: {} })).toBe(true);
  expect(vaultWithdrawalAvailable({ ...empty, amountAtoms: null })).toBe(true);
});

test("a confirmed older return cannot finish a later redeem or reinvestment in the same journal", () => {
  const returned: SponsoredOperation = {
    operationId: "return_1",
    walletId: "wallet",
    revision: 1,
    kind: "hoodTokenReturn",
    chainId: 4663,
    from: owner,
    amountAtoms: "123",
    nonce: "0x1",
    blocked: false,
    canResume: false,
    status: "credited",
    creditedAtoms: "120",
  };
  expect(
    privateReturnConfirmed([
      returned,
      { ...returned, operationId: "redeem_2", kind: "hoodRedeemAll", status: "withdrawn" },
    ]),
  ).toBe(false);
  expect(
    privateReturnConfirmed([
      returned,
      { ...returned, operationId: "deposit_2", kind: "hoodDeposit", status: "invested" },
    ]),
  ).toBe(false);
});

test("missing historical private confirmation alone is not an active withdrawal of an empty vault", () => {
  expect(
    vaultWithdrawalAvailable({
      amountAtoms: "0",
      positions: [
        {
          intentId: "old",
          cycleIndex: 0,
          profileId: "robinhood-usdg",
          activity: "redeemed",
          recoveryRequired: false,
          withdrawalAttention: "checking",
        },
      ],
      covered: {},
      profileId: "robinhood-usdg",
      checked: true,
    }),
  ).toBe(false);
});

test("active withdrawal attention takes precedence over missing historical confirmation", () => {
  const row = {
    intentId: "old",
    cycleIndex: 0,
    profileId: "robinhood-usdg" as const,
    activity: "redeemed" as const,
    recoveryRequired: false,
    withdrawalAttention: "checking" as const,
  };
  expect(
    openWithdrawalAttention(
      [row, { ...row, intentId: "new", withdrawalAttention: "confirming" }],
      {},
    ),
  ).toBe("confirming");
});

const avalancheSource = {
  sourceChainId: 43114 as const,
  token: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
  owner,
  accountIndex: 1,
};
function avalancheFee() {
  const preparedFunding = {
    version: 3,
    transport: "biconomy-permit",
    chainId: 43114,
    owner,
    token: avalancheSource.token,
    originAsset: "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near",
    depositAddress: recipient,
    refundOwner: owner,
    principalAtoms: "989900",
    budgetAtoms: "1000000",
    maximumSourceDebitAtoms: "990000",
    maximumFeeAtoms: "100",
    permitNonce: "0",
    companion: "0x" + "7".repeat(40),
    meeVersion: "2.2.3",
    quote: { hash: "0x" + "a".repeat(64) },
    trigger: {},
  };
  return {
    version: 3,
    transport: "biconomy-permit",
    sourceChainId: 43114,
    chainId: 43114,
    owner,
    token: avalancheSource.token,
    originAsset: preparedFunding.originAsset,
    amount: "989900",
    budget: "1000000",
    feeCap: "100",
    maximumFeeAtoms: "100",
    principalAtoms: "989900",
    remainingBudget: "10000",
    expiresAtMs: now + 60000,
    preparedFunding,
  };
}
test("Avalanche review keeps the gross budget and passes an unsigned permit envelope to the same native ceremony", () => {
  const q = parseSourceQuote(
    { ...quote(), chainId: 43114, token: avalancheSource.token },
    intent,
    "fund_1",
    1,
    "989900",
    now,
    avalancheSource,
  );
  const fees = parseSourceFeePlan(
    avalancheFee(),
    intent,
    recipient,
    "989900",
    "1000000",
    now,
    avalancheSource,
  );
  const request = sourceFundingProposal(intent, q, fees, "1000000", now, 1, avalancheSource);
  expect(request.proposal).toMatchObject({
    chainId: 43114,
    nonce: "0x0",
    budgetAtoms: "1000000",
    withdrawalReserveAtoms: "10000",
  });
  expect(request).toHaveProperty("preparedFunding", avalancheFee().preparedFunding);
  expect(request).not.toHaveProperty("userOperation");
});
test.each(["originAsset", "budgetAtoms", "refundOwner", "maximumSourceDebitAtoms", "meeVersion"])(
  "Avalanche rejects changed permit %s before review",
  (field) => {
    const raw = avalancheFee();
    Object.assign(raw.preparedFunding, { [field]: "bad" });
    expect(() =>
      parseSourceFeePlan(raw, intent, recipient, "989900", "1000000", now, avalancheSource),
    ).toThrow();
  },
);
