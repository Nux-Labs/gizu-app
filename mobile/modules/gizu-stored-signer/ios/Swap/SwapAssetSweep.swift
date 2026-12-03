import Foundation

/// Catalogue reads and tracked-balance refreshes share the same chain-pinned Multicall3 query.
internal struct SwapAssetSweep {
  let chain: SwapChain
  let rpc: MainnetPortfolioRPC

  struct Observation {
    var atoms = "0"
    var complete = true
  }

  static func word(_ n: Int) -> String {
    let hex = String(n, radix: 16)
    return String(repeating: "0", count: 64 - hex.count) + hex
  }

  private func request(_ range: Range<Int>, tokens: [String], holders: [String], block: String)
    -> PortfolioRequest
  {
    var offsets = ""
    var elements = ""
    for i in range {
      offsets += Self.word(32 * range.count + 160 * (i - range.lowerBound))
      let token = tokens[i / holders.count]
      let holder = holders[i % holders.count]
      elements +=
        String(repeating: "0", count: 24) + token.dropFirst(2)
        + Self.word(64) + Self.word(36) + "70a08231" + String(repeating: "0", count: 24)
        + holder.dropFirst(2) + String(repeating: "0", count: 56)
    }
    let data =
      "0xbce38bd7" + Self.word(0) + Self.word(64) + Self.word(range.count) + offsets + elements
    return PortfolioRequest(
      method: "eth_call",
      params: [
        ["to": "0xca11bde05977b3631167028862be2a173976ca11", "data": data], block,
      ])
  }

  /// Decode canonical ABI (bool,bytes)[]; individual reverts and non-uint256 values are unknown.
  static func balances(_ hex: String, count: Int) throws -> [String?] {
    let bytes = Array(hex.utf8.dropFirst(2))
    try require(
      hex.hasPrefix("0x") && bytes.count.isMultiple(of: 64)
        && bytes.allSatisfy {
          (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0)
        })
    func wordAt(_ offset: Int) throws -> String {
      try require(offset >= 0 && offset <= bytes.count - 64)
      return String(decoding: bytes[offset..<offset + 64], as: UTF8.self)
    }
    func number(_ offset: Int) throws -> Int {
      guard let n = Int(try wordAt(offset), radix: 16), n <= bytes.count else {
        throw WalletFailure.invalid
      }
      return n
    }
    try require(try number(0) == 32 && number(64) == count)
    var cursor = 128 + count * 64
    var values = [String?]()
    for i in 0..<count {
      try require(try number(128 + 64 * i) * 2 == cursor - 128)
      let success = try number(cursor)
      try require(try success <= 1 && number(cursor + 64) == 64)
      let length = try number(cursor + 128)
      let start = cursor + 192
      cursor = start + ((length + 31) / 32) * 64
      try require(cursor <= bytes.count)
      values.append(
        success == 1 && length == 32 ? try decodePortfolioBalance(value: "0x" + wordAt(start)) : nil
      )
    }
    try require(cursor == bytes.count)
    return values
  }

  func observe(tokens: [String], holders: [String]) async throws -> [Observation] {
    try require(tokens.count <= 4096 && (holders.isEmpty || tokens.count <= 40_000 / holders.count))
    for address in tokens + holders { try SwapPortfolioStore.validateTarget(address) }
    var observations = Array(repeating: Observation(), count: tokens.count)
    let total = tokens.count * holders.count
    guard total > 0 else { return observations }
    let header = try await rpc.calls([
      PortfolioRequest(method: "eth_chainId", params: []),
      PortfolioRequest(method: "eth_blockNumber", params: []),
    ])
    guard header.count == 2, header[0] as? String == chain.hexId, let block = header[1] as? String,
      block.range(of: "^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$", options: .regularExpression) != nil
    else { throw WalletFailure.invalid }
    // Two 250-call responses fit the native transport's 256 KiB response limit.
    for batch in stride(from: 0, to: total, by: 500) {
      try Task.checkCancellation()
      let ranges = stride(from: batch, to: min(total, batch + 500), by: 250).map {
        $0..<min(total, $0 + 250)
      }
      let result = try await rpc.calls(
        ranges.map { request($0, tokens: tokens, holders: holders, block: block) })
      guard let responses = result as? [String], responses.count == ranges.count else {
        throw WalletFailure.invalid
      }
      for (range, response) in zip(ranges, responses) {
        for (i, value) in zip(range, try Self.balances(response, count: range.count)) {
          let index = i / holders.count
          if let value {
            observations[index].atoms = try FundingAtoms.add(observations[index].atoms, value)
          } else {
            observations[index].complete = false
          }
        }
      }
    }
    try Task.checkCancellation()
    return observations
  }
}

/// Rebuildable public observations; generation and chain isolate them from spending journals.
internal struct SwapDiscoveryCache {
  struct State: Codable {
    var checkedAt: UInt64 = 0
    var tokens: [String] = []
    func due(_ now: UInt64) -> Bool {
      checkedAt == 0 || now < checkedAt || now - checkedAt >= 86_400_000
    }
  }
  let store: WalletStorage
  let walletId: String
  let generation: String

