import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func findVaultWithdrawalV3(_ walletId: String, vaultId: String) throws -> Any {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    for row in try EarnFlowJournal(store: store, record: wallet).activeRows().reversed()
    where row.withdrawalRequest != nil && !row.cancelled {
      let snapshot = try EarnFlowHost.snapshot(row)
      if (snapshot["vault"] as? [String: Any])?["vaultId"] as? String == vaultId,
        snapshot["phase"] as? String != "completed" { return snapshot }
    }
    return NSNull()
  }

  private func withdrawalInventory(_ wallet: WalletRecord, _ ref: [String: Any]) async throws ->
    (positions: [[String: Any]], source: EarnFlowRecord?, policy: EarnWithdrawalPolicy?) {
    guard EarnFlowHost.qualifiedPolicies.contains(where: { $0 is EarnWithdrawalPolicy }) else {
      throw EarnFlowFailure.unsupportedExecutor
    }
    guard let cycles = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    let journal = EarnFlowJournal(store: store, record: wallet)
    var positions = [[String: Any]]()
    var source: EarnFlowRecord?
    var selected: EarnWithdrawalPolicy?
    let privateRecipient = try deriveAccountAddresses(entropy: wallet.entropy)[2]
    let sorted = cycles.sorted { ($0["cycleIndex"] as? Int ?? -1) < ($1["cycleIndex"] as? Int ?? -1) }
    for cycle in sorted {
      guard let bound = cycle["vaultRef"] as? [String: Any], NSDictionary(dictionary: bound).isEqual(to: ref)
      else { continue }
      let row = try journal.get(rpcText(cycle, "depositJourneyId"))
      let encoded = try EarnFlowHost.encode(cycle)
      try validateSavedEarnVault(rowJson: encoded)
      let sealed = try EarnFlowHost.object(resolveSealedEarnVault(registryJson: row.registry, refJson: EarnFlowHost.encode(ref)))
      guard let descriptor = sealed["descriptor"] as? [String: Any], let registration = sealed["policy"] as? [String: Any],
        let stored = cycle["descriptor"] as? [String: Any], NSDictionary(dictionary: descriptor).isEqual(to: stored),
        sealed["bodyHash"] as? String == cycle["registryBodyHash"] as? String,
        cycle["walletGeneration"] as? String == wallet.journalId,
        let distribution = cycle["distribution"] as? [String: Any], let weights = distribution["weightsBps"] as? [Int],
        let index = cycle["cycleIndex"] as? Int, let chain = descriptor["chainId"] as? Int,
        let policy = try EarnFlowHost.policy(descriptor, registration: registration,
          policies: EarnFlowHost.qualifiedPolicies) as? EarnWithdrawalPolicy else { throw WalletFailure.invalid }
      if selected == nil { try await verifyEarnExecutor(policy, descriptor: descriptor) }
      selected = policy
      source = row
      let owners = try deriveEarnDistributionAddresses(entropy: wallet.entropy, chainId: UInt64(chain),
        cycleIndex: UInt32(index), count: UInt32(weights.count))
      let publicRow = try EarnFlowHost.snapshot(row)
      guard let gas = publicRow["gasAsset"] as? [String: Any] else { throw WalletFailure.invalid }
      if row.cancelled { continue }
      let settled = publicRow["investments"] as? [[String: Any]] ?? []
      for (slot, owner) in owners.enumerated() {
        guard try EarnFlowWithdrawal.slotCanExit(row, investments: settled, slot: slot, owner: owner) else { continue }
        try checkAuthorization()
        let capacity: (assets:String,shares:String)
        if policy.family == "morpho-v2" {
          let reader = try EarnGuardedVaultRPC(rpc:EarnVaultRPC(network:EarnVaultRuntimeVerifier.network(chain)))
          capacity = try await reader.morphoInventory(descriptor:descriptor,ref:ref,registry:row.registry,owner:owner,runtime:policy.runtime,api:ConfidentialBalance())
        } else { capacity = try await policy.capacity(descriptor:descriptor,owner:owner) }
        let assets = try FundingAtoms.validate(capacity.assets), shares = try FundingAtoms.validate(capacity.shares)
        if assets == "0" || shares == "0" { continue }
        positions.append(["intentId": try rpcText(cycle, "intentId"), "cycleIndex": index, "investmentSlot": slot,
          "walletGeneration": wallet.journalId, "assetsAtoms": assets, "capacitySharesAtoms": shares, "vault": ref,
          "recipient": owner, "privateRecipient": privateRecipient, "vaultAddress": try rpcText(descriptor, "address"),
          "chainId": chain, "router": policy.runtime.router, "assetAddress": policy.runtime.token, "originAsset": try rpcText(EarnValues.object(descriptor["asset"] as Any), "assetId"), "gasAsset": gas])
      }
    }
    return (positions, source, selected)
  }

  func readVaultWithdrawalBalances(_ walletId: String, ref: [String: Any]) async throws -> [String: Any] {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let values = try await withdrawalInventory(wallet, ref)
    let fields = Set(["intentId", "cycleIndex", "investmentSlot", "walletGeneration", "assetsAtoms", "capacitySharesAtoms", "vault"])
    return ["earnContractVersion": 3, "vault": ref, "positions": values.positions.map { $0.filter { fields.contains($0.key) } }]
  }

  func prepareVaultWithdrawalV3(_ walletId: String, request: [String: Any]) async throws -> [String: Any] {
    guard Set(request.keys).isSubset(of: ["earnContractVersion", "vault", "amount", "requestId"]),
      request["earnContractVersion"] as? Int == 3, let ref = request["vault"] as? [String: Any],
      let vaultId = ref["vaultId"] as? String, let amount = request["amount"] as? [String: Any] else { throw WalletFailure.invalid }
    if let key = request["requestId"] {
      try require((key as? String)?.range(of: "^[-_a-zA-Z0-9]{1,128}$", options: .regularExpression) != nil)
    }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try require(!wallet.earnRecoveryRequired && !wallet.discoveryRecoveryRequired)
    try assertCashoutInactive(store: store, record: wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    let encoded = try EarnFlowHost.encode(request)
    for existing in try journal.withdrawalRows(requestId: request["requestId"] as? String).reversed() where existing.withdrawalRequest != nil {
      let prior = try EarnFlowHost.object(existing.withdrawalRequest!)
      if let key = request["requestId"] as? String, prior["requestId"] as? String == key {
        try require(existing.withdrawalRequest == encoded)
        return try EarnFlowHost.snapshot(existing)
      }
      let sameVault = (prior["vault"] as? [String: Any])?["vaultId"] as? String == vaultId
      if sameVault && !existing.cancelled {
        if case .complete = try existing.next() { continue }
        try require(existing.withdrawalRequest == encoded)
        return try EarnFlowHost.snapshot(existing)
      }
    }
    let inventory = try await withdrawalInventory(wallet, ref)
    guard let source = inventory.source, let policy = inventory.policy,
      let gas = inventory.positions.first?["gasAsset"] as? [String: Any] else { throw WalletFailure.unavailable }
    let id = "withdrawal_" + UUID().uuidString
    let scoped = inventory.positions.map { position -> [String:Any] in
      var item = position
      item["withdrawalJourneyId"] = id
      return item
    }
    var snapshot = try await EarnFlowWithdrawal.freeze(scoped, amount: amount, policy: policy)
    try checkAuthorization()
    guard let portions = snapshot["portions"] as? [[String: Any]] else { throw WalletFailure.invalid }
    snapshot["walletId"] = walletId
    snapshot["gasAsset"] = gas
    snapshot["phase"] = "review"
    let detail = try portions.map { p in
      let retained = p["maximumGasFromProceedsAtoms"] as? String ?? "0"
      let returnText = (p["maximumReturnGasFeeAtoms"] as? String).map { " The private return fee is capped at \($0) Base USDC atoms within the combined gas ceiling." } ?? ""
      let reserveText = retained == "0" ? "" : " Of the gas ceiling, up to \(retained) USDC atoms may be retained from these proceeds."
      return "Wallet \(try rpcText(p, "recipient")) · shares \(try rpcText(p, "selectedSharesAtoms")); minimum assets \(try rpcText(p, "minimumAssetsAtoms")); maximum asset fee \(try rpcText(p, "maximumAssetFeeAtoms")); maximum gas fee \(try rpcText(p, "maximumGasFeeAtoms")); maximum provider fee \(p["maximumProviderFeeBps"] as? Int ?? 0) basis points; private recipient \(try rpcText(p, "privateRecipient")); minimum private credit \(try rpcText(p, "minimumPrivateCreditAtoms"))." + returnText + reserveText
    }.joined(separator: "\n")
    var consent = ""
    if let base = policy.runtime.baseSponsor {
      snapshot["transportKind"] = "entrypoint-v0.8"
      snapshot["gasToken"] = try base.gasToken
      consent = " Authorize persistent Base delegation to " + EarnSourceRPC.implementation + " for these investment wallets. The combined exit and return gas ceiling is in Base USDC atoms."
    }
    let review = "Withdraw from \(vaultId) and return the proceeds to your private account. All amounts are in base units.\(consent)\n\(detail)\nApproval expires at \(snapshot["expiresAtMs"] ?? "")."
    let row = EarnFlowRecord(id: id, chainId: source.chainId, registry: source.registry,
      reservation: source.reservation, review: review, snapshot: try EarnFlowHost.encode(snapshot),
      children: EarnFlowWithdrawal.children(id, count: portions.count), withdrawalRequest: encoded)
    try journal.insert(row)
    return try EarnFlowHost.snapshot(row)
  }
}
