import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func returnRedeemedAsset(_ walletId: String, redemption: String, action: String, native: Bool)
    async throws
    -> [String: Any]
  {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try EarnVaultEngine.requireWallet(wallet, walletId: walletId)
    try require(wallet.id == wallet.journalId && !wallet.discoveryRecoveryRequired)
    let journal = EarnVaultJournal(store: store, record: wallet)
    let rpc = EarnVaultRPC()
    let api = ConfidentialBalance()
    let owner = try deriveEarnCycleAddresses(
      entropy: wallet.entropy, chainId: 1, cycleIndex: UInt32(wallet.earnCycleIndex))[1]
    let account = try deriveAccountAddresses(entropy: wallet.entropy)[2]
    var row = try journal.get(redemption)
    let slot: WritableKeyPath<EarnVaultRecord, EarnRedemptionReturn?> =
      native ? \.ethReturn : \.usdcReturn
    let token = native ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" : EarnValues.usdc
    let kind = native ? "returnEth" : "returnUsdc"
    func eth(_ wei: String) -> String {
      let padded = String(repeating: "0", count: max(0, 19 - wei.count)) + wei
      return String(padded.dropLast(18)) + "." + padded.suffix(18)
    }
    func check() throws {
      try checkAuthorization()
      let current = try flowWallet(walletId)
      defer { current.close() }
      try EarnVaultEngine.requireWallet(current, walletId: walletId)
      try require(
        current.journalId == wallet.journalId && !current.discoveryRecoveryRequired
          && Int(row.proposal.cycleIndex) == current.earnCycleIndex
          && row.proposal.expectedFrom.lowercased() == owner.lowercased()
          && row.proposal.kind == "vaultRedeemAll" && row.proposal.investmentSlot == nil
          && (!native || row.usdcReturn?.stage == "credited") && row.complete
          && row.steps.last?.residualShares == "0"
          && (try journal.get(redemption)).revision == row.revision)
    }
    try check()
    func persist(_ exit: EarnRedemptionReturn) throws {
      try check()
      row = try journal.update(redemption, revision: row.revision) { $0[keyPath: slot] = exit }
    }
    func broadcast() async throws {
      row = try await journal.sendReturn(row, slot: slot, authorize: check) {
        try await rpc.text("eth_sendRawTransaction", [$0])
      }
    }
    if var exit = row[keyPath: slot], !(exit.stage == "reverted" && action == "start") {
      guard ["load", "check", "retry"].contains(action) else { throw WalletFailure.invalid }
      do {
        let checkingCredit = exit.stage == "awaitingSettlement" && action == "check"
        try await exit.observe(rpc)
        if exit != row[keyPath: slot] { try persist(exit) }
        if exit.stage == "signed" && action == "retry" {
          let screen = try await presentWalletUI()
          try await screen.confirm(
            "Retry saved return",
            "Send the original signed transaction for "
              + (native ? eth(exit.amount) + " ETH." : cashoutUSDC(exit.amount) + " USDC."))
          _ = try await authorize(
            wallet.credential, walletId: walletId, purpose: "earn-return-retry:" + exit.hash)
          // Recheck the nonce and the unused deposit address after the user review.
          let fresh = try await EarnFusionRPC(rpc: rpc).state(
            owner: owner, order: nil, returnRecipient: exit.recipient, nativeReturn: native)
          if let sweep = exit.sweep {
            try require(
              fresh.usdcBalanceAtoms == "0" && fresh.nativeBalanceWei == sweep.balance
                && fresh.shares == "0" && fresh.wethBalanceAtoms == "0"
                && EarnValues.atLeast(sweep.gasPrice, fresh.baseFeeWei))
          } else {
            try require(fresh.usdcBalanceAtoms == exit.amount)
          }
          try require(
            fresh.nonce == exit.nonce && fresh.recipientCode == "0x"
              && fresh.recipientAssetBalanceAtoms == "0")
          try await broadcast()
        } else if checkingCredit {
          let screen = try await presentWalletUI()
          try await screen.confirm(
            "Check private return", "Verify the private USDC credit for this Ethereum transfer.")
          _ = try await authorize(
            wallet.credential, walletId: walletId, purpose: "earn-return-read:" + exit.hash)
          try check()
          let auth = try await earnSharedReturnRead(wallet, account: account, api: api)
          let proof = try await api.earnSettlement([
            "expected": exit.expected,
            "signedData": [
              "standard": "erc191", "payload": auth.payload, "signature": auth.signature,
            ],
          ])
          try exit.acceptCredit(proof, now: Int64(Date().timeIntervalSince1970 * 1000))
          if exit != row[keyPath: slot] { try persist(exit) }
        }
      } catch  where action == "load" { try check() }
      guard let saved = row[keyPath: slot] else { throw WalletFailure.invalid }
      return saved.snapshot
    }
    if action == "load" { return ["stage": "ready"] }
    try require(action == "start")
    func requireAvailable() throws {
      try check()
      try require(
        try journal.all().last(where: { $0.proposal.cycleIndex == row.proposal.cycleIndex })?
          .operationId == redemption)
      try assertCashoutInactive(store: store, record: wallet)
      try assertCashoutCanStart(store: store, record: wallet)
      let flows = EarnFlowJournal(store: store, record: wallet)
      try require(try flows.activeRows().isEmpty && flows.reservedAdmissionIds().isEmpty)
    }
    try requireAvailable()
    let operation = "return_" + UUID().uuidString
    let plan = try await api.ethereumReturnPlan([
      "owner": owner, "confidentialAccount": account, "returnAsset": native ? "native" : "usdc",
      "operationId": operation, "revision": 1, "settlementMode": "balance-delta-v1",
    ])
    if native && plan["code"] as? String == "ETH_RETURN_BELOW_GAS" {
      try check()
      return [
        "stage": "belowGas", "ethWei": try FundingAtoms.validate(rpcText(plan, "balanceWei")),
        "feeWei": try FundingAtoms.validate(rpcText(plan, "feeWei")),
      ]
    }
    let nowMs = { UInt64(Date().timeIntervalSince1970 * 1000) }
    let expiry = try CashoutJSON.uint(plan, "expiresAtMs")
    try require(
      try plan["kind"] as? String == kind && plan["operationId"] as? String == operation
        && plan["chainId"] as? Int == 1 && plan["revision"] as? Int == 1
        && rpcText(plan, "owner").lowercased() == owner.lowercased()
        && rpcText(plan, "refundOwner").lowercased() == owner.lowercased()
        && rpcText(plan, "confidentialAccount").lowercased() == account.lowercased()
        && expiry > nowMs() && expiry <= nowMs() + 60000)
    let recipient = try rpcText(plan, "recipient")
    let amount = try FundingAtoms.validate(rpcText(plan, "amountAtoms"))
    let identity: [String: Any] = [
      "operationId": operation, "revision": 1, "chainId": 1, "token": token,
      "recipient": recipient, "amountAtoms": amount,
      "quoteId": try EarnValues.hash(rpcText(plan, "quoteId")), "confidentialAccount": account,
      "refundOwner": owner,
    ]
    let quote = try await api.ethereumReturnBinding(identity)
    for key in ["operationId", "amountAtoms", "quoteId"] {
      try require(try rpcText(quote, key) == rpcText(identity, key))
    }
    for key in ["token", "recipient", "confidentialAccount", "refundOwner"] {
      try require(try rpcText(quote, key).lowercased() == rpcText(identity, key).lowercased())
    }
    let minimum = try FundingAtoms.validate(rpcText(quote, "minimumCreditAtoms"))
    let maximum = try FundingAtoms.validate(rpcText(quote, "maximumCreditAtoms"))
    let envelope = try rpcText(quote, "recoveryEnvelope")
    let fee = try CashoutJSON.uint(quote, "providerFeeBps")
    try require(
      try quote["revision"] as? Int == 1 && quote["chainId"] as? Int == 1
        && rpcText(quote, "originAsset")
          == (native ? "nep141:eth.omft.near" : EarnRedemptionReturn.originAsset)
        && minimum == rpcText(plan, "minimumCreditAtoms") && minimum != "0"
        && EarnValues.atLeast(maximum, minimum) && (1...65536).contains(envelope.utf8.count)
        && fee <= 100 && fee == CashoutJSON.uint(plan, "providerFeeBps"))
    let binding = try NativeEarnQuoteBinding(
      operationId: operation, revision: 1, quoteId: rpcText(quote, "quoteId"), chainId: 1,
      token: token, recipient: recipient, amountAtoms: amount,
      confidentialAccount: account, refundOwner: owner,
      expiresAt: CashoutJSON.uint(quote, "expiresAt"),
      authenticatedBodyHash: EarnValues.hash(rpcText(quote, "authenticatedBodyHash")),
      feePolicy: CashoutJSON.text(EarnValues.object(quote["feePolicy"] as Any)))
    var proposal = identity
    proposal.removeValue(forKey: "token")
    proposal["kind"] = kind
    proposal["cycleIndex"] = wallet.earnCycleIndex
    proposal["expectedFrom"] = owner
    for key in [
      "nonce", "deadline", "gasLimit", "maxFeePerGasWei", "priorityFeePerGasWei",
      "maximumGasCostWei", "withdrawalReserveWei",
    ] { proposal[key] = plan[key] }
    let reader = EarnFusionRPC(rpc: rpc)
    let state = try await reader.state(
      owner: owner, order: nil, returnRecipient: recipient, nativeReturn: native)
    let core = try EthereumLiquidityTransactionOperation(
      proposal: CashoutJSON.text(proposal), entropy: wallet.entropy)
    defer { core.invalidate() }
    let review = try core.prepare(
      revision: 1, current: state, fusionQuote: nil, returnQuote: binding)
    let hash = try core.reviewHash()
    let gas = try FundingAtoms.validate(rpcText(plan, "maximumGasCostWei"))
    let screen = try await presentWalletUI()
    let details: String
    if native {
      try require(try FundingAtoms.add(amount, gas) == state.nativeBalanceWei)
      details =
        "Investment balance: " + eth(state.nativeBalanceWei) + " ETH. Network fee: " + eth(gas)
        + " ETH. Return: " + eth(amount) + " ETH."
    } else {
      details =
        "Send " + cashoutUSDC(amount) + " USDC. Maximum Ethereum gas: " + eth(gas)
        + " ETH. Remaining ETH stays in your investment wallet."
    }
    try await screen.confirm(
      native ? "Return remaining ETH" : "Return USDC to private balance",
      details + " Minimum private credit: " + cashoutUSDC(minimum) + " USDC.\n" + review)
    _ = try await authorize(
      wallet.credential, walletId: walletId,
      purpose: (native ? "earn-eth-return:" : "earn-usdc-return:") + hash)
    try check()
    let baseline = try await api.returnBaseline(
      earnSharedReturnRead(wallet, account: account, api: api), address: account)
    let fresh = try await reader.state(
      owner: owner, order: nil, returnRecipient: recipient, nativeReturn: native)
    try requireAvailable()
    try require(expiry > nowMs())
    try core.approve(revision: 1, reviewHash: hash)
    let tx = try core.sign(revision: 1, current: fresh)
    try require(
      tx.from.lowercased() == owner.lowercased() && tx.operationId == operation
        && tx.reviewHash == hash && tx.nonce == fresh.nonce)
    try persist(
      EarnRedemptionReturn(
        operationId: operation, owner: owner, account: account, recipient: recipient,
        amount: amount, minimum: minimum, maximum: maximum,
        baseline: baseline, quoteEnvelope: envelope, raw: tx.rawTransaction,
        hash: EarnValues.hash(tx.transactionHash), nonce: tx.nonce,
        deadline: CashoutJSON.uint(plan, "deadline"),
        sweep: native
          ? .init(balance: fresh.nativeBalanceWei, gasPrice: try rpcText(plan, "maxFeePerGasWei"))
          : nil))
    try await broadcast()
    guard let saved = row[keyPath: slot] else { throw WalletFailure.invalid }
    return saved.snapshot
  }
}
