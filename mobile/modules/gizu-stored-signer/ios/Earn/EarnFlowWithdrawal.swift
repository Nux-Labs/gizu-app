import Foundation

internal struct EarnWithdrawalQuote {
  let shares, minimumAssets, maximumAssetFee, maximumGasFee, minimumPrivateCredit: String
  let expiresAtMs: Int64
  let conversion: EarnReturnConversion
  var maximumGasFromProceedsAtoms = "0"
  var maximumReturnGasFeeAtoms: String?
}

// Provider supplies a native-verified conversion offer for the frozen output floor.
internal struct EarnReturnConversion {
  let originAsset, inputAtoms, outputAsset, minimumOutputAtoms, privateRecipient: String
  var depositAddress: String? = nil
  let revision: Int
  var maximumProviderFeeBps: Int = 0
}

@MainActor internal protocol EarnWithdrawalPolicy: EarnFlowPolicy {
  func capacity(descriptor: [String: Any], owner: String) async throws -> (assets: String, shares: String)
  func quoteWithdrawal(position: [String: Any], amount: String) async throws -> EarnWithdrawalQuote
  // Native adapter must fence the prior unused quote/nonce and retain previously signed transactions.
  func renewWithdrawal(position: [String: Any], childId: String, priorRevision: Int,
    canonicalProceeds: String?, exitHash: String?) async throws -> EarnWithdrawalQuote
}

@MainActor internal enum EarnFlowWithdrawal {
  static func positive(_ value: String) throws -> String {
    let valid = try FundingAtoms.validate(value)
    try require(valid != "0")
    return valid
  }

  static func returnAssetFee(received: String, sent: String, maximum: String, token: String, sponsorCap: String?) throws -> String {
    try require(try EarnValues.atLeast(received,sent))
    let difference = FundingAtoms.subtract(received,sent)
    var retained = "0"
    if let sponsorCap {
      if try token.lowercased() == fundingUsdc(8453) { retained = try FundingAtoms.validate(sponsorCap) }
      else { try require(difference == "0") }
    }
    try require(try EarnValues.atLeast(difference,retained))
    let fee = FundingAtoms.subtract(difference,retained)
    try require(try EarnValues.atLeast(maximum,fee))
    return fee
  }

  static func conversionInput(gross: String, quote: EarnWithdrawalQuote) throws -> String {
    if let single = quote.maximumReturnGasFeeAtoms {
      try require(try positive(single) == single && EarnValues.atLeast(quote.maximumGasFee,single) && EarnValues.atLeast(single,quote.maximumGasFromProceedsAtoms))
    }
    let deductions = try earnAmountSum(values:[quote.maximumAssetFee,quote.maximumGasFromProceedsAtoms])
    try require(try EarnValues.atLeast(quote.maximumGasFee,quote.maximumGasFromProceedsAtoms) && FundingAtoms.less(deductions,gross))
    return FundingAtoms.subtract(gross,deductions)
  }

  static func freeze(_ positions: [[String: Any]], amount: [String: Any], policy: EarnWithdrawalPolicy,
    now: () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) async throws -> [String: Any] {
    try require(!positions.isEmpty && positions.count <= 256)
    let balances = try positions.map { try positive(rpcText($0, "assetsAtoms")) }
    let available = try earnAmountSum(values: balances)
    let total: String
    if amount["kind"] as? String == "assets", Set(amount.keys) == ["kind", "atoms"] {
      total = try positive(rpcText(amount, "atoms"))
    } else {
      try require(amount["kind"] as? String == "max" && Set(amount.keys) == ["kind"])
      total = available
    }
    try require(!FundingAtoms.less(available, total))
    var remaining = total
    var portions = [[String: Any]]()
    var credits = [String]()
    var deadline = Int64.max
    for (position, capacity) in zip(positions, balances) where remaining != "0" {
      let selected = FundingAtoms.less(remaining, capacity) ? remaining : capacity
      var scopedPosition = position
      scopedPosition["withdrawalAction"] = amount["kind"] as? String == "max" ? "redeem" : "withdraw"
      let quoted = try await policy.quoteWithdrawal(position: scopedPosition, amount: selected)
      let shares = try positive(quoted.shares)
      let limit = try positive(rpcText(position, "capacitySharesAtoms"))
      let minimum = try positive(quoted.minimumAssets)
      let fee = try FundingAtoms.validate(quoted.maximumAssetFee)
      let gas = try FundingAtoms.validate(quoted.maximumGasFee)
      let credit = try positive(quoted.minimumPrivateCredit)
      try require(try !FundingAtoms.less(limit, shares) && (selected != capacity || shares == limit) &&
        !FundingAtoms.less(minimum, selected) && FundingAtoms.less(fee, minimum) &&
        quoted.conversion.inputAtoms == (try conversionInput(gross:minimum,quote:quoted)) &&
        quoted.conversion.originAsset == position["originAsset"] as? String &&
        quoted.conversion.outputAsset == ConfidentialBalance.assetId &&
        quoted.conversion.minimumOutputAtoms == credit &&
        quoted.conversion.privateRecipient == position["privateRecipient"] as? String &&
        quoted.conversion.revision > 0)
      var portion = position
      if let destination = quoted.conversion.depositAddress { _ = try EarnValues.addressWord(destination) }
      try require((0...100).contains(quoted.conversion.maximumProviderFeeBps))
      portion["maximumProviderFeeBps"] = quoted.conversion.maximumProviderFeeBps
      portion["depositAddress"] = quoted.conversion.depositAddress
      portion["returnRevision"] = quoted.conversion.revision
      portion["conversionInputAtoms"] = quoted.conversion.inputAtoms
      portion["privateAssetId"] = quoted.conversion.outputAsset
      portion["withdrawalAction"] = amount["kind"] as? String == "max" ? "redeem" : "withdraw"
      portion["amountAtoms"] = selected
      portion["selectedSharesAtoms"] = shares
      portion["minimumAssetsAtoms"] = minimum
      portion["maximumAssetFeeAtoms"] = fee
      portion["maximumReturnGasFeeAtoms"] = quoted.maximumReturnGasFeeAtoms
      portion["maximumGasFromProceedsAtoms"] = quoted.maximumGasFromProceedsAtoms
      portion["maximumGasFeeAtoms"] = gas
      portion["minimumPrivateCreditAtoms"] = credit
      portions.append(portion)
      credits.append(credit)
      remaining = FundingAtoms.subtract(remaining, selected)
      deadline = min(deadline, quoted.expiresAtMs)
    }
    try require(remaining == "0" && deadline > now())
    return ["amountAtoms": total, "minimumPrivateCreditAtoms": try earnAmountSum(values: credits),
      "expiresAtMs": deadline, "portions": portions]
  }

