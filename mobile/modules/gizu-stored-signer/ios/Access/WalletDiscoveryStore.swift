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

  static let chains = [1, 4663, 143, 8453, 42161, 43114]
  static let maxCycle = 1_000_000
  static let cyclesPerSession = 3
  static let candidatesPerChain = 8
  var version = 2
  var target = -1
  var scanned = -1
  var offsets = Array(repeating: 0, count: chains.count)
  var findings: [Finding] = []

  mutating func observe(chainOffset: Int, finding: Finding?) {
    if let finding {
      findings.removeAll { $0.chainId == finding.chainId && $0.cycle == finding.cycle &&
        $0.role == finding.role && $0.slot == finding.slot }
      findings.append(finding)
    }
    offsets[chainOffset] += 1
    if offsets.allSatisfy({ $0 == Self.candidatesPerChain }) {
      scanned += 1
      offsets = Array(repeating: 0, count: Self.chains.count)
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
    if catalogueRevision != nil { value["canReviewRestoredPayments"] = true }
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
    var state = try JSONDecoder().decode(WalletDiscoveryState.self, from: clear)
    if state.version == 1 {
      try require(state.offsets.count == 2)
      state.version = 2
      state.scanned = -1
      state.offsets = Array(repeating: 0, count: WalletDiscoveryState.chains.count)
    }
    try require(
      state.version == 2 && (-1...WalletDiscoveryState.maxCycle).contains(state.target)
        && (-1...state.target).contains(state.scanned) && state.offsets.count == WalletDiscoveryState.chains.count
        && state.offsets.allSatisfy { (0...WalletDiscoveryState.candidatesPerChain).contains($0) })
    return state
  }

  func recordFinding(_ finding: WalletDiscoveryState.Finding) throws {
    let current = try storage.load()
    defer { current.close() }
    try require(current.id == walletId && current.journalId == generation && current.verified && current.earnRecoveryRequired)
    guard let cycles = try JSONSerialization.jsonObject(with: Data(current.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    let cycle = cycles.first { $0["cycleIndex"] as? Int == finding.cycle && $0["chainId"] as? Int == finding.chainId }
    let tracked: Bool
    if let slot = finding.slot {
      let distribution = cycle?["distribution"] as? [String: Any]
      let weights = distribution?["weightsBps"] as? [Int]
      tracked = weights?.indices.contains(slot) == true
    } else {
      tracked = cycle != nil && (finding.role == "confidential"
        ? cycle?["privateAccount"] as? String != "shared" : cycle?["distribution"] == nil)
    }
    let high = max(current.discoveryHighWater, finding.cycle)
    let unresolved = current.discoveryRecoveryRequired || !tracked
    if high == current.discoveryHighWater && unresolved == current.discoveryRecoveryRequired { return }
    let updated = try WalletRecord(id: current.id, credential: current.credential, entropy: current.entropy,
      verified: current.verified, journalId: current.journalId, roleRegistry: current.roleRegistry,
      earnChain: current.earnChain, earnRecoveryRequired: current.earnRecoveryRequired,
      earnCycleIndex: current.earnCycleIndex, earnCycles: current.earnCycles,
      discoveryHighWater: high, discoveryRecoveryRequired: unresolved, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try storage.save(updated)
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
