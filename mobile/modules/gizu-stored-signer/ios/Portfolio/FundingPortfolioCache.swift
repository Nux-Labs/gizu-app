import Foundation

internal struct FundingNetworkSnapshot: Codable {
  let balances: [String: String]
  let checkedAt: UInt64
  let block: String
  var invalidated = false
}

/// Independent encrypted chain observations, scoped to the wallet restore generation.
internal struct FundingPortfolioCache {
  let store: WalletStorage
  let walletId: String
  let generation: String
  /// A digest of the immutable position identity scopes descriptor observations.
  var positionKey: String? = nil
  private func name(_ chain: Int, receivers: Bool) -> String {
    if let positionKey { return "gizu-vault-balance-\(generation)-\(positionKey).enc" }
    return "gizu-public-balances-\(generation)-\(chain)\(receivers ? "-receivers" : "").enc"
  }
  private func aad(_ chain: Int, receivers: Bool) -> Data {
    if let positionKey {
      return Data("gizu-vault-observation:v1:\(walletId):\(generation):\(chain):\(positionKey)".utf8)
    }
    return Data(
      "gizu-funding-observation:v1:\(walletId):\(generation):\(chain)\(receivers ? ":receivers" : "")"
        .utf8)
  }
  func load(chain: Int, receivers: Bool = false) throws -> FundingNetworkSnapshot? {
    let name = name(chain, receivers: receivers)
    guard try store.files.exists(name) else { return nil }
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    var clear = try WalletEnvelope.decrypt(
      store.files.read(name, limit: 2 * 1024 * 1024), key: key,
      aad: aad(chain, receivers: receivers))
    defer { clear.wipe() }
    return try JSONDecoder().decode(FundingNetworkSnapshot.self, from: clear)
  }
  func save(_ snapshot: FundingNetworkSnapshot, chain: Int, receivers: Bool = false) throws {
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    var clear = try JSONEncoder().encode(snapshot)
    defer { clear.wipe() }
    try require(clear.count <= 2 * 1024 * 1024)
    try store.files.write(
      name(chain, receivers: receivers),
      bytes: WalletEnvelope.encrypt(clear, key: key, aad: aad(chain, receivers: receivers)))
  }
  func invalidate(chain: Int, receivers: Bool = false) throws {
    guard var old = try load(chain: chain, receivers: receivers) else { return }
    old.invalidated = true
    try save(old, chain: chain, receivers: receivers)
  }
}