  static func slotCanExit(_ row: EarnFlowRecord, investments: [[String: Any]], slot: Int, owner: String) throws -> Bool {
    if row.cancelled { return false }
    if case .complete = try row.next() { return true }
    return investments.contains { $0["slot"] as? Int == slot && $0["status"] as? String == "invested" &&
      ($0["recipient"] as? String)?.lowercased() == owner.lowercased() }
  }

  static func returnBudget(_ portion: [String: Any], receipt: [String: Any]) throws -> String {
    try require(receipt["chainId"] as? Int == portion["chainId"] as? Int)
    for field in ["vaultAddress", "recipient", "assetAddress"] {
      try require(try rpcText(portion, field).lowercased() == rpcText(receipt, field).lowercased())
    }
    let burned = try positive(rpcText(receipt, "burnedSharesAtoms"))
    let received = try positive(rpcText(receipt, "receivedAssetsAtoms"))
    if portion["withdrawalAction"] as? String == "withdraw" {
      try require(try received == rpcText(portion, "amountAtoms") && EarnValues.atLeast(rpcText(portion, "selectedSharesAtoms"), burned))
    } else {
      try require(try burned == rpcText(portion, "selectedSharesAtoms"))
    }
    try require(try EarnValues.atLeast(received, rpcText(portion, "minimumAssetsAtoms")))
    return received
  }

  static func expectedScope(_ row: EarnFlowRecord, index: Int, portion: [String: Any]) throws -> [String: Any] {
    let redeem = row.children[index * 3].childId, transfer = row.children[index * 3 + 1].childId
    guard let exit = row.canonicalHashes?[redeem], let returned = row.canonicalHashes?[transfer],
      let amount = row.returnInputs?[transfer], let vault = portion["vault"] as? [String: Any],
      let revision = row.settledRevisions?[transfer] ?? portion["returnRevision"] as? Int else { throw WalletFailure.invalid }
    var scope: [String:Any] = ["version": 3, "vault": vault, "exitTransactionHash": exit, "returnTransactionHash": returned,
      "operationId": "\(row.id)_\(index)_return", "revision": revision,
      "sourceOwner": try rpcText(portion, "recipient").lowercased(), "confidentialAccount": try rpcText(portion, "privateRecipient").lowercased(),
      "depositAddress": try (row.returnDestinations?[transfer] ?? rpcText(portion, "depositAddress")).lowercased(), "originAsset": try rpcText(portion, "originAsset"),
      "privateAssetId": try rpcText(portion, "privateAssetId"), "amountAtoms": amount,
      "minimumCreditAtoms": try row.returnMinimums?[transfer] ?? rpcText(portion, "minimumPrivateCreditAtoms")]
    if let a = row.userOperationHashes?[redeem], let b = row.userOperationHashes?[transfer] {
      scope["exitUserOperationHash"] = a
      scope["returnUserOperationHash"] = b
    } else { try require(row.userOperationHashes?[redeem] == nil && row.userOperationHashes?[transfer] == nil) }
    return scope
  }

  static func needsSpendingAuthority(_ action: EarnNextAction) -> Bool {
    if case .runPrepared(_, let engine) = action { return engine != .verifyCredit }
    return false
  }

