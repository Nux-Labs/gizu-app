---
id: adding-funds
title: Adding funds
description: Add USDC to Gizu from Monad, Base, Arbitrum or Avalanche.
---

# Adding funds

Gizu runs on **USDC**. Add it once, and you can invest it on any supported chain from the same balance.

## Send USDC to your funding address

1. On Home, tap **Add funds**.
2. Pick a network. Gizu shows a QR code and your funding address.
3. From an exchange or another wallet, send **native USDC on that same network** to the address.

The balance shows up in Gizu once the transfer confirms.

| Network           | Token | Notes                   |
| ----------------- | ----- | ----------------------- |
| Monad             | USDC  | Default network         |
| Base              | USDC  |                         |
| Arbitrum          | USDC  | Native USDC, not USDC.e |
| Avalanche C-Chain | USDC  | Native USDC, not USDC.e |

Contract addresses are on [Networks & contracts](./supported-networks.mdx#funding-usdc).

:::warning Use the right network and token
Send USDC only on the network you picked in the app. Bridged versions like USDC.e, or USDC on a network Gizu doesn't list, won't show up in your balance.
:::

:::note Rolling out
Monad is available to everyone. Base, Arbitrum and Avalanche are being enabled step by step. The network picker only lists networks that are enabled for your build.
:::

## You don't need a gas token

You never need ETH, MON or AVAX in your wallet. Network fees are paid in USDC out of the amount you invest, and every review screen shows them.

The amount you enter is your **total budget**: fees come out of it, and the rest is invested. If you enter 100 USDC, at most 100 USDC leaves your wallet.

## Balances on several networks

If you hold USDC on more than one network, Gizu adds it up into one cash balance. When you invest, it can draw from several networks at once. Each network may need its own signature, but you still review and approve the whole thing together.

## Card and bank top-ups

Buying USDC with a card or bank transfer is coming soon. Until then, buy USDC on an exchange and send it to your funding address.

## What happens to your funds

USDC you add stays in your public funding balance until you decide what to do with it. Nothing is moved, shielded or invested until you confirm. See [How Gizu works](./how-it-works.mdx#why-you-choose-first-then-shield).
