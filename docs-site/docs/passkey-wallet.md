---
id: passkey-wallet
title: Passkey wallet
description: How the Gizu passkey wallet works, why there is no seed phrase and how backup and recovery work.
---

# Passkey wallet

Gizu is a **self-custody wallet**. Your keys live on your phone and never leave it. Gizu's servers can't move your money, and neither can anyone else.

## No seed phrase

Most crypto wallets hand you 12 or 24 words to write down and guard forever. Gizu doesn't. When you create a wallet, your phone generates the key material locally and keeps it in encrypted storage. Your **passkey** is what unlocks it.

## Unlocking with a passkey

A passkey is the same technology apps use for passwordless sign-in. You use it the way you unlock your phone:

- Face ID or Touch ID on iPhone
- Fingerprint or screen lock on Android
- A passkey manager that supports PRF

:::note Why PRF matters
Gizu uses a passkey feature called **PRF** to encrypt your wallet backup. iCloud Keychain and Google Password Manager support it; some third-party managers don't. If yours doesn't, the app tells you during setup.
:::

## Approving transactions

Every investment, sale and withdrawal is reviewed and signed on your device. Before asking for your passkey, Gizu shows you what will happen:

- the amount that leaves your balance, including fees
- the minimum you are guaranteed to receive
- the chain and the number of wallets involved

Checking your private balance uses a separate, read-only approval. Reading a balance never authorizes spending.

## Your accounts

One wallet holds several accounts. You don't manage them yourself, but it helps to know what they are:

| Account       | What it's for                                                          |
| ------------- | ---------------------------------------------------------------------- |
| Funding       | Your public receiving address. USDC you add arrives here.              |
| Private       | Your private USDC balance, held in the confidential layer.             |
| Fresh wallets | New addresses created for each investment or withdrawal. Never reused. |

All of them come from the same key material, so one backup covers them all. Technical details are in the [Security model](./security.md#key-derivation).

## Backup and recovery

When you create your wallet, Gizu makes an **encrypted backup file** and checks that it can be decrypted before the wallet is ready to use. Keep that file somewhere safe, such as iCloud Drive or Google Drive.

To restore your wallet on a new phone, you need **both**:

1. the encrypted backup file, and
2. your original passkey.

:::warning
Gizu can't recover your wallet for you. If you lose your passkey or your backup, the wallet can't be restored. Keep your passkey synced through your passkey manager so it survives a lost or replaced phone.
:::

After a restore, Gizu scans for your earlier wallets and balances. Your holdings come back; the in-app history of past operations may not.
