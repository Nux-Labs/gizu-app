import assert from "node:assert/strict";

import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  numberToHex,
  padHex,
  stringToHex,
  toEventSelector,
  type Address,
  type Hex,
} from "viem";
import {
  entryPoint08Abi,
  getUserOperationHash,
  type UserOperation,
  toUserOperation,
} from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";

const addr = (n: number) => numberToHex(n, { size: 20 }) as Address;
const word = (n: number) => numberToHex(n, { size: 32 });
const hash = (s: string) => keccak256(stringToHex(s));
const key = privateKeyToAccount(word(123));
const owner = key.address,
  entryPoint = "0x4337084d9e255ff0702461cf8895ce9e3b5ff108" as const,
  implementation = "0xe6cae83bde06e4c305530e199d7217f42808555b" as const,
  paymaster = "0x888888888888ec68a58ab8094cc1ad20ba3d2402" as const,
  gasToken = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as const,
  treasury = addr(304);
const txHash = hash("bundle"),
  blockHash = hash("block"),
  parent = hash("parent"),
  sibling = addr(305);
const event = toEventSelector(
  "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)",
);
const sponsor = toEventSelector(
  "UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)",
);
const transfer = toEventSelector("Transfer(address,address,uint256)");
const before = toEventSelector("BeforeExecution()");
const designation = concatHex(["0xef0100", implementation]);
const marker = "0x7702000000000000000000000000000000000000" as Hex;
const chainId = 8453;
const codes = {
  entryPoint: "0x6001",
  implementation: "0x6002",
  paymaster: "0x6003",
  gasToken: "0x6004",
} as const;
const expectedCode = Object.fromEntries(
  Object.entries(codes).map(([k, v]) => [k, keccak256(v)]),
) as Record<keyof typeof codes, Hex>;
const accounts = { entryPoint, implementation, paymaster, gasToken };
function fixture(
  targetFirst = false,
  callData: Hex = "0xabcdef01",
  business: Array<{ address: Address; topics: Hex[]; data: Hex }> = [],
) {
  const data = new Uint8Array(182);
  data[0] = 2;
  data.set(Buffer.from(gasToken.slice(2), "hex"), 14);
  data[81] = 1;
  data.set(Buffer.from(treasury.slice(2), "hex"), 98);
  const pm = concatHex([
    paymaster,
    numberToHex(20000, { size: 16 }),
    numberToHex(20000, { size: 16 }),
    `0x${Buffer.from(data).toString("hex")}`,
  ]);
  const op = {
    sender: owner,
    nonce: 2n,
    initCode: marker,
    callData,
    accountGasLimits: word(2),
    preVerificationGas: 1n,
    gasFees: word(3),
    paymasterAndData: pm,
    signature: "0x12" as Hex,
  };
  const other = {
    ...op,
    sender: sibling,
    nonce: 5n,
    initCode: "0x" as Hex,
    paymasterAndData: "0x" as Hex,
  };
  const operationHash = (o: typeof op) =>
    getUserOperationHash({
      chainId,
      entryPointAddress: entryPoint,
      entryPointVersion: "0.8",
      userOperation: {
        ...toUserOperation<Omit<UserOperation<"0.8">, "authorization">>(o),
        authorization: {
          address: implementation,
          nonce: 0,
          chainId,
          r: "0x",
          s: "0x",
          yParity: 0,
        },
      },
    });
  const target = operationHash(op),
    otherHash = operationHash(other);
  const operations = targetFirst ? [op, other] : [other, op];
  const input = encodeFunctionData({
    abi: entryPoint08Abi,
    functionName: "handleOps",
    args: [operations, addr(500)],
  });
  const tx = {
    hash: txHash,
    from: addr(500),
    to: entryPoint,
    input,
    value: "0x0",
    blockHash,
    blockNumber: "0x10",
    transactionIndex: "0x0",
    type: "0x2",
    nonce: "0x0",
    authorizationList: undefined as unknown,
  };
  const block = {
    hash: blockHash,
    parentHash: parent,
    number: "0x10",
    timestamp: "0x80",
    transactions: [tx],
  };
  const log = (address: Address, topics: Hex[], data: Hex) => ({
    address,
    topics,
    data,
    logIndex: "0x0",
    removed: false,
    transactionHash: txHash,
    transactionIndex: "0x0",
    blockHash,
    blockNumber: "0x10",
  });
  const fee = () =>
    log(gasToken, [transfer, padHex(owner), padHex(treasury)], word(8));
  const sponsored = log(
    paymaster,
    [sponsor, target, padHex(owner)],
    encodeAbiParameters(
      [
        { type: "uint8" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
      ],
      [1, gasToken, 8n, 1n],
    ),
  );
  const end = (o: typeof op, h: Hex) =>
    log(
      entryPoint,
      [
        event,
        h,
        padHex(o.sender),
        padHex(o.sender === owner ? paymaster : addr(0)),
      ],
      encodeAbiParameters(
        [
          { type: "uint256" },
          { type: "bool" },
          { type: "uint256" },
          { type: "uint256" },
        ],
        [o.nonce, true, 100n, 10n],
      ),
    );
  const execution = log(entryPoint, [before], "0x");
  const events = business.map((item) =>
    log(item.address, item.topics, item.data),
  );
  const eventList = targetFirst
    ? [
        ...events,
        fee(),
        sponsored,
        end(op, target),
        fee(),
        end(other, otherHash),
      ]
    : [
        fee(),
        end(other, otherHash),
        ...events,
        fee(),
        sponsored,
        end(op, target),
      ];
  const logs = [fee(), execution, ...eventList];
  logs.forEach((item, i) => {
    item.logIndex = numberToHex(i + 10);
  });
  const receipt = {
    to: entryPoint,
    from: tx.from,
    transactionHash: txHash,
    transactionIndex: tx.transactionIndex,
    blockHash,
    blockNumber: block.number,
    status: "0x1",
    logs,
  };
  const expected = {
    chainId,
    owner,
    transactionHash: txHash,
    userOperationHash: target,
    originalEntryPointNonce: "2",
    callData: op.callData,
    maximumFeeTokenAtoms: "8",
    ...accounts,
    codeHashes: expectedCode,
  };
  const config = {
    prior: designation as Hex,
    final: "0x11",
    reorg: false,
    badCode: false,
  };
  let reads = 0;
  const rpc = async (method: string, p: unknown[]) => {
    if (method === "eth_chainId") return numberToHex(chainId);
    if (method === "eth_getTransactionReceipt") return receipt;
    if (method === "eth_getTransactionByHash") return tx;
    if (method === "eth_getBlockByNumber") {
      if (p[0] === "finalized")
        return { number: config.final, hash: hash("final") };
      if (p[0] === "0xf") return { number: "0xf", hash: parent };
      assert.equal(p[0], "0x10");
      reads++;
      return {
        ...block,
        hash: config.reorg && reads > 1 ? hash("reorg") : blockHash,
        transactions: p[1] ? block.transactions : [txHash],
      };
    }
    if (method === "eth_getTransactionCount") return "0x0";
    if (method === "eth_getCode") {
      if (String(p[0]).toLowerCase() === owner.toLowerCase())
        return config.prior;
      const k = Object.keys(accounts).find(
        (k) =>
          accounts[k as keyof typeof accounts].toLowerCase() ===
          String(p[0]).toLowerCase(),
      ) as keyof typeof codes;
      return config.badCode && k === "implementation" ? "0x6009" : codes[k];
    }
    throw Error(method);
  };
  return { expected, rpc, tx, logs, config, receipt, block };
}

export {
  fixture,
  addr,
  hash,
  key,
  owner,
  entryPoint,
  implementation,
  paymaster,
  gasToken,
  chainId,
  transfer,
  before,
  parent,
  expectedCode,
  accounts,
};
