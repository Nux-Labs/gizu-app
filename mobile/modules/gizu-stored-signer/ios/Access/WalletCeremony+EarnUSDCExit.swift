import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func returnRedeemedUSDC(_ walletId: String, redemption: String, action: String) async throws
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
          && row.complete
          && row.steps.last?.residualShares == "0"
          && (try journal.get(redemption)).revision == row.revision)
    }
    try check()
    func persist(_ exit: EarnUSDCExit) throws {
      try check()
      row = try journal.update(redemption, revision: row.revision) { $0.usdcReturn = exit }
    }
    func broadcast() async throws {
      row = try await journal.sendUSDCExit(row, authorize: check) {
        try await rpc.text("eth_sendRawTransaction", [$0])
      }
    }
    if var exit = row.usdcReturn, !(exit.stage == "reverted" && action == "start") {
      guard ["load", "check", "retry"].contains(action) else { throw WalletFailure.invalid }
      do {
        let checkingCredit = exit.stage == "awaitingSettlement" && action == "check"
        try await exit.observe(rpc)
        if exit != row.usdcReturn { try persist(exit) }
        if exit.stage == "signed" && action == "retry" {
          let screen = try await presentWalletUI()
          try await screen.confirm(
            "Retry saved USDC return",
            "Send the original signed transaction for " + cashoutUSDC(exit.amount) + " USDC.")
          _ = try await authorize(
            wallet.credential, walletId: walletId, purpose: "earn-return-retry:" + exit.hash)
          // Recheck the nonce and the unused deposit address after the user review.
          let fresh = try await EarnFusionRPC(rpc: rpc).state(
            owner: owner, order: nil, returnRecipient: exit.recipient)
          try require(
            fresh.nonce == exit.nonce && fresh.recipientCode == "0x"
              && fresh.recipientAssetBalanceAtoms == "0" && fresh.usdcBalanceAtoms == exit.amount)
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
          if exit != row.usdcReturn { try persist(exit) }
        }
      } catch  where action == "load" { try check() }
      guard let saved = row.usdcReturn else { throw WalletFailure.invalid }
      return saved.snapshot
    }
    if action == "load" { return ["stage": "ready"] }
    try require(
      action == "start"
        && journal.all().last(where: { $0.proposal.cycleIndex == row.proposal.cycleIndex })?
          .operationId == redemption
    )
    try assertCashoutCanStart(store: store, record: wallet)
    let flows = EarnFlowJournal(store: store, record: wallet)
    try require(try flows.activeRows().isEmpty && flows.reservedAdmissionIds().isEmpty)
    let operation = "return_" + UUID().uuidString
    let plan = try await api.ethereumReturnPlan([
      "owner": owner, "confidentialAccount": account, "returnAsset": "usdc",
      "operationId": operation, "revision": 1, "settlementMode": "balance-delta-v1",
    ])
    let nowMs = { UInt64(Date().timeIntervalSince1970 * 1000) }
    let expiry = try CashoutJSON.uint(plan, "expiresAtMs")
    try require(
      try plan["kind"] as? String == "returnUsdc" && plan["operationId"] as? String == operation
        && plan["chainId"] as? Int == 1 && plan["revision"] as? Int == 1
        && rpcText(plan, "owner").lowercased() == owner.lowercased()
        && rpcText(plan, "refundOwner").lowercased() == owner.lowercased()
        && rpcText(plan, "confidentialAccount").lowercased() == account.lowercased()
        && expiry > nowMs() && expiry <= nowMs() + 60000)
    let recipient = try rpcText(plan, "recipient")
    let amount = try FundingAtoms.validate(rpcText(plan, "amountAtoms"))
    let identity: [String: Any] = [
      "operationId": operation, "revision": 1, "chainId": 1, "token": EarnValues.usdc,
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
        && rpcText(quote, "originAsset") == EarnUSDCExit.originAsset
        && minimum == rpcText(plan, "minimumCreditAtoms") && minimum != "0"
        && EarnValues.atLeast(maximum, minimum) && (1...65536).contains(envelope.utf8.count)
        && fee <= 100 && fee == CashoutJSON.uint(plan, "providerFeeBps"))
    let binding = try NativeEarnQuoteBinding(
      operationId: operation, revision: 1, quoteId: rpcText(quote, "quoteId"), chainId: 1,
      token: EarnValues.usdc, recipient: recipient, amountAtoms: amount,
      confidentialAccount: account, refundOwner: owner,
      expiresAt: CashoutJSON.uint(quote, "expiresAt"),
      authenticatedBodyHash: EarnValues.hash(rpcText(quote, "authenticatedBodyHash")),
      feePolicy: CashoutJSON.text(EarnValues.object(quote["feePolicy"] as Any)))
    var proposal = identity
    proposal.removeValue(forKey: "token")
    proposal["kind"] = "returnUsdc"
    proposal["cycleIndex"] = wallet.earnCycleIndex
    proposal["expectedFrom"] = owner
    for key in [
      "nonce", "deadline", "gasLimit", "maxFeePerGasWei", "priorityFeePerGasWei",
      "maximumGasCostWei", "withdrawalReserveWei",
    ] { proposal[key] = plan[key] }
    let reader = EarnFusionRPC(rpc: rpc)
    let state = try await reader.state(owner: owner, order: nil, returnRecipient: recipient)
    let core = try EthereumLiquidityTransactionOperation(
      proposal: CashoutJSON.text(proposal), entropy: wallet.entropy)
    defer { core.invalidate() }
    let review = try core.prepare(
      revision: 1, current: state, fusionQuote: nil, returnQuote: binding)
    let hash = try core.reviewHash()
    let gas = try FundingAtoms.validate(rpcText(plan, "maximumGasCostWei"))
    let padded = String(repeating: "0", count: max(0, 19 - gas.count)) + gas
    let maxETH = String(padded.dropLast(18)) + "." + padded.suffix(18)
    let screen = try await presentWalletUI()
    try await screen.confirm(
      "Return USDC to private balance",
      "Send " + cashoutUSDC(amount) + " USDC. Minimum private credit: " + cashoutUSDC(minimum)
        + " USDC. Maximum Ethereum gas: " + maxETH
        + " ETH. Remaining ETH stays in your investment wallet.\n" + review)
    _ = try await authorize(
      wallet.credential, walletId: walletId, purpose: "earn-usdc-return:" + hash)
    try check()
    let baseline = try await api.returnBaseline(
      earnSharedReturnRead(wallet, account: account, api: api), address: account)
    let fresh = try await reader.state(owner: owner, order: nil, returnRecipient: recipient)
    try check()
    try require(expiry > nowMs())
    try core.approve(revision: 1, reviewHash: hash)
    let tx = try core.sign(revision: 1, current: fresh)
    try require(
      tx.from.lowercased() == owner.lowercased() && tx.operationId == operation
        && tx.reviewHash == hash && tx.nonce == fresh.nonce)
    try persist(
      EarnUSDCExit(
        operationId: operation, owner: owner, account: account, recipient: recipient,
        amount: amount, minimum: minimum, maximum: maximum,
        baseline: baseline, quoteEnvelope: envelope, raw: tx.rawTransaction,
        hash: EarnValues.hash(tx.transactionHash), nonce: tx.nonce,
        deadline: CashoutJSON.uint(plan, "deadline")))
    try await broadcast()
    guard let saved = row.usdcReturn else { throw WalletFailure.invalid }
    return saved.snapshot
  }
}
