import {
  defineChain,
  encodeFunctionData,
  erc20Abi,
  type Address,
  type Chain,
} from "viem";
import { fundingChain } from "../pimlico/funding-chains.ts";
import { robinhoodChain } from "./robinhood-vault.ts";
import { earnChainSchema, type EarnChainId } from "../../domain/earn-vaults.ts";
import type { ExactCall } from "./vault.ts";

/** Destination-chain metadata only. No Account-1/source signing authority is
 * shared with the investment role. Native fee preparation owns gas separately. */
export function earnExecutionChain(chainId: number): Chain {
  if (!earnChainSchema.safeParse(chainId).success)
    throw new Error("Unsupported Earn chain");
  if (chainId === 4663) return robinhoodChain;
  if (chainId === 1)
    return defineChain({
      id: 1,
      name: "Ethereum",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: ["https://ethereum-rpc.publicnode.com"] } },
    });
  return fundingChain(chainId).chain;
}
export function assertEarnInvestmentRole(input: {
  purpose: string;
  role: string;
  chainId: number;
}): asserts input is {
  purpose: "earn-vault-v3";
  role: "investment";
  chainId: EarnChainId;
} {
  if (
    input.purpose !== "earn-vault-v3" ||
    input.role !== "investment" ||
    !earnChainSchema.safeParse(input.chainId).success
  ) {
    throw new Error("Earn investment authority required");
  }
}

/** Exact allowances also enforce the share ceiling for Morpho's exact-assets
 * withdrawal. A prior unlimited allowance must not bypass the new bound. */
export function approvalCalls(
  token: Address,
  spender: Address,
  amount: bigint,
  current: bigint,
  zeroReset: boolean,
): ExactCall[] {
  if (
    amount <= 0n ||
    amount >= 1n << 256n ||
    current < 0n ||
    current >= 1n << 256n
  )
    throw new Error("Invalid allowance");
  if (current === amount) return [];
  return [...(zeroReset && current !== 0n ? [0n] : []), amount].map(
    (value) => ({
      to: token,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: "approve",
        args: [spender, value],
      }),
    }),
  );
}
