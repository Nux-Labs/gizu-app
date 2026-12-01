---
id: withdrawing
title: Withdrawing
description: Move private USDC out of Gizu to fresh public wallets on the network you choose.
---

# Withdrawing

Your sale proceeds and vault returns land in your private USDC balance. **Withdraw** is how you take some of it out and make it public again.

## How to withdraw

1. On Home, tap **Withdraw**.
2. Enter an amount.
3. Pick the network to receive on: **Monad**, **Base**, **Arbitrum** or **Avalanche**.
4. Review and approve with your passkey.

Gizu sends the amount to **one to five fresh receiving wallets** on that network, all owned by your wallet. They show up in your portfolio as public USDC.

## What the review shows

- **You send**: the exact amount taken from your private balance. Fees are included.
- **You receive at least**: the guaranteed minimum that arrives, after fees.
- The network and the number of receiving wallets.

There's no extra funding or gas step: everything is paid from the withdrawal amount.

## Why fresh wallets?

Sending everything to one address would make the payout easy to spot. Splitting it across new wallets, with a randomized split, keeps the withdrawal from pointing straight back to your other activity. See [How privacy works](./privacy.md).

## If something is interrupted

Withdrawals save their progress. If the app closes or a network is slow, Gizu picks up where it left off. Once it's signed, a withdrawal keeps its original network and recipients, even if a quote expires or that network is later disabled for new withdrawals.

:::note
Sending USDC from Gizu straight to an outside address, such as an exchange, isn't available yet.
:::
