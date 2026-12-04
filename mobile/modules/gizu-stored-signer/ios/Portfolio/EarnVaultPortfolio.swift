import Foundation

internal enum EarnVaultPortfolio {
  static func positions(_ record: WalletRecord, fundingRPC: ((Int) -> MainnetPortfolioRPC)?,
    clock: () -> UInt64, cache: FundingPortfolioCache? = nil) async throws -> [[String: Any]] {
    guard let cycles = try JSONSerialization.jsonObject(with: Data(record.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    var rows = [[String: Any]]()
    let descriptorCycles = cycles.filter { $0["vaultRef"] != nil }
    let restored = record.journalId != record.id
    for chain in restored ? [1, 4663] : [1] {
      let owners = try legacyOwners(record, chain: chain, cycles: cycles)
      guard !owners.isEmpty else { continue }
      let ethereum = chain == 1
      let vault = ethereum ? EarnValues.vault.lowercased() : EarnValues.robinhoodVault
      let token = ethereum ? EarnValues.usdc.lowercased() : SwapChain.robinhood.payoutToken
      let identity = "\(chain):\(vault)"
      let transport = BudgetedPortfolioRPC(upstream: fundingRPC?(chain) ??
        NativeMainnetPortfolioRPC(network: ethereum ? .ethereum : .robinhood))
      let row = try await observation(chain: chain, vault: vault, token: token,
        decimals: 6, shareDecimals: nil, owners: owners, transport: transport,
        identity: identity, clock: clock, cache: cache, deadline: transport.deadline)
      rows.append(row.merging(["assetId": identity, "symbol": ethereum ? "USDC" : "USDG",
        "readOnly": !ethereum || record.earnRecoveryRequired || record.discoveryRecoveryRequired || record.catalogueRevision != nil]) { _, new in new })
    }
    guard !descriptorCycles.isEmpty else { return rows }
    let start = Int(clock() / 30_000 % UInt64(descriptorCycles.count))
    let deadline = ContinuousClock.now.advanced(by: .seconds(10))
    for cycle in descriptorCycles.dropFirst(start) + descriptorCycles.prefix(start) {
      guard let ref = cycle["vaultRef"] as? [String: Any], let id = ref["vaultId"] as? String,
        let descriptorHash = ref["descriptorHash"] as? String, let descriptor = cycle["descriptor"] as? [String: Any],
        let chain = descriptor["chainId"] as? Int, let vault = descriptor["address"] as? String,
        let asset = descriptor["asset"] as? [String: Any], let token = asset["address"] as? String,
        let symbol = asset["symbol"] as? String, let decimals = asset["decimals"] as? Int,
        let shareDecimals = descriptor["shareDecimals"] as? Int, let index = cycle["cycleIndex"] as? Int,
        let generation = cycle["walletGeneration"] as? String, let intent = cycle["intentId"] as? String,
        let distribution = cycle["distribution"] as? [String: Any], let weights = distribution["weightsBps"] as? [Int]
      else { throw WalletFailure.invalid }
      let owners = try deriveEarnDistributionAddresses(entropy: record.entropy, chainId: UInt64(chain),
        cycleIndex: UInt32(index), count: UInt32(weights.count))
      let network: NativeMainnetPortfolioRPC.Network
      switch chain {
      case 1: network = .ethereum
      case 4663: network = .robinhood
      default: network = try .funding(chain)
      }
      let transport = BudgetedPortfolioRPC(upstream: fundingRPC?(chain) ?? NativeMainnetPortfolioRPC(network: network))
      for (slot, owner) in owners.enumerated() {
        let positionId = [id, descriptorHash, generation, String(index), String(slot)].joined(separator: "|")
        let row = try await observation(chain: chain, vault: vault, token: token, decimals: decimals,
          shareDecimals: shareDecimals, owners: [owner], transport: transport, identity: positionId,
          clock: clock, cache: cache, deadline: deadline)
        rows.append(row.merging(["assetId": positionId, "earnContractVersion": 3,
          "descriptor": descriptor, "vault": ref, "walletGeneration": generation, "cycleIndex": index,
          "investmentSlot": slot, "intentId": intent, "symbol": symbol]) { _, new in new })
      }
    }
    return rows
  }


  private static func legacyOwners(_ record: WalletRecord, chain: Int, cycles: [[String: Any]]) throws -> [String] {
    var legacy = cycles.filter { $0["chainId"] as? Int == chain && $0["vaultRef"] == nil }
    if cycles.isEmpty && record.earnChain == chain {
      legacy = [["cycleIndex": record.earnCycleIndex]]
    }
    var owners = Set<String>()
    for cycle in legacy {
      try Task.checkCancellation()
      guard let index = cycle["cycleIndex"] as? Int, let number = UInt32(exactly: index) else {
        throw WalletFailure.invalid
      }
      let addresses: [String]
      if let distribution = cycle["distribution"] {
        guard let plan = distribution as? [String: Any], let weights = plan["weightsBps"] as? [Int],
          (1...5).contains(weights.count) else { throw WalletFailure.invalid }
        addresses = try deriveEarnDistributionAddresses(entropy: record.entropy, chainId: UInt64(chain),
          cycleIndex: number, count: UInt32(weights.count))
      } else {
        addresses = try deriveEarnCycleAddresses(entropy: record.entropy, chainId: UInt64(chain), cycleIndex: number)
      }
      owners.formUnion(addresses.map { $0.lowercased() })
    }
    return owners.sorted()
  }

  /// One display row, with every owner observed and converted at the same canonical block.
  private static func observation(chain: Int, vault: String, token: String, decimals: Int,
    shareDecimals: Int?, owners: [String], transport: MainnetPortfolioRPC, identity: String,
    clock: () -> UInt64, cache: FundingPortfolioCache?, deadline: ContinuousClock.Instant
  ) async throws -> [String: Any] {
    var row: [String: Any] = [
      "chainId": chain, "token": vault, "underlyingToken": token, "decimals": decimals,
      "shareDecimals": shareDecimals as Any? ?? NSNull(), "shareAtoms": NSNull(), "balanceAtoms": NSNull(),
      "observedAtoms": "0", "underlyingAtoms": NSNull(), "observedUnderlyingAtoms": NSNull(),
      "valueUsdcAtoms": NSNull(), "valuationUnavailable": true, "complete": false,
      "stale": true, "checkedAt": 0, "conversionEstimated": true,
    ]
    var positionCache = cache
    positionCache?.positionKey = digest(Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
    if let prior = try? positionCache?.load(chain: chain) {
      row["observedAtoms"] = prior.balances["shares"]
      row["observedUnderlyingAtoms"] = prior.balances["assets"]
      if let saved = prior.balances["shareDecimals"].flatMap(Int.init) { row["shareDecimals"] = saved }
      row["checkedAt"] = prior.checkedAt
      row["conversionBlock"] = prior.block
    }
    do {
      guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
      let header = try await transport.calls([PortfolioRequest(method: "eth_chainId", params: []),
        PortfolioRequest(method: "eth_getBlockByNumber", params: ["latest", false])])
      guard header.count == 2, header[0] as? String == "0x" + String(chain, radix: 16),
        let block = header[1] as? [String: Any], let hash = block["hash"] as? String,
        let number = block["number"] as? String else { throw WalletFailure.invalid }
      let pin = try EarnValues.pinned(hash)
      _ = try earnQuantityValue(value: number)
      func request(_ target: String, _ data: String) -> PortfolioRequest {
        PortfolioRequest(method: "eth_call", params: [["to": target, "data": data], pin])
      }
      var shares = "0", assets = "0"
      var precisionRead: Int?
      // Leave room for the three contract metadata reads in a 40-request RPC batch.
      for start in stride(from: 0, to: owners.count, by: 37) {
        guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
        let chunk = owners[start..<min(start + 37, owners.count)]
        var calls = start == 0 ? [request(vault, "0x38d52e0f"), request(vault, "0x313ce567"),
          request(token, "0x313ce567")] : []
        let metadataCount = calls.count
        calls += try chunk.map { request(vault, "0x70a08231" + (try EarnValues.addressWord($0))) }
        let values = try await transport.calls(calls)
        guard let words = values as? [String], words.count == calls.count else { throw WalletFailure.invalid }
        if metadataCount > 0 {
          guard words[0].lowercased() == "0x" + (try EarnValues.addressWord(token)).lowercased(),
            let precision = Int(try decodePortfolioBalance(value: words[1])), (0...255).contains(precision),
            shareDecimals == nil || shareDecimals == precision,
            try decodePortfolioBalance(value: words[2]) == String(decimals) else { throw WalletFailure.invalid }
          precisionRead = precision
        }
        var conversions = [PortfolioRequest]()
        for word in words.dropFirst(metadataCount) {
          let amount = try decodePortfolioBalance(value: word)
          shares = try FundingAtoms.add(shares, amount)
          if amount != "0" { conversions.append(request(vault, "0x4cdad506" + word.dropFirst(2))) }
        }
        let conversionCount = conversions.count
        if chunk.endIndex == owners.endIndex {
          conversions.append(PortfolioRequest(method: "eth_getBlockByNumber", params: [number, false]))
        }
        guard !conversions.isEmpty else { continue }
        let results = try await transport.calls(conversions)
        try require(results.count == conversions.count)
        for result in results.prefix(conversionCount) {
          guard let word = result as? String else { throw WalletFailure.invalid }
          assets = try FundingAtoms.add(assets, decodePortfolioBalance(value: word))
        }
        if chunk.endIndex == owners.endIndex {
          guard let canonical = results.last as? [String: Any], canonical["hash"] as? String == hash,
            canonical["number"] as? String == number else { throw WalletFailure.invalid }
        }
      }
      try Task.checkCancellation()
      guard let precisionRead else { throw WalletFailure.invalid }
      row["shareDecimals"] = precisionRead
      let checkedAt = clock()
      try positionCache?.save(FundingNetworkSnapshot(balances: ["shares": shares, "assets": assets,
        "shareDecimals": String(precisionRead)],
        checkedAt: checkedAt, block: number), chain: chain)
      row.merge(["shareAtoms": shares, "observedAtoms": shares, "balanceAtoms": shares,
        "underlyingAtoms": assets, "observedUnderlyingAtoms": assets, "complete": true, "stale": false,
        "checkedAt": checkedAt, "conversionBlock": number]) { _, new in new }
      let usdc = chain == 1 ? EarnValues.usdc : try? fundingUsdc(chain)
      if decimals == 6 && token.lowercased() == usdc?.lowercased() {
        row["valueUsdcAtoms"] = assets
        row["valuationUnavailable"] = false
      }
    } catch { try Task.checkCancellation() }
    return row
  }
}
