import { isDeepStrictEqual } from "node:util";
import { SimpleMerkleTree } from "@openzeppelin/merkle-tree";
import {
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hashDomain,
  keccak256,
  parseAbi,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";
import {
  entryPoint07Address,
  getUserOperationHash,
} from "viem/account-abstraction";
import { fundingChain } from "../pimlico/funding-chains.ts";
import { InfrastructureError } from "../../domain/errors/infrastructure-error.ts";
import {
  preparedPermitFundingSchema,
  permitQuoteSchema,
  receiptPermitFundingSchema,
  submitPermitFundingSchema,
  type PreparedPermitFunding,
  type PermitFundingInput,
  type PermitFundingReceipt,
  type PermitSourceFunding,
  type ReceiptPermitFunding,
  type SubmitPermitFunding,
} from "../../ports/source-funding.port.ts";
import type { OperationCoordinator } from "../earn/operation-coordinator.ts";
import { permitProtocol } from "./protocol.ts";
import { biconomyRuntime } from "./runtime.ts";
const source = fundingChain(43114);
const factory = "0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53";
const domain = {
  name: "USD Coin",
  version: "2",
  chainId: 43114,
  verifyingContract: source.token,
} as const;
const types = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const bad = () =>
  new InfrastructureError(
    400,
    "INVALID_PERMIT_FUNDING",
    "The source permit binding changed.",
  );
const entryEvent = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)",
]);
const executeParams = [{ type: "bytes32" }, { type: "bytes" }] as const;
const batchParams = [
  {
    type: "tuple[]",
    components: [
      { name: "target", type: "address" },
      { name: "value", type: "uint256" },
      { name: "callData", type: "bytes" },
    ],
  },
] as const;
function canonicalBytes(
  p: PreparedPermitFunding,
  index: number,
  key: "initCode" | "callData",
) {
  let bytes = (
    key === "initCode"
      ? permitProtocol.initCode
      : permitProtocol.callData[index]!
  ).toLowerCase();
  for (const [from, to] of [
    [permitProtocol.owner, p.owner],
    [permitProtocol.companion, p.companion],
    [permitProtocol.deposit, p.depositAddress],
    [permitProtocol.node, p.quote.node],
  ])
    bytes = bytes.replaceAll(
      from!.slice(2).toLowerCase(),
      to!.slice(2).toLowerCase(),
    );
  if (key === "callData") {
    if (index === 0)
      bytes = bytes.replaceAll(
        BigInt(permitProtocol.fee).toString(16).padStart(64, "0"),
        BigInt(p.maximumFeeAtoms).toString(16).padStart(64, "0"),
      );
    if (index === 1)
      bytes = bytes.replaceAll(
        BigInt(permitProtocol.principal).toString(16).padStart(64, "0"),
        BigInt(p.principalAtoms).toString(16).padStart(64, "0"),
      );
    if (index === 2) {
      bytes = bytes.replaceAll(
        (BigInt(permitProtocol.nonce) + 1n).toString(16).padStart(64, "0"),
        (BigInt(p.quote.userOps[1]!.userOp.nonce) + 1n)
          .toString(16)
          .padStart(64, "0"),
      );
      bytes = bytes.replaceAll(
        (BigInt(permitProtocol.nonce) >> 64n).toString(16).padStart(48, "0"),
        (BigInt(p.quote.userOps[1]!.userOp.nonce) >> 64n)
          .toString(16)
          .padStart(48, "0"),
      );
    }
  }
  return bytes;
}
export function permitMessage(p: PreparedPermitFunding) {
  return {
    owner: p.owner as Address,
    spender: p.companion as Address,
    value: BigInt(p.maximumSourceDebitAtoms),
    nonce: BigInt(p.permitNonce),
    deadline: BigInt(p.quote.hash),
  };
}
/** Reconstruct actual ERC-4337 hashes and double-hashed MEE leaves; metadata is not authority. */
export function validatePreparedPermitFunding(
  value: unknown,
): PreparedPermitFunding {
  const p = preparedPermitFundingSchema.parse(value),
    q = p.quote,
    fee = BigInt(p.maximumFeeAtoms),
    principal = BigInt(p.principalAtoms),
    debit = BigInt(p.maximumSourceDebitAtoms);
  if (
    !same(p.token, source.token) ||
    !same(p.refundOwner, p.owner) ||
    new Set(
      [p.owner, p.companion, p.depositAddress].map((v) => v.toLowerCase()),
    ).size !== 3 ||
    principal <= 0n ||
    fee <= 0n ||
    principal + fee !== debit ||
    debit > BigInt(p.budgetAtoms) ||
    !same(q.paymentInfo.eoa, p.owner) ||
    !same(q.paymentInfo.sender, p.companion) ||
    !same(q.paymentInfo.token, p.token) ||
    q.paymentInfo.tokenWeiAmount !== p.maximumFeeAtoms ||
    !same(p.trigger.tokenAddress, p.token) ||
    p.trigger.amount !== p.maximumSourceDebitAtoms
  )
    throw bad();
  const leaves = q.userOps.map((op) => {
    const u = op.userOp,
      packed = u.paymasterAndData;
    if (
      !same(u.sender, p.companion) ||
      (u.initCode !== "0x" &&
        !u.initCode.toLowerCase().startsWith(factory.toLowerCase())) ||
      packed.length < 106 ||
      op.upperBoundTimestamp <= op.lowerBoundTimestamp ||
      (op.upperBoundTimestamp - op.lowerBoundTimestamp > 900 &&
        op.lowerBoundTimestamp !== 0)
    )
      throw bad();
    const userOpHash = getUserOperationHash({
      chainId: 43114,
      entryPointAddress: entryPoint07Address,
      entryPointVersion: "0.7",
      userOperation: {
        sender: u.sender as Address,
        nonce: BigInt(u.nonce),
        ...(u.initCode === "0x"
          ? {}
          : {
              factory: u.initCode.slice(0, 42) as Address,
              factoryData: ("0x" + u.initCode.slice(42)) as Hex,
            }),
        callData: u.callData as Hex,
        callGasLimit: BigInt(u.callGasLimit),
        verificationGasLimit: BigInt(u.verificationGasLimit),
        preVerificationGas: BigInt(u.preVerificationGas),
        maxFeePerGas: BigInt(u.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(u.maxPriorityFeePerGas),
        paymaster: packed.slice(0, 42) as Address,
        paymasterVerificationGasLimit: BigInt("0x" + packed.slice(42, 74)),
        paymasterPostOpGasLimit: BigInt("0x" + packed.slice(74, 106)),
        paymasterData: ("0x" + packed.slice(106)) as Hex,
        signature: "0x",
      },
    });
    const mee = keccak256(
      keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
          [
            userOpHash,
            BigInt(op.lowerBoundTimestamp),
            BigInt(op.upperBoundTimestamp),
          ],
        ),
      ),
    );
    if (!same(userOpHash, op.userOpHash) || !same(mee, op.meeUserOpHash))
      throw bad();
    return mee;
  });
  if (!same(SimpleMerkleTree.of(leaves, { sortLeaves: true }).root, q.hash))
    throw bad();
  for (const [index, op] of q.userOps.entries()) {
    if (
      !same(op.userOp.callData, canonicalBytes(p, index, "callData")) ||
      (op.userOp.initCode !== "0x" &&
        !same(op.userOp.initCode, canonicalBytes(p, 0, "initCode"))) ||
      (index !== 0 && op.userOp.initCode !== "0x")
    )
      throw bad();
  }
  if (
    q.paymentInfo.initCode !== q.userOps[0]!.userOp.initCode ||
    q.paymentInfo.nonce !== q.userOps[0]!.userOp.nonce
  )
    throw bad();
  const [payment, main, cleanup] = q.userOps;
  if (
    !payment ||
    !main ||
    !cleanup ||
    payment.isCleanUpUserOp === true ||
    main.isCleanUpUserOp !== false ||
    cleanup.isCleanUpUserOp !== true ||
    !payment.userOp.callData.startsWith("0xe9ae5c53") ||
    !main.userOp.callData.startsWith("0xe9ae5c53") ||
    !cleanup.userOp.callData.startsWith("0x7eba07b8")
  )
    throw bad();
  const [payMode, payData] = decodeAbiParameters(
    executeParams,
    ("0x" + payment.userOp.callData.slice(10)) as Hex,
  );
  const expectedFee = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transferFrom",
    args: [p.owner as Address, q.node as Address, fee],
  });
  if (
    payMode !== "0x" + "00".repeat(32) ||
    !same(payData, `${p.token}${"00".repeat(32)}${expectedFee.slice(2)}`)
  )
    throw bad();
  const [mode, data] = decodeAbiParameters(
      executeParams,
      ("0x" + main.userOp.callData.slice(10)) as Hex,
    ),
    [calls] = decodeAbiParameters(batchParams, data);
  const expected = [
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "transferFrom",
      args: [p.owner as Address, p.companion as Address, principal],
    }),
    encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [p.depositAddress as Address, principal],
    }),
  ];
  if (
    mode !== "0x01" + "00".repeat(31) ||
    calls.length !== 2 ||
    calls.some(
      (c, i) =>
        !same(c.target, p.token) ||
        c.value !== 0n ||
        !same(c.callData, expected[i]!),
    )
  )
    throw bad();
  return p;
}
export type QuoteResult = {
  companion: string;
  permitNonce: string;
  quote: unknown;
  trigger: unknown;
};
export type ChainReceipt = {
  transactionHash: string;
  blockHash: string;
  blockNumber: string;
  status: string;
  logs: Array<{ address: string; topics: Hex[]; data: Hex; logIndex: number }>;
};
export type BiconomyDependencies = {
  quote(input: PermitFundingInput): Promise<QuoteResult>;
  execute(
    signed: SubmitPermitFunding["signedQuote"],
  ): Promise<{ hash: string }>;
  explorer(hash: string): Promise<unknown>;
  chainReceipt(hash: string): Promise<ChainReceipt | null>;
};
export type BiconomyConfig = {
  apiKey?: string;
  rpcUrl?: string;
  now?: () => number;
  coordination?: OperationCoordinator;
  dependencies?: BiconomyDependencies;
  fetcher?: typeof fetch;
};
export class BiconomySourceFunding implements PermitSourceFunding {
  readonly configured: boolean;
  private readonly now: () => number;
  private readonly dependencies: BiconomyDependencies;
  constructor(private readonly config: BiconomyConfig = {}) {
    this.configured = !!config.apiKey?.trim();
    this.now = config.now ?? Date.now;
    this.dependencies = config.dependencies ?? biconomyRuntime(config);
  }
  private requireKey() {
    if (!this.configured)
      throw new InfrastructureError(
        503,
        "BICONOMY_UNCONFIGURED",
        "Avalanche source funding is not configured.",
      );
  }
  async prepare(input: PermitFundingInput): Promise<PreparedPermitFunding> {
    this.requireKey();
    if (
      !/^[1-9][0-9]{0,38}$/.test(input.amount) ||
      !/^[1-9][0-9]{0,38}$/.test(input.budget) ||
      BigInt(input.amount) > BigInt(input.budget) ||
      same(input.owner, input.recipient)
    )
      throw bad();
    const raw = await this.dependencies.quote(input),
      quote = permitQuoteSchema.parse(raw.quote);
    const p = validatePreparedPermitFunding({
      version: 3,
      transport: "biconomy-permit",
      chainId: 43114,
      owner: getAddress(input.owner),
      token: source.token,
      originAsset: source.originAsset,
      depositAddress: getAddress(input.recipient),
      refundOwner: getAddress(input.owner),
      principalAtoms: input.amount,
      budgetAtoms: input.budget,
      maximumSourceDebitAtoms: (raw.trigger as { amount: string }).amount,
      maximumFeeAtoms: quote.paymentInfo.tokenWeiAmount,
      permitNonce: raw.permitNonce,
      companion: raw.companion,
      meeVersion: "2.2.3",
      quote,
      trigger: raw.trigger,
    });
    if (
      p.quote.userOps.some(
        (o) =>
          o.upperBoundTimestamp <= this.now() / 1000 + 15 ||
          o.lowerBoundTimestamp > this.now() / 1000 + 5,
      )
    )
      throw bad();
    return p;
  }
  async plan(input: PermitFundingInput) {
    this.requireKey();
    const requested = BigInt(input.amount),
      budget = BigInt(input.budget);
    let amount =
      requested < (budget * 9n) / 10n ? requested : (budget * 9n) / 10n;
    for (let attempt = 0; attempt < 4; attempt++) {
      const p = await this.prepare({
          ...input,
          amount: amount.toString(),
          budget: (budget + budget).toString(),
        }),
        fee = BigInt(p.maximumFeeAtoms);
      const next = requested < budget - fee ? requested : budget - fee;
      if (amount + fee <= budget && (amount === next || attempt === 3))
        return {
          version: 3,
          transport: p.transport,
          chainId: 43114,
          sourceChainId: 43114,
          owner: p.owner,
          token: p.token,
          originAsset: p.originAsset,
          amount: p.principalAtoms,
          principalAtoms: p.principalAtoms,
          budget: input.budget,
          feeCap: fee.toString(),
          maximumFeeAtoms: fee.toString(),
          remainingBudget: (budget - amount - fee).toString(),
          expiresAtMs:
            Math.min(...p.quote.userOps.map((o) => o.upperBoundTimestamp)) *
            1000,
          preparedFunding: { ...p, budgetAtoms: input.budget },
          executionAvailable: false,
        };
      if (fee >= budget) throw bad();
      amount = next;
    }
    throw new InfrastructureError(
      502,
      "BICONOMY_BUDGET_UNSTABLE",
      "Could not fit the source fee inside the approved budget.",
    );
  }
  async submit(input: SubmitPermitFunding): Promise<Hex> {
    this.requireKey();
    const parsed = submitPermitFundingSchema.parse(input),
      p = validatePreparedPermitFunding(parsed.prepared),
      { signature, ...unsigned } = parsed.signedQuote;
    if (!isDeepStrictEqual(unsigned, p.quote)) throw bad();
    const [token, spender, separator, typehash, amount, chain, nonce, v, r, s] =
      decodeAbiParameters(
        [
          { type: "address" },
          { type: "address" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "bytes32" },
          { type: "bytes32" },
        ],
        ("0x" + signature.slice(10)) as Hex,
      );
    if (
      !same(token, p.token) ||
      !same(spender, p.companion) ||
      separator !==
        hashDomain({
          domain: { ...domain, chainId: 43114n },
          types: {
            EIP712Domain: [
              { name: "name", type: "string" },
              { name: "version", type: "string" },
              { name: "chainId", type: "uint256" },
              { name: "verifyingContract", type: "address" },
            ],
          },
        }) ||
      typehash !==
        keccak256(
          new TextEncoder().encode(
            "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)",
          ),
        ) ||
      amount !== BigInt(p.maximumSourceDebitAtoms) ||
      chain !== 43114n ||
      nonce !== BigInt(p.permitNonce) ||
      (v !== 27n && v !== 28n) ||
      !same(
        await recoverTypedDataAddress({
          domain,
          types,
          primaryType: "Permit",
          message: permitMessage(p),
          signature: { r, s, v },
        }),
        p.owner,
      )
    )
      throw bad();
    if (this.config.coordination) {
      await this.config.coordination.bind(
        "source-permit-nonce",
        [43114, p.owner.toLowerCase(), p.permitNonce],
        p.quote.hash.toLowerCase(),
        253402300799000,
      );
      // Keep the exact signed payload immutable across replicas, but allow its
      // retransmission when a transport response was lost. The quote root and
      // both permit/EntryPoint nonces make this an idempotent replay, never a
      // fresh authorization or a second principal spend.
      await this.config.coordination.bind(
        "source-permit-submit",
        p.quote.hash.toLowerCase(),
        parsed.signedQuote,
        253402300799000,
      );
    }
    const result = await this.dependencies.execute(parsed.signedQuote);
    if (!same(result.hash, p.quote.hash))
      throw new InfrastructureError(
        502,
        "BICONOMY_SUBMISSION_UNCERTAIN",
        "Reconcile the saved source permit before any replacement.",
      );
    return p.quote.hash as Hex;
  }
  async receipt(input: ReceiptPermitFunding): Promise<PermitFundingReceipt> {
    this.requireKey();
    const parsed = receiptPermitFundingSchema.parse(input),
      p = validatePreparedPermitFunding(parsed.prepared);
    if (!same(parsed.quoteHash, p.quote.hash)) throw bad();
    const base = {
      version: 3 as const,
      transport: "biconomy-permit" as const,
      sourceChainId: 43114 as const,
      quoteHash: p.quote.hash,
      found: false,
      success: false,
      cleanupComplete: false,
      receipts: [] as ChainReceipt[],
    };
    const explorer = (await this.dependencies.explorer(p.quote.hash)) as {
      userOps?: Array<{
        userOpHash?: string;
        meeUserOpHash?: string;
        chainId?: string;
        executionData?: string;
        executionStatus?: string;
      }>;
    };
    if (!Array.isArray(explorer.userOps) || explorer.userOps.length < 3)
      return { ...base, status: "pending" };
    const receipts = new Map<string, ChainReceipt>();
    const executed: boolean[] = [];
    let principalTransaction: string | undefined;
    for (const [index, op] of p.quote.userOps.entries()) {
      const candidates = explorer.userOps.filter((o) =>
        same(o.userOpHash ?? "", op.userOpHash),
      );
      if (candidates.length !== 1) return { ...base, status: "uncertain" };
      const found = candidates[0]!;
      if (
        found.chainId !== "43114" ||
        !same(found.meeUserOpHash ?? "", op.meeUserOpHash)
      )
        return { ...base, status: "uncertain" };
      if (!/^0x[0-9a-f]{64}$/i.test(found.executionData ?? ""))
        return { ...base, status: "pending" };
      const tx = found.executionData!;
      let receipt = receipts.get(tx.toLowerCase());
      if (!receipt) {
        receipt = (await this.dependencies.chainReceipt(tx)) ?? undefined;
        if (!receipt) return { ...base, status: "pending" };
        receipts.set(tx.toLowerCase(), receipt);
      }
      if (receipt.status !== "success")
        return { ...base, status: "uncertain", found: true };
      const events = receipt.logs
        .filter((l) => same(l.address, entryPoint07Address))
        .flatMap((l) => {
          try {
            const event = decodeEventLog({
              abi: entryEvent,
              data: l.data,
              topics: l.topics as [Hex, ...Hex[]],
            });
            return same(event.args.userOpHash, op.userOpHash)
              ? [event.args]
              : [];
          } catch {
            return [];
          }
        });
      if (
        events.length !== 1 ||
        !same(events[0]!.sender, p.companion) ||
        !same(events[0]!.paymaster, op.userOp.paymasterAndData.slice(0, 42)) ||
        events[0]!.nonce !== BigInt(op.userOp.nonce)
      )
        return { ...base, status: "uncertain" };
      executed.push(events[0]!.success);
      if (index === 1) principalTransaction = tx;
    }
    let debit = 0n,
      principal = 0n,
      refund = 0n,
      fee = 0n,
      ownerToCompanion = 0n;
    for (const receipt of receipts.values())
      for (const log of receipt.logs) {
        if (!same(log.address, p.token)) continue;
        let args: { from: Address; to: Address; value: bigint };
        try {
          const event = decodeEventLog({
            abi: erc20Abi,
            data: log.data,
            topics: log.topics as [Hex, ...Hex[]],
          });
          if (event.eventName !== "Transfer") continue;
          args = event.args;
        } catch {
          continue;
        }
        if (same(args.from, p.owner)) {
          debit += args.value;
          if (same(args.to, p.companion)) ownerToCompanion += args.value;
          else if (same(args.to, p.quote.node)) fee += args.value;
          else return { ...base, status: "uncertain" };
        }
        if (same(args.from, p.companion)) {
          if (same(args.to, p.depositAddress)) principal += args.value;
          else if (same(args.to, p.owner)) refund += args.value;
          else return { ...base, status: "uncertain" };
        }
      }
    const evidence = {
      ...base,
      found: true,
      sourceDebitAtoms: debit.toString(),
      principalAtoms: principal.toString(),
      refundAtoms: refund.toString(),
      receipts: [...receipts.values()],
    };
    if (
      debit > BigInt(p.maximumSourceDebitAtoms) ||
      fee > BigInt(p.maximumFeeAtoms) ||
      ownerToCompanion > BigInt(p.principalAtoms) ||
      refund > ownerToCompanion ||
      principal + refund !== ownerToCompanion
    )
      return { ...evidence, status: "uncertain" };
    const cleanupComplete = executed[2] === true;
    if (
      executed.every(Boolean) &&
      principal === BigInt(p.principalAtoms) &&
      ownerToCompanion === principal
    )
      return {
        ...evidence,
        status: "confirmed",
        success: true,
        cleanupComplete,
        transactionHash: principalTransaction,
      };
    if (
      cleanupComplete &&
      principal === 0n &&
      refund > 0n &&
      refund === ownerToCompanion
    )
      return { ...evidence, status: "refunded", cleanupComplete };
    return {
      ...evidence,
      status: cleanupComplete ? "failed" : "uncertain",
      cleanupComplete,
    };
  }
}