  private func file(_ chain: SwapChain) -> String {
    "gizu-stock-discovery-\(generation)-\(chain.rawValue).enc"
  }
  private func aad(_ name: String) -> Data { Data("stock-discovery:v1:\(walletId):\(name)".utf8) }

  struct Balance: Codable {
    let atoms: String
    let checkedAt: UInt64
  }

  func state(_ chain: SwapChain) throws -> State {
    try load(State.self, chain: chain, kind: "targets") ?? State()
  }
  func save(_ state: State, chain: SwapChain) throws {
    try save(state, chain: chain, kind: "targets")
  }
  func balances(_ chain: SwapChain) throws -> [String: Balance] {
    try load([String: Balance].self, chain: chain, kind: "balances") ?? [:]
  }
  func saveBalances(_ balances: [String: Balance], chain: SwapChain) throws {
    try save(balances, chain: chain, kind: "balances")
  }

  private func load<T: Decodable>(_ type: T.Type, chain: SwapChain, kind: String) throws -> T? {
    let name = "\(kind)-\(file(chain))"
    guard try store.files.exists(name) else { return nil }
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    let clear = try WalletEnvelope.decrypt(store.files.read(name), key: key, aad: aad(name))
    return try JSONDecoder().decode(type, from: clear)
  }

  private func save<T: Encodable>(_ value: T, chain: SwapChain, kind: String) throws {
    let current = try store.load()
    defer { current.close() }
    try require(current.verified && current.id == walletId && current.journalId == generation)
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    let name = "\(kind)-\(file(chain))"
    try store.files.write(
      name, bytes: WalletEnvelope.encrypt(JSONEncoder().encode(value), key: key, aad: aad(name)))
  }
}

extension SwapAssetSweep {
  func discover(
    store: WalletStorage, catalogue: [String],
    now: UInt64 = UInt64(Date().timeIntervalSince1970 * 1000)
  ) async throws -> [String: Any] {
    let record = try store.load()
    defer { record.close() }
    try require(record.verified && catalogue.count <= 4096)
    let ledger = SwapPortfolioStore(store: store, record: record)
    let cache = ledger.discovery
    var state = try cache.state(chain)
    guard state.due(now) else { return ["swept": false, "added": [String]()] }
    let tracked = try ledger.targets(chainId: chain.rawValue)
    var seen = Set(tracked)
    var candidates = [String]()
    for address in catalogue {
      let token = address.lowercased()
      try SwapPortfolioStore.validateTarget(token)
      if seen.insert(token).inserted { candidates.append(token) }
    }
    let eligible = Set(try SwapHoldings.recipientIndices(record))
    let accounts = try await MainnetPortfolio.accounts(
      entropy: record.entropy, registry: record.roleRegistry)
    record.close()
    let holders = accounts.filter { eligible.contains($0.accountIndex) }.map {
      $0.address.lowercased()
    }
    let observations = try await observe(tokens: candidates, holders: holders)
    let added = Array(
      zip(candidates, observations).compactMap { $1.atoms != "0" ? $0 : nil }.prefix(
        256 - tracked.count))
    try Task.checkCancellation()
    let explicit = Set(try ledger.purchasedTargets(chainId: chain.rawValue))
    state.tokens = Array(
      (state.tokens.filter { !explicit.contains($0) } + added).prefix(256 - explicit.count))
    state.checkedAt = now
    try cache.save(state, chain: chain)
    return ["swept": true, "added": added]
  }
}

extension SwapAssetSweep {
  /// Home reads known targets independently of the daily catalogue scan.
  func ownedRows(ledger: SwapPortfolioStore, holders: [String], now: UInt64) async throws
    -> [[String: Any]]
  {
    let id = Int(chain.rawValue)
    let targets = try ledger.targets(chainId: chain.rawValue)
    guard !targets.isEmpty else { return [] }
    let cache = ledger.discovery
    let known = Set(targets)
    var balances = try cache.balances(chain).filter { known.contains($0.key) }
    var fresh = Set<String>()
    do {
      let observations = try await observe(tokens: targets, holders: holders)
      for (target, obs) in zip(targets, observations) where obs.complete {
        balances[target] = SwapDiscoveryCache.Balance(atoms: obs.atoms, checkedAt: now)
        fresh.insert(target)
      }
    } catch { try Task.checkCancellation() }
    if !fresh.isEmpty { try cache.saveBalances(balances, chain: chain) }
    return targets.compactMap { target in
      let complete = fresh.contains(target)
      let balance = balances[target]?.atoms
      if complete && balance == "0" { return nil }
      return [
        "assetId": "\(id):\(target)", "chainId": id, "token": target,
        "symbol": "Token \(target.suffix(6))",
        "decimals": NSNull(), "observedAtoms": balance ?? "0",
        "balanceAtoms": complete ? (balance ?? "0") as Any : NSNull(),
        "valueUsdcAtoms": NSNull(), "valuationUnavailable": true, "complete": complete,
        "stale": !complete,
        "checkedAt": balances[target]?.checkedAt ?? 0,
      ]
    }
  }
}
