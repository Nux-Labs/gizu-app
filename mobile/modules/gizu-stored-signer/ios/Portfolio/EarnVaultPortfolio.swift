import Foundation

internal enum EarnVaultPortfolio {
  static func positions(_ record: WalletRecord, fundingRPC: ((Int) -> MainnetPortfolioRPC)?,
    clock: () -> UInt64, cache: FundingPortfolioCache? = nil) async throws -> [[String: Any]] {
    guard let cycles = try JSONSerialization.jsonObject(with: Data(record.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    var rows = [[String: Any]]()
    let descriptorCycles = cycles.filter { $0["vaultRef"] != nil }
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
        var row: [String: Any] = [
          "assetId": positionId,
          "earnContractVersion": 3, "descriptor": descriptor, "vault": ref, "walletGeneration": generation,
          "cycleIndex": index, "investmentSlot": slot, "intentId": intent, "chainId": chain, "token": vault,
          "symbol": symbol, "underlyingToken": token, "decimals": decimals, "shareDecimals": shareDecimals,
          "shareAtoms": NSNull(), "balanceAtoms": NSNull(), "observedAtoms": "0", "underlyingAtoms": NSNull(),
          "observedUnderlyingAtoms": NSNull(), "valueUsdcAtoms": NSNull(), "valuationUnavailable": true,
          "complete": false, "stale": true, "checkedAt": 0, "conversionEstimated": true,
        ]
        var positionCache = cache
        positionCache?.positionKey = digest(Data(positionId.utf8)).map { String(format: "%02x", $0) }.joined()
        // Refresh live share amounts on every full read. A failed read can retain the last
        // observation for display, but never upgrades an old amount to current coverage.
        if let prior = try? positionCache?.load(chain: chain) {
          row["observedAtoms"] = prior.balances["shares"]
          row["observedUnderlyingAtoms"] = prior.balances["assets"]
          row["checkedAt"] = prior.checkedAt
          row["conversionBlock"] = prior.block
        }
        do {
          guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
          let header = try await transport.calls([PortfolioRequest(method: "eth_chainId", params: []),
            PortfolioRequest(method: "eth_getBlockByNumber", params: ["latest", false])])
          guard header.count == 2, header[0] as? String == "0x" + String(chain, radix: 16),
            let block = header[1] as? [String: Any], let hash = block["hash"] as? String,
            hash.range(of: "^0x[0-9a-fA-F]{64}$", options: .regularExpression) != nil,
            let number = block["number"] as? String else { throw WalletFailure.invalid }
          _ = try earnQuantityValue(value: number)
          func request(_ target: String, _ calldata: String) -> PortfolioRequest {
            PortfolioRequest(method: "eth_call", params: [["to": target, "data": calldata],
              ["blockHash": hash, "requireCanonical": true]])
          }
          let words = try await transport.calls([request(vault, "0x38d52e0f"), request(vault, "0x313ce567"),
            request(token, "0x313ce567"), request(vault, "0x70a08231" + (try EarnValues.addressWord(owner)))])
          guard words.count == 4, let address = words[0] as? String,
            address.lowercased() == "0x" + (try EarnValues.addressWord(token)).lowercased(),
            let sd = words[1] as? String, try decodePortfolioBalance(value: sd) == String(shareDecimals),
            let ad = words[2] as? String, try decodePortfolioBalance(value: ad) == String(decimals),
            let shareWord = words[3] as? String else { throw WalletFailure.invalid }
          let shares = try decodePortfolioBalance(value: shareWord)
          let converted = try await transport.calls([request(vault, "0x4cdad506" + shareWord.dropFirst(2)),
            PortfolioRequest(method: "eth_getBlockByNumber", params: [number, false])])
          guard converted.count == 2, let result = converted[0] as? String, let final = converted[1] as? [String: Any],
            final["hash"] as? String == hash, final["number"] as? String == number else { throw WalletFailure.invalid }
          let assets = try decodePortfolioBalance(value: result)
          let checkedAt = clock()
          try positionCache?.save(FundingNetworkSnapshot(balances: ["shares": shares, "assets": assets],
            checkedAt: checkedAt, block: number), chain: chain)
          row.merge(["shareAtoms": shares, "observedAtoms": shares, "balanceAtoms": shares,
            "underlyingAtoms": assets, "observedUnderlyingAtoms": assets, "complete": true, "stale": false,
            "checkedAt": checkedAt, "conversionBlock": number]) { _, new in new }
          let usdc = chain == 1 ? EarnValues.usdc : try? fundingUsdc(chain)
          if decimals == 6 && token.lowercased() == usdc?.lowercased() {
            row["valueUsdcAtoms"] = assets
            row["valuationUnavailable"] = false
          }
        } catch {
          try Task.checkCancellation()
        }
        rows.append(row)
      }
    }
    return rows
  }

}
