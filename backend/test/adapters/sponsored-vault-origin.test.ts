import assert from "node:assert/strict";
import { test } from "node:test";
import { padHex, numberToHex, type Address } from "viem";
import { verifySponsoredVaultOrigin } from "../../src/adapters/earn/sponsored-vault-origin.ts";
import {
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
} from "../fixtures/sponsored-vault-origin.ts";
test("isolates each sponsored execution from validation and sibling logs", async () => {
  for (const first of [true, false]) {
    const f = fixture(first);
    const result = await verifySponsoredVaultOrigin(f.rpc, f.expected);
    assert.equal(result.actualGasFeeTokenAtoms, "8");
    assert.equal(result.entryPointNonce, "2");
    assert.ok(result.logs.every((l) => BigInt(l.logIndex) > 11n));
    assert.equal(
      result.logs.filter(
        (l) => l.address.toLowerCase() === gasToken.toLowerCase(),
      ).length,
      1,
    );
  }
});
test("rejects invalid finality, runtime, signed bounds and receipt partitions", async () => {
  const mutations: Array<(f: ReturnType<typeof fixture>) => void> = [
    (f) => {
      f.config.reorg = true;
    },
    (f) => {
      f.config.final = "0xf";
    },
    (f) => {
      f.config.badCode = true;
    },
    (f) => {
      f.config.prior = "0x";
    },
    (f) => {
      f.expected.userOperationHash = hash("other");
    },
    (f) => {
      f.expected.originalEntryPointNonce = "3";
    },
    (f) => {
      f.expected.callData = "0xdead";
    },
    (f) => {
      f.expected.maximumFeeTokenAtoms = "7";
    },
    (f) => {
      f.logs[4]!.topics[2] = padHex(paymaster);
    },
    (f) => {
      f.logs[1]!.topics = [transfer];
    },
    (f) => {
      f.logs[2]!.address = entryPoint;
      f.logs[2]!.topics = [before];
    },
    (f) => {
      f.logs[3]!.topics[2] = padHex(owner);
    },
    (f) => {
      f.logs[4]!.blockHash = parent;
    },
    (f) => {
      f.logs[4]!.logIndex = f.logs[3]!.logIndex;
    },
    (f) => {
      f.receipt.status = "0x0";
    },
    (f) => {
      f.tx.value = "0x1";
    },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    await assert.rejects(verifySponsoredVaultOrigin(f.rpc, f.expected));
  }
});
test("validates owner designation at execution time including same-block authorization", async () => {
  const f = fixture();
  f.config.prior = "0x";
  const auth = await key.signAuthorization({
    chainId,
    contractAddress: implementation,
    nonce: 0,
  });
  f.tx.type = "0x4";
  f.tx.authorizationList = [
    {
      ...auth,
      chainId: numberToHex(chainId),
      nonce: "0x0",
      yParity: numberToHex(auth.yParity!),
    },
  ];
  await verifySponsoredVaultOrigin(f.rpc, f.expected);
  const bad = await key.signAuthorization({
    chainId,
    contractAddress: addr(666),
    nonce: 0,
  });
  f.tx.authorizationList = [
    {
      ...bad,
      chainId: numberToHex(chainId),
      nonce: "0x0",
      yParity: numberToHex(bad.yParity!),
    },
  ];
  await assert.rejects(verifySponsoredVaultOrigin(f.rpc, f.expected));
});

test("checks earlier transactions for designation drift and ignores authorizations after the bundle", async () => {
  const f = fixture();
  async function authFor(contractAddress: Address, nonce: number) {
    const a = await key.signAuthorization({ chainId, contractAddress, nonce });
    return {
      ...a,
      chainId: numberToHex(chainId),
      nonce: numberToHex(nonce),
      yParity: numberToHex(a.yParity!),
    };
  }
  const first = {
    ...f.tx,
    hash: hash("earlier"),
    type: "0x4",
    authorizationList: [await authFor(addr(666), 0)],
  };
  f.tx.transactionIndex = "0x1";
  f.receipt.transactionIndex = "0x1";
  for (const l of f.logs) l.transactionIndex = "0x1";
  const last = {
    ...f.tx,
    hash: hash("later"),
    transactionIndex: "0x2",
    type: "0x4",
    authorizationList: [await authFor(implementation, 1)],
  };
  f.block.transactions.unshift(first);
  f.block.transactions.push(last);
  await assert.rejects(
    verifySponsoredVaultOrigin(f.rpc, f.expected),
    /account authorization/,
  );
  first.authorizationList = [await authFor(implementation, 0)];
  f.config.prior = "0x";
  await verifySponsoredVaultOrigin(f.rpc, f.expected);
  first.authorizationList = [await authFor(implementation, 1)];
  await assert.rejects(
    verifySponsoredVaultOrigin(f.rpc, f.expected),
    /initial authorization nonce/,
  );
});
