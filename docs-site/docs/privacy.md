---
id: privacy
title: How privacy works
description: How Gizu keeps your investments off the record, and the limits of that privacy.
---

# How privacy works

On a public blockchain, every transfer is visible forever. If someone knows your address, they can usually see everything you've bought with it. Gizu is built to break that direct link between the money you add and what you hold.

It does that with two layers.

<figure className="gizu-figure">
  <img src="/img/art/fresh-wallets.webp" alt="A single stream of value splits into several separate glass wallets." />
  <figcaption>One investment, several fresh wallets.</figcaption>
</figure>

## Private balance

When you confirm an investment, your USDC is credited to a **private balance** held in [Aurora Confidential Intents](./architecture.mdx#external-services). That balance, and transfers inside it, don't appear as ordinary balances on block explorers. Every investment starts from here, so there is no straight public line from your funding address to your holdings.

Sales and vault withdrawals come back to the same private balance.

## Fresh wallets

From the private balance, each investment is paid out to **one to five new wallets** on the target chain, all controlled by your wallet. Larger amounts use more wallets, and the split between them is randomized. No single address shows your full portfolio. In the app, you still see it all together.

## What is private, and what isn't

Gizu makes your investments much harder to trace. It doesn't make them invisible.

|                                                               | Publicly visible?                                    |
| ------------------------------------------------------------- | ---------------------------------------------------- |
| USDC arriving at your funding address                         | Yes                                                  |
| The transfer from your funding address into the private layer | Yes                                                  |
| Your private balance and transfers inside it                  | No, not as ordinary balances                         |
| Payouts to your fresh wallets                                 | Yes, but not directly linked to your funding address |
| What each fresh wallet holds                                  | Yes, per wallet                                      |
| Withdrawals to fresh receiving wallets                        | Yes, per wallet                                      |

:::warning The limits of privacy

- **Providers see parts of the flow.** The services that run the private balance and execute trades can observe parts of an operation.
- **Patterns can link wallets.** Timing, matching amounts or repeated habits can let an observer guess that two wallets belong together.
- **No promise of anonymity.** Gizu reduces the public link between your funds and your holdings. It doesn't guarantee complete anonymity or unlinkability.
  :::

## Tips for stronger privacy

- Don't invest the exact amount you just deposited.
- Leave some time between adding funds and investing.
- Keep the addresses of your fresh wallets to yourself.
- When you withdraw, don't send everything straight to an exchange account in your name in one go.