  static func renewRemaining(_ row: EarnFlowRecord, policy: EarnWithdrawalPolicy, now: Int64) async throws -> (snapshot: String, review: String) {
    try require(row.withdrawalRequest != nil && needsSpendingAuthority(try row.next()))
    var snapshot = try EarnFlowHost.object(row.snapshot)
    guard var portions = snapshot["portions"] as? [[String: Any]], portions.count * 3 == row.children.count
    else { throw WalletFailure.invalid }
    var expiry = Int64.max
    var review = [String]()
    for i in portions.indices {
      let redeem = row.children[i * 3], transfer = row.children[i * 3 + 1]
      if transfer.status == .complete { continue }
      try require(transfer.status == .prepared && [.prepared, .complete].contains(redeem.status))
      var portion = portions[i]
      let completed = redeem.status == .complete
      let child = completed ? transfer : redeem
      let received = row.receivedAssets?[redeem.childId], exitHash = row.canonicalHashes?[redeem.childId]
      if completed { try require(received != nil && exitHash != nil) }
      guard let prior = portion["returnRevision"] as? Int else { throw WalletFailure.invalid }
      let quote = try await policy.renewWithdrawal(position: portion, childId: child.childId, priorRevision: prior,
        canonicalProceeds: received, exitHash: exitHash)
      let route = quote.conversion
      let minAssets = try positive(quote.minimumAssets), fee = try FundingAtoms.validate(quote.maximumAssetFee)
      let budget = received ?? minAssets
      let credit = try positive(quote.minimumPrivateCredit)
      try require(try quote.shares == portion["selectedSharesAtoms"] as? String &&
        (completed ? minAssets == portion["minimumAssetsAtoms"] as? String :
          try EarnValues.atLeast(minAssets, rpcText(portion, "amountAtoms"))) &&
        FundingAtoms.less(fee, budget) && route.inputAtoms == (try conversionInput(gross:budget,quote:quote)) &&
        route.minimumOutputAtoms == credit && route.privateRecipient == portion["privateRecipient"] as? String &&
        route.originAsset == portion["originAsset"] as? String && route.outputAsset == ConfidentialBalance.assetId &&
        route.revision > prior && quote.expiresAtMs > now)
      if let destination = route.depositAddress { _ = try EarnValues.addressWord(destination) }
      try require((0...100).contains(route.maximumProviderFeeBps))
      portion["maximumProviderFeeBps"] = route.maximumProviderFeeBps
      portion["minimumAssetsAtoms"] = minAssets
      portion["maximumAssetFeeAtoms"] = fee
      portion["maximumReturnGasFeeAtoms"] = quote.maximumReturnGasFeeAtoms
      portion["maximumGasFromProceedsAtoms"] = quote.maximumGasFromProceedsAtoms
      portion["maximumGasFeeAtoms"] = try FundingAtoms.validate(quote.maximumGasFee)
      portion["minimumPrivateCreditAtoms"] = credit
      portion["conversionInputAtoms"] = route.inputAtoms
      portion["depositAddress"] = route.depositAddress
      portion["returnRevision"] = route.revision
      portions[i] = portion
      if let single = quote.maximumReturnGasFeeAtoms { review.append("The private return fee is capped at \(single) Base USDC atoms within the combined gas ceiling.") }
      if quote.maximumGasFromProceedsAtoms != "0" { review.append("Up to \(quote.maximumGasFromProceedsAtoms) USDC atoms of the gas ceiling may be retained from this wallet’s proceeds.") }
      expiry = min(expiry, quote.expiresAtMs)
      review.append("Wallet \(try rpcText(portion, "recipient")), child \(child.childId), shares \(quote.shares), minimum proceeds \(minAssets), receipt \(exitHash ?? "pending"), return input \(route.inputAtoms) \(route.originAsset), maximum asset fee \(fee), maximum gas fee \(quote.maximumGasFee), provider fee up to \(route.maximumProviderFeeBps) basis points, minimum private credit \(credit) \(route.outputAsset) to \(route.privateRecipient).")
    }
    try require(!review.isEmpty)
    if snapshot["transportKind"] as? String == "entrypoint-v0.8" {
      review.append("Authorize persistent Base EIP-7702 delegation of the remaining investment wallets to \(EarnSourceRPC.implementation) through EntryPoint \(EarnSourceRPC.entryPoint). The combined exit and return gas ceiling is in Base USDC atoms.")
    }
    snapshot["portions"] = portions
    snapshot["expiresAtMs"] = expiry
    snapshot["minimumPrivateCreditAtoms"] = try earnAmountSum(values: portions.map { try rpcText($0, "minimumPrivateCreditAtoms") })
    return (try EarnFlowHost.encode(snapshot), "Renew remaining withdrawal terms · \(row.id)\n" + review.joined(separator: "\n") + "\nExpires at \(expiry) ms UTC.")
  }

  static func children(_ id: String, count: Int) -> [EarnFlowChild] {
    (0..<count).flatMap { slot in
      ["vault-withdraw", "private-return", "verify-credit"].map {
        EarnFlowChild(childId: "\(id):\(slot):\($0)", engine: $0)
      }
    }
  }
}
