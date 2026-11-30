import Foundation

internal enum StoredSwapReconciler {
  static func covering(
    entropy: Data, backup: String,
    rpc: (NativeMainnetPortfolioRPC.Network) -> MainnetPortfolioRPC = {
      NativeMainnetPortfolioRPC(network: $0)
    }
  ) async -> String {
    var highest = 2
    var gap = 0
    var index = 3
    let lastScannedIndex = 50
    do {
      var domains = try FundingCapabilities.chainIds.map { chain in
        (
          chain: chain, token: try fundingUsdc(chain),
          network: try NativeMainnetPortfolioRPC.Network.funding(chain)
        )
      }
      for swap in SwapChain.allCases {
        let chain = Int(swap.rawValue)
        if !domains.contains(where: { $0.chain == chain && $0.token == swap.payoutToken }) {
          domains.append((chain: chain, token: swap.payoutToken, network: swap.network))
        }
      }
      let observers = domains.map { domain in (domain.chain, domain.token, rpc(domain.network)) }
      while gap < 6 && index <= lastScannedIndex {
        try Task.checkCancellation()
        guard
          let address = try deriveAccountAddressRange(
            entropy: entropy, start: UInt32(index), count: 1
          ).first
        else { throw WalletFailure.invalid }
        let word = try EarnValues.addressWord(address)
        let balances = await withTaskGroup(of: Bool?.self) { group in
          for (chain, token, upstream) in observers {
            group.addTask {
              do {
                let results = try await BudgetedPortfolioRPC(upstream: upstream).calls([
                  PortfolioRequest(method: "eth_chainId", params: []),
                  PortfolioRequest(
                    method: "eth_call",
                    params: [["to": token, "data": "0x70a08231" + word], "latest"]),
                ])
                guard results.count == 2, results[0] as? String == "0x" + String(chain, radix: 16),
                  let value = results[1] as? String
                else { return nil }
                return try decodePortfolioBalance(value: value) != "0"
              } catch { return nil }
            }
          }
          var balances: [Bool] = []
          for await balance in group {
            if let balance { balances.append(balance) }
          }
          return balances
        }
        try Task.checkCancellation()
        if balances.count != observers.count {
          // The next six-address gap cannot be established with an unavailable domain.
          // Reserve the bounded range and let the portfolio observe it when the RPC recovers.
          highest = lastScannedIndex
          break
        }
        if balances.contains(true) {
          highest = index
          gap = 0
        } else {
          gap += 1
        }
        index += 1
      }
      let scanned: String
      if highest < 3 {
        scanned = roleRegistryInitial()
      } else {
        scanned = try roleRegistryCovering(highestUsed: UInt32(highest))
      }
      return try mergeRoleRegistries(local: backup, other: scanned)
    } catch {
      return backup
    }
  }
}
