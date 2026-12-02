---
id: investing
title: Investing
description: Tokenized stocks and yield vaults in Gizu, and what happens when you confirm an investment.
---

# Investing

Gizu brings onchain investments from different chains into one app. You pick the asset; Gizu takes care of the chains, conversions and wallets in between.

## Tokenized stocks

Onchain tokens that track listed stocks. Open **Swap**, pick a stock, enter an amount in USDC and review.

| Chain           | Issuer    | Settles in | Trading hours                        |
| --------------- | --------- | ---------- | ------------------------------------ |
| Robinhood Chain | Robinhood | USDG       | Follows the issuer's market sessions |
| Base            | Coinbase  | USDC       | Onchain, any time                    |

If a stock exists on both chains, it appears twice: once with the Robinhood Chain mark and once with a **Base** badge. Robinhood Chain rows come first.

New buys are limited to a curated list of stocks with deep enough liquidity, ranked by measured price impact. A stock that leaves the list stays sellable.

## Yield vaults

Lending strategies on **Morpho**, **Curvance** and **Aave**, run and curated by third parties. Each vault page shows the protocol, curator, deposit asset, TVL and APY.

You can withdraw part or all of a vault position. Withdrawals return to your private USDC balance, and the rest stays invested.

:::note Platform availability
Guided vault investing, with the same private funding and fresh wallets as stocks, is available on Android. On iOS, vault investing is currently limited.
:::

## Before you confirm

The review screen shows:

- the asset and the chain it lives on
- the amount that leaves your balance, fees included
- the minimum amount you are guaranteed to receive
- how many fresh wallets the investment is spread across

A stock or vault being listed doesn't mean it can be bought at that moment. Gizu fetches a live quote first; if there isn't one, or liquidity is too thin, the app tells you before you confirm.

## What happens when you confirm

You approve once with your passkey. Then Gizu:

1. Credits the amount to your **private USDC balance**, using existing private USDC first.
2. Pays it out to **one to five fresh wallets** on the target chain.
3. Has each wallet buy its share of the asset, or make its vault deposit.

The number of wallets depends on the amount, and the split between them is randomized. See [Transaction flows](./transaction-flows.mdx#fresh-wallet-distribution).

You can follow progress on the Swap screen. If something is interrupted, the operation pauses with its progress saved and continues when you come back.

:::warning Investment risk
Onchain assets can lose value. Vault returns come from the underlying strategy, change over time and aren't guaranteed. Privacy protects information about your investments. It doesn't protect you from investment risk.
:::
