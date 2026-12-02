import Foundation

/// Encrypted exit receipt and approved portion supply identity and limits independently of the network quote.
@MainActor internal struct EarnGuardedReturn {
  let binding: EarnGuardedVaultChild
  let portion, exit: [String: Any]
  let envelope, privateAccount, remainingGas: String
  let exitSponsorEnvelope, exitUserOperationHash: String?
  let feeBps: Int
  let deadline: UInt64

  init(_ binding: EarnGuardedVaultChild, row: EarnFlowRecord, flow: EarnFlowJournal, wallet: WalletRecord, basePolicy: EarnBaseSponsorPolicy?) throws {
    guard binding.action == "private-return", let i = row.children.firstIndex(where: { $0.childId == binding.id }), i % 3 == 1,
      let portions = try EarnFlowHost.object(row.snapshot)["portions"] as? [[String: Any]], portions.indices.contains(i / 3)
    else { throw WalletFailure.invalid }
    let exitId = row.children[i - 1].childId
    guard row.children[i - 1].status == .complete, let hash = row.canonicalHashes?[exitId], let envelope = row.exitEnvelopes?[exitId]
    else { throw WalletFailure.invalid }
    let exitCalls = try flow.guardedTranscript(row, childId: exitId)
    try require(!exitCalls.isEmpty && exitCalls.allSatisfy { $0.step.status == "finalized" })
    let verifiedExit = try flow.verifiedEvidence(row,childId:exitId)
    if let sponsor = exitCalls.last?.sponsor {
      guard let basePolicy, exitCalls.count == 1, let sealed = sponsor.sponsorEnvelope, row.userOperationHashes?[exitId] == sponsor.userOperationHash,
        verifiedExit["userOperationHash"] as? String == sponsor.userOperationHash,
        verifiedExit["gasToken"] as? String == (try fundingUsdc(8453)), binding.chain == 8453 else { throw WalletFailure.invalid }
      (exitSponsorEnvelope,exitUserOperationHash) = (sealed,sponsor.userOperationHash)
      let fee = try EarnFlowWithdrawal.positive(rpcText(verifiedExit,"actualGasFeeTokenAtoms"))
      try require(try EarnValues.atLeast(sponsor.maximumFeeAtoms,fee))
      remainingGas = try basePolicy.returnLimit(total:binding.feeCap,exitFee:fee,reviewed:portions[i / 3]["maximumReturnGasFeeAtoms"] as? String)
    } else {
      (exitSponsorEnvelope,exitUserOperationHash) = (nil,nil)
      let reserved = try earnAmountSum(values: exitCalls.map { try earnAmountProduct(left: $0.step.gasLimit, right: $0.step.maxFeePerGasWei) })
      remainingGas = try EarnFlowWithdrawal.positive(FundingAtoms.subtract(binding.feeCap, reserved))
    }
    self.binding = binding
    self.envelope = envelope
    portion = portions[i / 3]
    exit = verifiedExit
    privateAccount = try deriveAccountAddresses(entropy: wallet.entropy)[2]
    feeBps = portion["maximumProviderFeeBps"] as? Int ?? 0
    try require(try (0...100).contains(feeBps) && EarnValues.hash(rpcText(exit, "transactionHash")) == hash &&
      EarnFlowWithdrawal.returnBudget(portion, receipt: exit) == binding.exact && rpcText(exit, "receiptEnvelope") == envelope &&
      rpcText(portion, "privateRecipient").lowercased() == privateAccount.lowercased())
    _ = try EarnValues.hash(rpcText(exit, "blockHash"))
    deadline = binding.expiresAt / 1000
  }

  func authorization() throws -> [String: Any] {
    var terms: [String:Any] = ["vault": binding.reference, "operationId": binding.operationId, "revision": binding.revision, "owner": binding.owner,
      "confidentialAccount": privateAccount, "exitTransactionHash": try rpcText(exit, "transactionHash"), "assetsAtoms": binding.exact,
      "minCreditUsdcAtoms": binding.bound, "maxProviderFeeBps": feeBps, "maxGasCostAtoms": remainingGas, "deadline": String(deadline)]
    if let exitUserOperationHash {
      terms["exitUserOperationHash"] = exitUserOperationHash
      terms["returnTransport"] = ["kind":"entrypoint-v0.8","maximumFeeTokenAtoms":remainingGas]
    }
    return terms
  }

