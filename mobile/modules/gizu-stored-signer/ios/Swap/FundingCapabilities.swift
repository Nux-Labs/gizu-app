import Foundation

/// Intersects backend admission with transports implemented by this installed native host.
internal enum FundingCapabilities {
  // Installed native implementation; backend admission separately controls new starts.
  static let chainIds = [143, 8453, 42161, 43114]
  static let contractVersion = 3
  static let confidentialWithdrawalContractVersion = 2
  static var transports: [String: String] {
    Dictionary(uniqueKeysWithValues: chainIds.map {
      (String($0), $0 == 43114 ? "biconomy-permit" : "pimlico-7702")
    })
  }

  static func enabledChains(
    status: UInt16, body: String, nativeChainIds: [Int] = chainIds,
    requiresWithdrawal: Bool = false
  ) throws -> [Int] {
    if status == 404 && !requiresWithdrawal { return [143].filter(nativeChainIds.contains) }
    try require(status == 200 && body.utf8.count <= 65_536)
    let row = try EarnValues.object(JSONSerialization.jsonObject(with: Data(body.utf8)))
    if requiresWithdrawal {
      let withdrawal = try EarnValues.exactInteger(
        row["confidentialWithdrawalContractVersion"] as Any)
      try require(withdrawal == confidentialWithdrawalContractVersion)
    }
    let version = try EarnValues.exactInteger(row["fundingContractVersion"] as Any)
    try require(version == 2 || version == 3)
    let supported = version == 3 ? [143, 8453, 42161, 43114] : [143, 8453, 42161]
    guard let raw = row["fundingChainIds"] as? [Any], !raw.isEmpty, raw.count <= supported.count else {
      throw WalletFailure.invalid
    }
    let chains = try raw.map { Int(try EarnValues.exactInteger($0)) }
    try require(
      Set(chains).count == chains.count && chains.allSatisfy(supported.contains))
    if version == 3 {
      let transports = try EarnValues.object(row["fundingTransports"] as Any)
      try require(Set(transports.keys) == Set(chains.map(String.init)))
      for chain in chains {
        try require(transports[String(chain)] as? String == (chain == 43114 ? "biconomy-permit" : "pimlico-7702"))
      }
    }
    return chains.filter(nativeChainIds.contains)
  }
}
