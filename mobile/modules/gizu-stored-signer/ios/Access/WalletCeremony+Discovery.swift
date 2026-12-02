import Foundation

internal struct WalletDiscoveryState: Codable {
  struct Finding: Codable {
    let chainId: Int
    let cycle: Int
    let role: String
    let slot: Int?
    let assets: [String]

    var summary: [String: Any] {
      var result: [String: Any] = [
        "chainId": chainId, "cycle": cycle, "role": role, "assets": assets,
      ]
      if let slot { result["slot"] = slot }
      return result
    }
  }

  static let chains = [1, 4663]
  static let maxCycle = 1_000_000
  static let cyclesPerSession = 3
  static let candidatesPerChain = 8
  var version = 1
  var target = -1
  var scanned = -1
  var offsets = [0, 0]
  var findings: [Finding] = []

  mutating func observe(chainOffset: Int, finding: Finding?) {
    if let finding { findings.append(finding) }
    offsets[chainOffset] += 1
    if offsets.allSatisfy({ $0 == Self.candidatesPerChain }) {
      scanned += 1
      offsets = [0, 0]
    }
  }

  var checkedCount: Int {
    (scanned + 1) * Self.chains.count * Self.candidatesPerChain + offsets.reduce(0, +)
  }

  func status(
    recoveryRequired: Bool, running: Bool = false, providerUnavailable: Bool = false,
    catalogueRevision: Int? = nil
  ) -> [String: Any] {
    let paused = scanned < target
    var value: [String: Any] = [
      "version": 1, "revision": 0, "synced": false,
      "phase": running ? "discovering" : paused ? "paused" : target < 0 ? "idle" : "ready",
      "scannedThroughCycle": scanned, "scanTargetCycle": target,
      "scannedCandidates": checkedCount,
      "discoveredWallets": findings.count,
      "findings": findings.suffix(50).reversed().map(\.summary),
      "recoveryRequired": recoveryRequired,
    ]
    #if GIZU_IOS_CATALOGUE_RESTORE
    if catalogueRevision != nil { value["canReviewRestoredPayments"] = true }
    #endif
    if paused && !running {
      value["messageCode"] = providerUnavailable ? "scanUnavailable" : "scanIncomplete"
    }
    return value
  }
}

internal struct WalletDiscoveryStore {
  let storage: WalletStorage
  let walletId: String
  let generation: String
  private var name: String { "gizu-discovery-\(generation).enc" }
  private var aad: Data { Data("gizu-wallet-discovery:v1:\(walletId):\(generation)".utf8) }

  init(storage: WalletStorage, record: WalletRecord) {
    self.storage = storage
    walletId = record.id
    generation = record.journalId
  }

  func load() throws -> WalletDiscoveryState {
    guard try storage.files.exists(name) else { return WalletDiscoveryState() }
    guard let key = try storage.keys.existing() else { throw WalletFailure.unavailable }
    var clear = try WalletEnvelope.decrypt(storage.files.read(name), key: key, aad: aad)
    defer { clear.wipe() }
    let state = try JSONDecoder().decode(WalletDiscoveryState.self, from: clear)
    try require(
      state.version == 1 && (-1...WalletDiscoveryState.maxCycle).contains(state.target)
        && (-1...state.target).contains(state.scanned) && state.offsets.count == 2
        && state.offsets.allSatisfy { (0...WalletDiscoveryState.candidatesPerChain).contains($0) })
    return state
  }

  func save(_ state: WalletDiscoveryState) throws {
    let record = try storage.load()
    defer { record.close() }
    try require(
      record.id == walletId && record.journalId == generation
        && record.verified && record.earnRecoveryRequired)
    guard let key = try storage.keys.existing() else { throw WalletFailure.unavailable }
    var clear = try JSONEncoder().encode(state)
    defer { clear.wipe() }
    try storage.files.write(name, bytes: WalletEnvelope.encrypt(clear, key: key, aad: aad))
  }
}

private struct WalletDiscoveryCandidate: Decodable {
  let role: String
  let slot: Int?
  let address: String
}

@available(iOS 18.0, *)
extension WalletCeremony {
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
      "Check Ethereum and Robinhood deposit cycles through \(stop). Network providers receive the addresses checked. This scan cannot move funds.",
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
              candidate, chain: chain, cycle: cycle, journal: journal)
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
    _ candidate: WalletDiscoveryCandidate, chain: Int, cycle: Int, journal: WalletDiscoveryStore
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
    let rpc = BudgetedPortfolioRPC(
      upstream: NativeMainnetPortfolioRPC(
        network: ethereum ? .ethereum : .robinhood))
    let block = ethereum ? "finalized" : "latest"
    let tokens =
      ethereum
      ? [
        ("USDC", EarnValues.usdc), ("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"),
        ("Vault shares", EarnValues.vault),
      ]
      : [
        ("USDG", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"),
        ("Vault shares", "0xBeEff033F34C046626B8D0A041844C5d1A5409dd"),
      ]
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
    let values = try await rpc.calls(calls)
    try require(
      values.count == calls.count && values[0] as? String == "0x" + String(chain, radix: 16))
    guard let native = values[1] as? String else { throw WalletFailure.invalid }
    var found = try earnQuantityValue(value: native) == "0" ? [] : ["ETH"]
    for (index, token) in tokens.enumerated() {
      guard let value = values[index + 2] as? String else { throw WalletFailure.invalid }
      if try decodePortfolioBalance(value: value) != "0" { found.append(token.0) }
    }
    return found
  }
}
