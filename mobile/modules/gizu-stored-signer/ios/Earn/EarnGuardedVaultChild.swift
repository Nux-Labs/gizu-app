import CryptoKit
import Foundation

@MainActor internal struct EarnGuardedVaultChild {
  let id, owner, operationId, action, exact, bound, feeCap, reserve: String
  let chain, slot, revision: Int
  let expiresAt: UInt64
  let descriptor, reference, catalogue: [String: Any]
  let registry: String

  init(row: EarnFlowRecord, child: EarnFlowChild, wallet: WalletRecord, flow: EarnFlowJournal) throws {
    let snapshot = try EarnFlowHost.object(row.snapshot)
    let cycle: Int
    let selected: Int
    let expectedOwner: String
    let vault: [String: Any]
    let deadline: UInt64
    if ["vault-withdraw", "private-return"].contains(child.engine) {
      guard let i = row.children.firstIndex(where: { $0.childId == child.childId }), i % 3 == (child.engine == "private-return" ? 1 : 0),
        let portions = snapshot["portions"] as? [[String: Any]], portions.indices.contains(i / 3),
        let expires = snapshot["expiresAtMs"] as? UInt64 else { throw WalletFailure.invalid }
      let p = portions[i / 3]
      guard let c = p["cycleIndex"] as? Int, let s = p["investmentSlot"] as? Int, let rev = p["returnRevision"] as? Int,
        let ref = p["vault"] as? [String: Any], p["walletGeneration"] as? String == wallet.journalId else { throw WalletFailure.invalid }
      (cycle, selected, revision, vault, deadline) = (c, s, rev, ref, expires)
      operationId = "\(row.id)_\(i / 3)_return"
      if child.engine == "private-return" {
        action = "private-return"
        guard let proceeds = row.receivedAssets?[row.children[i - 1].childId] else { throw WalletFailure.invalid }
        exact = proceeds
        bound = try rpcText(p, "minimumPrivateCreditAtoms")
      } else {
      action = p["withdrawalAction"] as? String ?? "redeem"
      try require(["withdraw", "redeem"].contains(action))
      exact = try rpcText(p, action == "withdraw" ? "amountAtoms" : "selectedSharesAtoms")
      bound = try rpcText(p, action == "withdraw" ? "selectedSharesAtoms" : "minimumAssetsAtoms")
      if action == "withdraw" { try require(try exact == rpcText(p, "minimumAssetsAtoms")) }
      }
      feeCap = try rpcText(p, "maximumGasFeeAtoms")
      reserve = "0"
      expectedOwner = try rpcText(p, "recipient")
    } else {
      let saved = try EarnFlowHost.object(row.reservation)
      let deposits = row.children.filter { $0.engine == "vault-deposit" }
      let review = try EarnValues.object(snapshot["review"] as Any)
      guard let i = deposits.firstIndex(where: { $0.childId == child.childId }), let c = saved["cycleIndex"] as? Int,
        let ref = saved["vaultRef"] as? [String: Any], let d = review["deposits"] as? [[String: Any]],
        let received = snapshot["investments"] as? [[String: Any]], received.count == d.count,
        d.count == deposits.count, d[i]["slot"] as? Int == i, received[i]["slot"] as? Int == i,
        let expires = review["expiresAtMs"] as? UInt64 else { throw WalletFailure.invalid }
      (cycle, selected, revision, vault, deadline) = (c, i, 1, ref, expires)
      operationId = "deposit_" + SHA256.hash(data: Data("\(row.id):\(child.childId)".utf8)).map { String(format: "%02x", $0) }.joined()
      action = "deposit"
      let proceeds = try FundingAtoms.validate(rpcText(received[i], "receivedAtoms"))
      let cost = try FundingAtoms.validate(rpcText(d[i], "assetCostAtoms"))
      let assets = FundingAtoms.subtract(proceeds, cost), maximum = try FundingAtoms.validate(rpcText(d[i], "estimatedAssetsAtoms"))
      exact = FundingAtoms.less(maximum, assets) ? maximum : assets
      try require(try EarnValues.atLeast(exact, rpcText(d[i], "minimumAssetsAtoms")))
      bound = try rpcText(d[i], "minimumSharesAtoms")
      feeCap = try rpcText(d[i], "maximumFeeAtoms")
      reserve = try rpcText(d[i], "withdrawalReserveAtoms")
      expectedOwner = try rpcText(d[i], "recipient")
      try require(try expectedOwner.lowercased() == rpcText(received[i], "recipient").lowercased())
    }
    guard wallet.verified, wallet.journalId == (try EarnFlowHost.object(row.reservation))["walletGeneration"] as? String,
      let rows = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]],
      var cycleRow = rows.first(where: { $0["cycleIndex"] as? Int == cycle }), let cycleRef = cycleRow["vaultRef"] as? [String: Any],
      NSDictionary(dictionary: vault).isEqual(to: cycleRef), cycleRow["walletGeneration"] as? String == wallet.journalId,
      let desc = cycleRow["descriptor"] as? [String: Any], let ch = cycleRow["chainId"] as? Int,
      let dist = cycleRow["distribution"] as? [String: Any], let weights = dist["weightsBps"] as? [Int],
      weights.indices.contains(selected) else { throw WalletFailure.invalid }
    let original = try flow.get(rpcText(cycleRow, "depositJourneyId"))
    let sealed = try EarnFlowHost.object(resolveSealedEarnVault(registryJson: original.registry, refJson: EarnFlowHost.encode(vault)))
    guard let signed = sealed["descriptor"] as? [String: Any], NSDictionary(dictionary: signed).isEqual(to: desc),
      sealed["bodyHash"] as? String == cycleRow["registryBodyHash"] as? String else { throw WalletFailure.invalid }
    let addresses = try deriveEarnDistributionAddresses(entropy: wallet.entropy, chainId: UInt64(ch), cycleIndex: UInt32(cycle),
      count: UInt32(weights.count))
    try require(addresses[selected].lowercased() == expectedOwner.lowercased())
    cycleRow["investmentSlot"] = selected
    (id, owner, chain, slot, expiresAt) = (child.childId, expectedOwner, ch, selected, deadline)
    (descriptor, reference, catalogue, registry) = (desc, vault, cycleRow, original.registry)
  }

  func request(deadline: UInt64) -> [String: Any] {
    var data: [String: Any] = ["earnContractVersion": 3, "vault": reference, "action": action, "owner": owner,
      "operationId": operationId, "revision": revision, "deadline": String(deadline / 1000)]
    data[action == "redeem" ? "sharesAtoms" : "assetsAtoms"] = exact
    data[action == "redeem" ? "minAssetsAtoms" : action == "withdraw" ? "maxSharesAtoms" : "minSharesAtoms"] = bound
    if action != "deposit" { data["sealedRegistryJson"] = registry }
    return data
  }

  func sponsorRequest(deadline: UInt64, envelope: String, maximum: String) -> [String: Any] {
    var query = request(deadline: deadline)
    for key in ["sharesAtoms", "assetsAtoms", "maxSharesAtoms", "minAssetsAtoms", "minSharesAtoms"] { query.removeValue(forKey: key) }
    query["action"] = "gas-bootstrap"
    query["gasMode"] = "base-usdc-sponsored-vault"
    query["vaultCallEnvelope"] = envelope
    query["maxFeeUsdcAtoms"] = maximum
    return query
  }

  func validatePlan(_ plan: [String: Any], deadline: UInt64) throws -> String {
    guard plan["earnContractVersion"] as? Int == 3, plan["action"] as? String == action,
      plan["operationId"] as? String == operationId, plan["revision"] as? Int == revision,
      (plan["owner"] as? String)?.lowercased() == owner.lowercased(),
      let target = plan["vault"] as? [String: Any], NSDictionary(dictionary: target).isEqual(to: reference),
      let d = plan["descriptor"] as? [String: Any], NSDictionary(dictionary: d).isEqual(to: descriptor),
      plan["deadline"] as? String == String(deadline / 1000), plan[action == "redeem" ? "sharesAtoms" : "assetsAtoms"] as? String == exact else {
      throw WalletFailure.invalid
    }
    let actual = try EarnFlowWithdrawal.positive(rpcText(plan,
      action == "redeem" ? "minAssetsAtoms" : action == "withdraw" ? "maxSharesAtoms" : "minSharesAtoms"))
    try require(action == "withdraw" ? try EarnValues.atLeast(bound, actual) : try EarnValues.atLeast(actual, bound))
    if action != "deposit" {
      guard let envelope = plan["receiptEnvelope"] as? String, (1...180000).contains(envelope.utf8.count) else { throw WalletFailure.invalid }
    }
    return actual
  }

  func terms(observed: EarnGuardedVaultState, gas: EarnGuardedGasPolicy, settled: [EarnGuardedSignedCall],
    maxFee: String, tip: String, actualBound: String, deadline: UInt64, sponsored: Bool = false) throws -> [String: Any] {
    let spend = action == "withdraw" ? actualBound : exact
    let limits = try gas.limits(allowance:observed.allowanceAtoms,required:spend)
    try require(settled.count + limits.count <= 3 && settled.allSatisfy { $0.step.status == "finalized" && !$0.routerCall })
    if let previous = settled.last {
      guard let nonce = UInt64(previous.step.nonce), nonce < UInt64.max, observed.nonce == nonce + 1 else { throw WalletFailure.invalid }
    }
    let committed = try earnAmountSum(values: settled.map { try earnAmountProduct(left: $0.step.gasLimit, right: $0.step.maxFeePerGasWei) })
    let remaining = sponsored ? try earnAmountProduct(left:earnAmountSum(values:limits.map(String.init)),right:maxFee) : FundingAtoms.subtract(feeCap, committed)
    try require(remaining != "0")
    let preparedRate = sponsored ? maxFee : try EarnGuardedFees.transactionRate(suggested:maxFee,
      minimumRate:earnAmountSum(values:[observed.baseFeeWei,tip]),gasUnits:earnAmountSum(values:limits.map(String.init)),remainingBudget:remaining)
    return ["operationId": operationId, "revision": revision, "action": action,
      "assetsAtoms": action == "redeem" ? "0" : exact, "sharesAtoms": action == "redeem" ? exact : "0",
      "minimumSharesAtoms": action == "deposit" ? actualBound : "0", "minimumAssetsAtoms": action == "redeem" ? actualBound : "0",
      "maximumSharesAtoms": action == "withdraw" ? actualBound : "0", "nonce": observed.nonce,
      "gasLimits": limits, "maxFeePerGasWei": preparedRate, "priorityFeePerGasWei": tip, "maximumGasCostWei": remaining,
      "withdrawalReserveWei": sponsored ? "0" : reserve, "expiresAtMs": deadline]
  }
}