  func proposal(_ response: [String: Any]) throws -> (quote: NativeEarnQuoteBinding, transfer: [String: Any], scope: [String: Any],
    terms: [String: Any], settlement: String, recovery: String, minimum: String) {
    guard response["earnContractVersion"] as? Int == 3, response["recoveryOnly"] as? Bool != true,
      response["operationId"] as? String == binding.operationId, response["revision"] as? Int == binding.revision,
      response["action"] as? String == binding.action, (response["owner"] as? String)?.lowercased() == binding.owner.lowercased(),
      let ref = response["vault"] as? [String: Any], NSDictionary(dictionary: ref).isEqual(to: binding.reference),
      let descriptor = response["descriptor"] as? [String: Any], NSDictionary(dictionary: descriptor).isEqual(to: binding.descriptor),
      let body = response["proposal"] as? [String: Any], let transfer = body["transfer"] as? [String: Any],
      let q = body["quote"] as? [String: Any], let expires = q["expiresAt"] as? UInt64, expires <= deadline,
      let planExpiry = UInt64(try rpcText(response,"deadline")), planExpiry <= expires, planExpiry <= deadline, let fee = q["providerFeeBps"] as? Int, (0...feeBps).contains(fee),
      transfer["chainId"] as? Int == binding.chain, q["chainId"] as? Int == binding.chain,
      q["operationId"] as? String == binding.operationId, q["revision"] as? Int == binding.revision,
      q["originAsset"] as? String == portion["originAsset"] as? String,
      let settlement = body["settlementEnvelope"] as? String, let recovery = response["recoveryEnvelope"] as? String,
      (1...180000).contains(settlement.utf8.count), (1...180000).contains(recovery.utf8.count)
    else { throw WalletFailure.invalid }
    let actual = try EarnFlowWithdrawal.positive(rpcText(q, "amountAtoms"))
    let minimum = try EarnFlowWithdrawal.positive(rpcText(q, "minimumCreditAtoms"))
    let token = try rpcText(portion, "assetAddress"), destination = try rpcText(q, "recipient")
    let maxAssetFee = try rpcText(portion, "maximumAssetFeeAtoms")
    let assetFee = try EarnFlowWithdrawal.returnAssetFee(received:binding.exact,sent:actual,maximum:maxAssetFee,token:token,sponsorCap:exitUserOperationHash == nil ? nil : remainingGas)
    try require(try EarnValues.atLeast(binding.exact, actual) && EarnValues.atLeast(actual, rpcText(portion, "conversionInputAtoms")) &&
      EarnValues.atLeast(minimum, binding.bound) &&
      rpcText(q, "token").lowercased() == token.lowercased() && rpcText(q, "refundOwner").lowercased() == binding.owner.lowercased() &&
      rpcText(q, "confidentialAccount").lowercased() == privateAccount.lowercased() &&
      rpcText(transfer, "from").lowercased() == binding.owner.lowercased() && rpcText(transfer, "to").lowercased() == token.lowercased() &&
      rpcText(transfer, "value") == "0")
    let nonce, gas: UInt64
    let feeRate, priority, envelopeCap: String
    if exitUserOperationHash != nil {
      guard transfer["kind"] as? String == "entrypoint-v0.8", let lane = UInt64(try rpcText(transfer,"originalEntryPointNonce")),
        transfer["receivedAssetsAtoms"] as? String == binding.exact, transfer["transferAtoms"] as? String == actual,
        transfer["maximumFeeUsdcAtoms"] as? String == remainingGas,
        transfer["paymasterDataStatus"] as? String == "stub", let op = transfer["operation"] as? [String:Any] else { throw WalletFailure.invalid }
      nonce = lane
      gas = 100000
      feeRate = try earnQuantityValue(value:rpcText(op,"maxFeePerGas"))
      priority = try earnQuantityValue(value:rpcText(op,"maxPriorityFeePerGas"))
      envelopeCap = try earnAmountProduct(left:String(gas),right:feeRate)
    } else {
      guard transfer["kind"] == nil, let txNonce = transfer["nonce"] as? UInt64, let limit = UInt64(try rpcText(transfer,"gasLimit")),
        (21000...100000).contains(limit) else { throw WalletFailure.invalid }
      nonce = txNonce
      gas = limit
      feeRate = try rpcText(transfer,"maxFeePerGasWei")
      priority = try rpcText(transfer,"priorityFeePerGasWei")
      envelopeCap = remainingGas
    }
    var scope: [String: Any] = ["vault": binding.reference, "walletGeneration": try rpcText(binding.catalogue, "walletGeneration"),
      "intentId": try rpcText(binding.catalogue, "intentId"), "cycleIndex": binding.catalogue["cycleIndex"] as Any,
      "investmentSlot": binding.slot, "exitTransactionHash": try rpcText(exit, "transactionHash"), "exitBlockHash": try rpcText(exit, "blockHash"),
      "sourceOwner": binding.owner, "receivedAssetsAtoms": binding.exact, "transferAtoms": actual,
      "assetFeeAtoms": assetFee, "maximumAssetFeeAtoms": maxAssetFee, "minimumPrivateCreditAtoms": minimum,
      "originalNonce": String(nonce), "privateAssetId": ConfidentialBalance.assetId]
    if exitUserOperationHash != nil {
      scope["transferTransport"] = "entrypoint-v0.8"
      scope["maximumGasFeeUsdcAtoms"] = remainingGas
    }
    let quote = try NativeEarnQuoteBinding(operationId: binding.operationId, revision: UInt64(binding.revision),
      quoteId: rpcText(q, "quoteId"), chainId: UInt64(binding.chain), token: token, recipient: destination,
      amountAtoms: actual, confidentialAccount: privateAccount, refundOwner: binding.owner, expiresAt: expires,
      authenticatedBodyHash: EarnValues.hash(rpcText(q, "authenticatedBodyHash")),
      feePolicy: try (q["feePolicy"] as? [String: Any]).map(EarnFlowHost.encode))
    let terms: [String: Any] = ["operationId": binding.operationId, "revision": binding.revision, "action": "private-return",
      "assetsAtoms": actual, "sharesAtoms":"0", "minimumSharesAtoms":"0", "minimumAssetsAtoms":"0", "maximumSharesAtoms":"0",
      "nonce": nonce, "gasLimits":[gas], "maxFeePerGasWei":feeRate,
      "priorityFeePerGasWei":priority, "maximumGasCostWei":envelopeCap,
      "withdrawalReserveWei":"0", "expiresAtMs": planExpiry * 1000]
    return (quote, transfer, scope, terms, settlement, recovery, minimum)
  }
}
