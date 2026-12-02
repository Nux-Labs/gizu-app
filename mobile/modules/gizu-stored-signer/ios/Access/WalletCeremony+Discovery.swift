import Foundation

private struct WalletDiscoveryCandidate: Decodable {
  let role: String
  let slot: Int?
  let address: String
}

@available(iOS 18.0, *)
extension WalletCeremony {
  func investmentInventory(walletId: String) throws -> [[String: Any]] {
    try checkAuthorization()
    let record = try store.load()
    defer { record.close() }
    try require(record.id == walletId && record.verified)
    guard var cycles = try JSONSerialization.jsonObject(with: Data(record.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    if cycles.isEmpty && record.earnChain != 0 {
      cycles = [["cycleIndex": record.earnCycleIndex, "chainId": record.earnChain]]
    }
    let operations = try EarnVaultJournal(store: store, record: record).all()
    let flows = try EarnFlowJournal(store: store, record: record).all()
    var rows = [[String: Any]]()
    for cycle in cycles {
      guard let index = cycle["cycleIndex"] as? Int, let chain = cycle["chainId"] as? Int
      else { throw WalletFailure.invalid }
      let recovery = record.earnRecoveryRequired || record.discoveryRecoveryRequired
      if let ref = cycle["vaultRef"] as? [String: Any] {
        guard let descriptor = cycle["descriptor"] as? [String: Any], let generation = cycle["walletGeneration"] as? String,
          let intent = cycle["intentId"] as? String, let plan = cycle["distribution"] as? [String: Any],
          let weights = plan["weightsBps"] as? [Int] else { throw WalletFailure.invalid }
        let flow = flows.first { $0.id == cycle["depositJourneyId"] as? String && $0.withdrawalRequest == nil }
        let completed = try flow?.next() == .complete || cycle["depositFinished"] as? Bool == true
        if flow?.cancelled == true || cycle["depositAbandoned"] as? Bool == true { continue }
        for slot in weights.indices {
          var item: [String: Any] = ["earnContractVersion": 3, "vault": ref, "descriptor": descriptor,
            "walletGeneration": generation, "intentId": intent, "cycleIndex": index, "investmentSlot": slot,
            "activity": completed ? "invested" : "pending", "recoveryRequired": recovery]
          var completedRequests = [String]()
          for withdrawal in flows where withdrawal.withdrawalRequest != nil && !withdrawal.cancelled {
            let snapshot = try EarnFlowHost.snapshot(withdrawal)
            guard let saved = snapshot["vault"] as? [String: Any], NSDictionary(dictionary: saved).isEqual(to: ref),
              let portions = snapshot["portions"] as? [[String: Any]], portions.contains(where: {
                $0["investmentSlot"] as? Int == slot && $0["cycleIndex"] as? Int == index &&
                $0["walletGeneration"] as? String == generation && $0["intentId"] as? String == intent
              }) else { continue }
            switch snapshot["phase"] as? String {
            case "completed":
              let request = try EarnFlowHost.object(withdrawal.withdrawalRequest!)
              completedRequests.append(request["requestId"] as? String ?? withdrawal.id)
            case "withdrawing": item["withdrawalAttention"] = "confirming"
            case "returning": item["withdrawalAttention"] = "returning"
            case "review", "paused": item["withdrawalAttention"] = "unfinished"
            default: break
            }
          }
          if !completedRequests.isEmpty {
            item["completedWithdrawalRequestIds"] = completedRequests.sorted()
            item["withdrawalComplete"] = item["withdrawalAttention"] == nil
          }
          rows.append(item)
        }
      } else if chain == 1 {
        let owners = try deriveEarnCycleAddresses(entropy: record.entropy, chainId: 1, cycleIndex: UInt32(index))
        let relevant = operations.filter { Int($0.proposal.cycleIndex) == index && $0.proposal.chainId == 1 &&
          $0.proposal.expectedFrom.lowercased() == owners[1].lowercased() &&
          $0.proposal.vault.lowercased() == EarnValues.vault.lowercased() }
        let last = relevant.last { $0.complete }
        let pending = relevant.contains { $0.blocked }
        guard pending || last != nil else { continue }
        let redeemed = last?.proposal.kind == "vaultRedeemAll" && last?.steps.last?.residualShares == "0"
        rows.append(["profileId": "ethereum-usdc", "cycleIndex": index, "activity": pending ? "pending" : redeemed ? "redeemed" : "invested",
          "recoveryRequired": recovery, "intentId": storedEarnIntentIdentity(walletId: walletId,
          profile: "ethereum-usdc", cycleIndex: index).id])
      }
    }
    return rows
  }

  func discoverWallets(walletId: String, throughCycle: Int) async throws -> [String: Any] {
    try require((0...WalletDiscoveryState.maxCycle).contains(throughCycle))
    let identity = try store.load()
    defer { identity.close() }
    try require(identity.id == walletId && identity.verified && identity.earnRecoveryRequired)
    let journal = WalletDiscoveryStore(storage: store, record: identity)
    let credential = identity.credential
    identity.close()
    var progress = try journal.load()
    try require(throughCycle >= progress.scanned)
    let stop = min(throughCycle, progress.scanned + WalletDiscoveryState.cyclesPerSession)
    if progress.scanned >= stop { return progress.status(recoveryRequired: true, catalogueRevision: identity.catalogueRevision) }
    let screen = try await presentWalletUI()
    try await screen.confirm(
      "Find missing wallets",
      "Check deposit cycles on all six Earn networks through \(stop). Network providers receive the addresses checked. This scan cannot move funds.",
      action: "Scan wallets")
    _ = try await authorize(credential, walletId: walletId, purpose: "wallet-discovery:v1")
    try checkAuthorization()
    progress.target = throughCycle
    try journal.save(progress)
    screen.show(
      "Scanning wallets", "\(progress.checkedCount) wallets checked", cancelTitle: "Pause")
    var providerUnavailable = false
    while progress.scanned < stop {
      let cycle = progress.scanned + 1
      for (chainOffset, chain) in WalletDiscoveryState.chains.enumerated() {
        let record = try store.load()
        defer { record.close() }
        try require(
          record.id == walletId && record.journalId == journal.generation
            && record.verified && record.earnRecoveryRequired)
        let candidatesJSON = try walletDiscoveryCandidates(
          entropy: record.entropy, chainId: UInt64(chain), cycleIndex: UInt32(cycle))
        let cycles = try JSONSerialization.jsonObject(with: Data(record.earnCycles.utf8)) as? [[String: Any]]
        let descriptors = cycles?.filter { $0["chainId"] as? Int == chain }
          .compactMap { $0["descriptor"] as? [String: Any] } ?? []
        record.close()
        let candidates = try JSONDecoder().decode(
          [WalletDiscoveryCandidate].self, from: Data(candidatesJSON.utf8))
        let ordered =
          candidates.filter { $0.role != "confidential" }
          + candidates.filter { $0.role == "confidential" }
        try require(ordered.count == WalletDiscoveryState.candidatesPerChain)
        for index in progress.offsets[chainOffset]..<ordered.count {
          try checkAuthorization()
          let candidate = ordered[index]
          let assets: [String]
          do {
            assets = try await discoveryAssets(
              candidate, chain: chain, cycle: cycle, journal: journal, descriptors: descriptors)
          } catch {
            try checkAuthorization()
            providerUnavailable = true
            break
          }
          try checkAuthorization()
          let finding =
            assets.isEmpty
            ? nil
            : WalletDiscoveryState.Finding(
              chainId: chain, cycle: cycle, role: candidate.role, slot: candidate.slot,
              assets: assets)
          if let finding { try journal.recordFinding(finding) }
          progress.observe(chainOffset: chainOffset, finding: finding)
          try journal.save(progress)
          screen.show(
            "Scanning wallets", "\(progress.checkedCount) wallets checked", cancelTitle: "Pause")
        }
        if progress.scanned == cycle { break }
      }
      if progress.scanned < cycle { break }
    }
    return progress.status(recoveryRequired: true, providerUnavailable: providerUnavailable,
      catalogueRevision: identity.catalogueRevision)
  }

  private func discoveryAssets(
    _ candidate: WalletDiscoveryCandidate, chain: Int, cycle: Int, journal: WalletDiscoveryStore, descriptors: [[String: Any]]
  ) async throws -> [String] {
    if candidate.role == "confidential" {
      let provider = ConfidentialBalance()
      let salt = try await provider.salt()
      try checkAuthorization()
      let record = try store.load()
      defer { record.close() }
      try require(
        record.id == journal.walletId && record.journalId == journal.generation
          && record.verified && record.earnRecoveryRequired)
      let now = UInt64(Date().timeIntervalSince1970 * 1000)
      let auth = try authenticateEarnCycleRead(
        entropy: record.entropy, chainId: UInt64(chain), cycleIndex: UInt32(cycle),
        salt: salt, random: randomBytes(7), startedMs: now, nowMs: now)
      record.close()
      let balance = try await provider.read(auth, address: candidate.address)
      guard let available = balance["available"] as? String else { throw WalletFailure.invalid }
      return available == "0" ? [] : ["Private USDC"]
    }
    let ethereum = chain == 1
    let network: NativeMainnetPortfolioRPC.Network
    var tokens: [(String, String)]
    switch chain {
    case 1:
      network = .ethereum
      tokens = [("USDC", EarnValues.usdc), ("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"),
        ("Vault shares", EarnValues.vault)]
    case 4663:
      network = .robinhood
      tokens = [("USDG", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"),
        ("Vault shares", "0xBeEff033F34C046626B8D0A041844C5d1A5409dd")]
    default:
      network = try .funding(chain)
      tokens = [("USDC", try fundingUsdc(chain))]
    }
    for descriptor in descriptors {
      guard let id = descriptor["vaultId"] as? String, let address = descriptor["address"] as? String,
        let asset = descriptor["asset"] as? [String: Any], let token = asset["address"] as? String,
        let symbol = asset["symbol"] as? String else { throw WalletFailure.invalid }
      for entry in [(id, address), (symbol, token)] where !tokens.contains(where: {
        $0.1.lowercased() == entry.1.lowercased()
      }) { tokens.append(entry) }
    }
    let rpc = BudgetedPortfolioRPC(upstream: NativeMainnetPortfolioRPC(network: network))
    let headers = try await rpc.calls([PortfolioRequest(method: "eth_getBlockByNumber",
      params: [ethereum ? "finalized" : "latest", false])])
    guard let header = headers.first as? [String: Any], let hash = header["hash"] as? String,
      hash.range(of: "^0x[0-9a-fA-F]{64}$", options: .regularExpression) != nil
    else { throw WalletFailure.invalid }
    let block: [String: Any] = ["blockHash": hash, "requireCanonical": true]
    let word = try EarnValues.addressWord(candidate.address)
    let calls =
      [
        PortfolioRequest(method: "eth_chainId", params: []),
        PortfolioRequest(method: "eth_getBalance", params: [candidate.address, block]),
      ]
      + tokens.map {
        PortfolioRequest(
          method: "eth_call",
          params: [
            ["to": $0.1, "data": "0x70a08231" + word], block,
          ])
      }
    var values = [Any]()
    for offset in stride(from: 0, to: calls.count, by: 40) {
      values += try await rpc.calls(Array(calls[offset..<min(offset + 40, calls.count)]))
    }
    try require(
      values.count == calls.count && values[0] as? String == "0x" + String(chain, radix: 16))
    guard let native = values[1] as? String else { throw WalletFailure.invalid }
    var found = try earnQuantityValue(value: native) == "0" ? [] : [chain == 143 ? "MON" : chain == 43114 ? "AVAX" : "ETH"]
    for (index, token) in tokens.enumerated() {
      guard let value = values[index + 2] as? String else { throw WalletFailure.invalid }
      if try decodePortfolioBalance(value: value) != "0" { found.append(token.0) }
    }
    return found
  }
}
