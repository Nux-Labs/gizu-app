import Foundation

private func fusionBinding(_ q: [String: Any]) throws -> NativeFusionQuoteBinding {
  guard let deadline = UInt64(try rpcText(q, "deadline")) else { throw WalletFailure.invalid }
  return try NativeFusionQuoteBinding(
    operationId: rpcText(q, "operationId"), revision: CashoutJSON.uint(q, "revision"),
    quoteId: rpcText(q, "quoteId"), owner: rpcText(q, "owner"),
    confidentialAccount: rpcText(q, "confidentialAccount"),
    inputAtoms: rpcText(q, "inputAtoms"), minimumEthWei: rpcText(q, "minimumEthWei"),
    grossEthWei: rpcText(q, "grossEthWei"),
    deadline: deadline, quotedAt: CashoutJSON.uint(q, "quotedAt"),
    expiresAt: CashoutJSON.uint(q, "expiresAt"),
    orderHash: EarnValues.hash(rpcText(q, "orderHash")),
    extensionHash: EarnValues.hash(rpcText(q, "extensionHash")),
    authenticatedBodyHash: EarnValues.hash(rpcText(q, "authenticatedBodyHash")),
    resolverGasUnits: rpcText(q, "resolverGasUnits"),
    resolverGasPriceWei: rpcText(q, "resolverGasPriceWei"),
    resolverGasCostWei: rpcText(q, "resolverGasCostWei"),
    resolverProfitWei: rpcText(q, "resolverProfitWei"), inputValueWei: rpcText(q, "inputValueWei"))
}

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func earnGasFunding(walletId: String, intentId: String, action: String) async throws -> [String:
    Any]
  {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try EarnVaultEngine.requireWallet(wallet, walletId: walletId)
    let intent = try earnIntent(walletId: walletId)
    try require(
      wallet.id == wallet.journalId && !wallet.discoveryRecoveryRequired
        && intent["intentId"] as? String == intentId)
    let journal = EarnFlowJournal(store: store, record: wallet)
    guard var row = try journal.privateFunding(forCycle: wallet.earnCycleIndex),
      row.cycle == wallet.earnCycleIndex
    else {
      throw WalletFailure.invalid
    }
    _ = try row.fundedSnapshot(intent: intent)
    let owner = try deriveEarnCycleAddresses(
      entropy: wallet.entropy, chainId: 1, cycleIndex: UInt32(row.cycle))[1]
    let account = try storedEarnConfidentialAddress(wallet)
    let rpc = EarnFusionRPC(rpc: EarnVaultRPC())
    let api = ConfidentialBalance()
    func check() throws {
      try checkAuthorization()
      let current = try flowWallet(walletId)
      defer { current.close() }
      try require(
        current.journalId == wallet.journalId && current.earnCycleIndex == row.cycle
          && !current.earnRecoveryRequired && !current.discoveryRecoveryRequired)
      try require(try journal.privateFunding(forCycle: wallet.earnCycleIndex) == row)
    }
    func save(_ gas: EarnGasFunding?) throws {
      try check()
      var next = row
      next.gas = gas
      try journal.savePrivateFunding(next, replacing: row, expiredGas: gas == nil)
      row = next
    }
    func approve(_ title: String, _ text: String, _ hash: String) async throws {
      let screen = try await presentWalletUI()
      try await screen.confirm(title, text, action: "Approve and unlock passkey")
      _ = try await authorize(wallet.credential, walletId: walletId, purpose: "earn-gas:" + hash)
      try check()
    }
    let none = ["stage": "none"]
    func reconcile(_ original: EarnGasFunding) async throws -> [String: Any] {
      var gas = original
      guard gas.pending else { return gas.snapshot }
      let deadlinePassed = UInt64(Date().timeIntervalSince1970) >= gas.deadline
      if deadlinePassed, try await rpc.expiredUnused(gas) {
        try save(nil)
        return none
      }
      if let hash = gas.orderHash {
        let status = try await api.fusion(.status, ["orderHash": hash])
        guard try EarnValues.hash(rpcText(status, "orderHash")) == hash,
          let fills = status["fills"] as? [[String: Any]], fills.count <= 1
        else { throw WalletFailure.invalid }
        if let fill = fills.first {
          if let received = try await rpc.received(
            gas, tx: EarnValues.hash(rpcText(fill, "transactionHash")))
          {
            gas.received = received
            try save(gas)
          }
          return gas.snapshot
        }
        if status["status"] as? String == "pending", !gas.submitted {
          gas.submitted = true
          try save(gas)
        }
      }
      if deadlinePassed { return gas.snapshot }
      if action == "retry", gas.orderJSON != nil, !gas.submitted, let hash = gas.orderHash {
        try await approve(
          "Resubmit saved gas order",
          "Submit the same signed order for " + cashoutUSDC(gas.input)
            + " USDC. No new order will be signed.", hash)
        row = try await journal.submitGasFunding(row, authorize: check) {
          try await api.fusion(.submit, $0)
        }
        return row.gas?.snapshot ?? none
      }
      return gas.snapshot
    }
    if ["load", "check", "retry"].contains(action) {
      guard let gas = row.gas else { return none }
      do { return try await reconcile(gas) } catch  where action == "load" {
        try check()
        // A failed provider lookup still leaves the saved order visible and the vault locked.
        return row.gas?.snapshot ?? none
      }
    }
    try require(
      try CashoutJournal(store: store, record: wallet).active() == nil
        && journal.activeRows().isEmpty && journal.reservedAdmissionIds().isEmpty)
    let vaults = try EarnVaultJournal(store: store, record: wallet).all()
    try require(
      vaults.allSatisfy {
        !$0.blocked && !(Int($0.proposal.cycleIndex) == row.cycle && $0.complete)
      })
    let isPermit = action == "start"
    guard (isPermit && row.gas == nil) || (action == "order" && row.gas?.stage == "permit") else {
      throw WalletFailure.invalid
    }
    let op = row.gas?.operationId ?? "earn_gas_" + UUID().uuidString
    let input: String
    let minimum: String
    let overhead: String
    let price: String
    var request: [String: Any] = [
      "operationId": op, "revision": 1, "owner": owner, "confidentialAccount": account,
    ]
    if let gas = row.gas {
      input = gas.input
      minimum = gas.minimum
      overhead = gas.overhead
      price = gas.gasPrice
      request["originalDeadline"] = gas.deadline
      request["permitData"] = try gas.permit().permitData
      request["executionRequested"] = true
    } else {
      let plan = try await api.ethereumDepositPlan(owner: owner, operationId: op)
      guard plan["operationId"] as? String == op, plan["chainId"] as? Int == 1,
        (plan["owner"] as? String)?.lowercased() == owner.lowercased(),
        let fusion = plan["fusion"] as? [String: Any], let fees = plan["fees"] as? [String: Any],
        try CashoutJSON.uint(plan, "expiresAtMs") > UInt64(Date().timeIntervalSince1970 * 1000)
      else { throw WalletFailure.invalid }
      input = try rpcText(fusion, "inputUsdc")
      minimum = try rpcText(fusion, "minimumNativeEthWei")
      overhead = try rpcText(fusion, "embeddedOverheadWei")
      price = try rpcText(fees, "maximumDepositFeeWei")
    }
    request["inputAtoms"] = input
    request["minimumEthWei"] = minimum
    request["maximumResolverOverheadWei"] = overhead
    request["resolverGasPriceWei"] = price
    let q = try await api.fusion(.quote, request)
    let b = try fusionBinding(q)
    try require(
      b.operationId == op && b.revision == 1 && b.owner.lowercased() == owner.lowercased()
        && b.confidentialAccount.lowercased() == account.lowercased() && b.inputAtoms == input
        && (try EarnValues.atLeast(b.minimumEthWei, minimum))
        && q["executable"] as? Bool == !isPermit)
    var proposal: [String: Any] = [
      "operationId": op, "revision": 1, "chainId": 1, "cycleIndex": row.cycle,
      "expectedFrom": owner,
      "confidentialAccount": account, "quoteId": b.quoteId, "inputAtoms": input,
      "minimumEthWei": b.minimumEthWei,
      "grossEthWei": b.grossEthWei, "maximumResolverOverheadWei": overhead, "deadline": b.deadline,
    ]
    let order = try EarnValues.object(q["unsignedOrder"] as Any)
    let state = try await rpc.state(owner: owner, order: isPermit ? nil : order)
    let retained = try earnAmountSum(values: [input, "50000"])
    try require(
      try EarnValues.atLeast(state.usdcBalanceAtoms, retained) && state.usdcBalanceAtoms != retained
    )
    let wei = String(repeating: "0", count: max(0, 19 - b.minimumEthWei.count)) + b.minimumEthWei
    let eth = String(wei.dropLast(18)) + "." + wei.suffix(18)
    let terms =
      "Spend " + cashoutUSDC(input) + " USDC for at least " + eth
      + " ETH. Estimated vault deposit: "
      + cashoutUSDC(FundingAtoms.subtract(state.usdcBalanceAtoms, retained))
      + " USDC after retaining 0.05 USDC. Vault approval is separate.\n"
    try check()
    if isPermit {
      proposal["kind"] = "fusionUsdcPermit"
      proposal["nonce"] = state.permitNonce
      let core = try EthereumFusionPermitOperation(
        proposal: CashoutJSON.text(proposal), entropy: wallet.entropy)
      defer { core.invalidate() }
      let review = try core.prepare(revision: 1, current: state, quote: b)
      let hash = try core.reviewHash()
      try await approve("Allow USDC for gas", terms + review, hash)
      let fresh = try await rpc.state(owner: owner, order: nil)
      try check()
      try core.approve(revision: 1, reviewHash: hash)
      let p = try core.sign(revision: 1, current: fresh)
      let saved = try CashoutJSON.text([
        "nonce": p.nonce, "signature": p.signature, "signatureHash": p.signatureHash,
        "permitData": p.permitData,
      ])
      try save(
        EarnGasFunding(
          operationId: op, owner: owner, account: account, input: input, minimum: b.minimumEthWei,
          overhead: overhead,
          gasPrice: price, deadline: p.deadline, permitJSON: saved))
    } else {
      guard var gas = row.gas, b.deadline == gas.deadline,
        let envelope = q["recoveryEnvelope"] as? String, !envelope.isEmpty
      else { throw WalletFailure.invalid }
      proposal["kind"] = "fusionEthOrder"
      proposal["fundingMode"] = "permit"
      proposal["unsignedOrder"] = order
      proposal["extension"] = try rpcText(q, "extension")
      let core = try EthereumFusionOrderOperation(
        proposal: CashoutJSON.text(proposal), entropy: wallet.entropy)
      defer { core.invalidate() }
      let review = try core.prepare(revision: 1, current: state, quote: b, permit: gas.permit())
      let hash = try core.reviewHash()
      try await approve("Swap USDC for gas", terms + review, hash)
      let fresh = try await rpc.state(owner: owner, order: order)
      try check()
      try core.approve(revision: 1, reviewHash: hash)
      let signed = try core.sign(revision: 1, current: fresh)
      gas.orderJSON = try CashoutJSON.text([
        "operationId": op, "revision": 1, "quoteId": signed.quoteId, "recoveryEnvelope": envelope,
        "order": CashoutJSON.object(signed.unsignedOrder), "extension": signed.extension,
        "signature": signed.signature,
      ])
      gas.orderHash = try EarnValues.hash(signed.orderHash)
      gas.baseline = fresh.nativeBalanceWei
      gas.orderMinimum = b.minimumEthWei
      try save(gas)
      // Persist first. A lost response leaves this exact payload available after restart.
      row = try await journal.submitGasFunding(row, authorize: check) {
        try await api.fusion(.submit, $0)
      }
    }
    return row.gas?.snapshot ?? none
  }
}
