import CryptoKit
import Foundation

internal final class WalletStorage {
  let files: WalletFiles
  let keys: WalletKeyStore
  private let aad = Data("io.gizu.storedwallet.v1:wallet:gizu.io:gizu-stored-evm-v1".utf8)
  init(files: WalletFiles, keys: WalletKeyStore = DeviceWalletKey()) {
    self.files = files
    self.keys = keys
  }

  func exists() throws -> Bool { try files.exists("wallet.enc") }
  func state() -> String {
    do {
      if try !exists() { return "absent" }
      let record = try load()
      defer { record.close() }
      return record.verified ? "ready" : "backupRequired"
    } catch { return "recoveryRequired" }
  }

  func load() throws -> WalletRecord {
    guard let key = try keys.existing() else { throw WalletFailure.unavailable }
    let encrypted = try files.read("wallet.enc", limit: WalletLimits.vaultWalletRecordBytes)
    var clear = try WalletEnvelope.decrypt(encrypted, key: key, aad: aad)
    defer { clear.wipe() }
    // Public metadata is JSON; entropy is a fixed binary suffix, never a JSON string.
    try require(clear.count > 32)
    let metadata = try JSONDecoder().decode(Metadata.self, from: clear.dropLast(32))
    try require([1, 2, 3, 4].contains(metadata.version))
    if let revision = metadata.catalogueRevision { try require(revision > 0 && metadata.earnRecoveryRequired) }
    let wallet = try WalletRecord(
      id: metadata.id, credential: metadata.credential, entropy: Data(clear.suffix(32)),
      verified: metadata.verified, journalId: metadata.journalId, roleRegistry: metadata.roleRegistry,
      earnChain: metadata.earnChain, earnRecoveryRequired: metadata.earnRecoveryRequired,
      earnCycleIndex: metadata.earnCycleIndex, earnCycles: metadata.earnCycles, discoveryHighWater: metadata.discoveryHighWater, discoveryRecoveryRequired: metadata.discoveryRecoveryRequired, catalogueRevision: metadata.catalogueRevision)
    // Both branches introduced v4: vault metadata and staged catalogue recovery
    // have independent markers. Accept either (or both), retaining legacy limits.
    try require((metadata.version == 4) == (wallet.hasVaultCycles || wallet.catalogueRevision != nil))
    try require(wallet.hasVaultCycles || encrypted.count <= WalletLimits.walletRecordBytes)
    return wallet
  }

  func save(_ record: WalletRecord, allowKeyCreation: Bool = false) throws {
    var clear = try JSONEncoder().encode(
      Metadata(
        version: record.hasVaultCycles || record.catalogueRevision != nil ? 4 : 3, id: record.id, journalId: record.journalId, credential: record.credential,
        verified: record.verified, roleRegistry: record.roleRegistry, earnChain: record.earnChain,
        earnRecoveryRequired: record.earnRecoveryRequired, earnCycleIndex: record.earnCycleIndex,
        earnCycles: record.earnCycles, discoveryHighWater: record.discoveryHighWater, discoveryRecoveryRequired: record.discoveryRecoveryRequired, catalogueRevision: record.catalogueRevision))
    clear.append(record.entropy)
    defer { clear.wipe() }
    let limit = record.hasVaultCycles ? WalletLimits.vaultWalletRecordBytes : WalletLimits.walletRecordBytes
    try require(clear.count + 32 <= limit)
    let key: SymmetricKey
    if let existing = try keys.existing() {
      key = existing
    } else if allowKeyCreation {
      key = try keys.create()
    } else {
      throw WalletFailure.unavailable
    }

    try files.write("wallet.enc", bytes: WalletEnvelope.encrypt(clear, key: key, aad: aad))
    let committed = try load()
    defer { committed.close() }
    try require(
      committed.id == record.id && committed.entropy == record.entropy
        && committed.catalogueRevision == record.catalogueRevision && committed.verified == record.verified && committed.roleRegistry == record.roleRegistry
        && committed.earnChain == record.earnChain
        && committed.earnRecoveryRequired == record.earnRecoveryRequired
        && committed.earnCycleIndex == record.earnCycleIndex && committed.earnCycles == record.earnCycles
        && committed.discoveryHighWater == record.discoveryHighWater
        && committed.discoveryRecoveryRequired == record.discoveryRecoveryRequired)
  }

  func create(_ record: WalletRecord) throws {
    try require(!exists())
    try save(record, allowKeyCreation: true)
  }

  func restore(_ record: WalletRecord, catalogue: WalletCatalogue.Archive? = nil) throws {
    try require(["absent", "recoveryRequired"].contains(state()))
    // Reuse an accessible storage key, or create one if lost. Never replace a healthy wallet.
    let generation = UUID().uuidString
    var registry = record.roleRegistry
    if let catalogue, try registryNext(catalogue.metadata.roleRegistry) > registryNext(registry) {
      registry = catalogue.metadata.roleRegistry
    }
    let cycles = try catalogue?.mergeCycles(with: record)
    let restored = try WalletRecord(
      id: record.id, credential: record.credential, entropy: record.entropy, verified: true,
      journalId: generation, roleRegistry: registry, earnChain: cycles?.chain ?? record.earnChain,
      earnRecoveryRequired: true, earnCycleIndex: cycles?.index ?? record.earnCycleIndex,
      earnCycles: cycles?.json ?? record.earnCycles, discoveryHighWater: record.discoveryHighWater,
      discoveryRecoveryRequired: record.discoveryRecoveryRequired, catalogueRevision: catalogue?.revision)
    defer { restored.close() }
    if let catalogue {
      // Publish the new wallet generation only after retaining all authenticated history.
      let key = try keys.existing() ?? keys.create()
      let aad = Data("gizu-catalogue:v1:\(record.id):\(generation)".utf8)
      var clear = withUnsafeBytes(of: UInt32(catalogue.revision).bigEndian) { Data($0) }
      clear.append(try catalogue.retainedSnapshot())
      defer { clear.wipe() }
      try files.write("gizu-catalogue-\(generation).enc",
        bytes: WalletEnvelope.encrypt(clear, key: key, aad: aad))
    }
    try save(restored, allowKeyCreation: true)
  }

  func retainedCatalogueSnapshot(_ record: WalletRecord) throws -> WalletCatalogue.Snapshot? {
    guard let revision = record.catalogueRevision else { return nil }
    guard let key = try keys.existing() else { throw WalletFailure.unavailable }
    let aad = Data("gizu-catalogue:v1:\(record.id):\(record.journalId)".utf8)
    var clear = try WalletEnvelope.decrypt(
      files.read("gizu-catalogue-\(record.journalId).enc", limit: WalletCatalogue.maxSize + 36), key: key, aad: aad)
    defer { clear.wipe() }
    let prefix = withUnsafeBytes(of: UInt32(revision).bigEndian) { Data($0) }
    try require(clear.starts(with: prefix))
    return try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: clear.dropFirst(4))
  }

  func recoveredSwapPhase(_ record: WalletRecord) throws -> String? {
    guard let snapshot = try retainedCatalogueSnapshot(record) else { return nil }
    let swaps = snapshot.history.filter { $0.domain == "gizu-swap" }
    guard !swaps.isEmpty else { return nil }
    guard swaps.count == 1, let row = swaps.first, let generation = row.generation,
      let phase = try? StoredSwapFile.cataloguePhase(swapObject(row.data), walletId: record.id, generation: generation)
    else { return "PROGRESS_UNAVAILABLE" }
    return phase
  }

  func requireReconciledCatalogue() throws {
    let record = try load()
    defer { record.close() }
    try require(record.catalogueRevision == nil)
  }

  func persistRegistry(_ registry: String, expectedId: String) throws {
    try requireRoleRegistry(registry)
    let current = try load()
    defer { current.close() }
    try require(current.id == expectedId)
    let next = try registryNext(registry)
    try require(next >= registryNext(current.roleRegistry))
    let updated = try WalletRecord(
      id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: current.verified, journalId: current.journalId, roleRegistry: registry,
      earnChain: current.earnChain, earnRecoveryRequired: current.earnRecoveryRequired,
      earnCycleIndex: current.earnCycleIndex, earnCycles: current.earnCycles, discoveryHighWater: current.discoveryHighWater, discoveryRecoveryRequired: current.discoveryRecoveryRequired, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
  }

  private static let vaultAllocationLock = NSLock()

  /// Runs inside the native wallet ceremony. Commit catalogue and selected cycle together.
  func reserveEarnVaultCycle(_ expected: WalletRecord, registry: String, vaultRef: String,
    draftId: String, grossAtoms: String) throws -> String {
    Self.vaultAllocationLock.lock()
    defer { Self.vaultAllocationLock.unlock() }
    let current = try load()
    defer { current.close() }
    try require(current.verified && current.id == expected.id && current.journalId == expected.journalId
      && current.entropy == expected.entropy && !current.earnRecoveryRequired && !current.discoveryRecoveryRequired)
    guard var history = try JSONSerialization.jsonObject(with: Data(current.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    if history.isEmpty && current.earnChain != 0 {
      try require([1, 4663].contains(current.earnChain))
      let profile = current.earnChain == 1 ? "ethereum-usdc" : "robinhood-usdg"
      history.append(["cycleIndex": 0, "chainId": current.earnChain,
        "intentId": "earn-v1:\(current.id.lowercased()):\(profile)"])
    }
    let encoded = try prepareEarnVaultCycle(registryJson: registry, refJson: vaultRef,
      historyJson: String(decoding: JSONSerialization.data(withJSONObject: history), as: UTF8.self),
      selectedCycle: UInt32(current.earnCycleIndex), discoveryHighWater: Int32(current.discoveryHighWater),
      generation: current.journalId, draftId: draftId, grossAtoms: grossAtoms, random: randomBytes())
    guard let row = try JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any],
      let cycle = row["cycleIndex"] as? Int, let chain = row["chainId"] as? Int else { throw WalletFailure.invalid }
    if !history.contains(where: { $0["cycleIndex"] as? Int == cycle }) { history.append(row) }
    let updated = try WalletRecord(id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: true, journalId: current.journalId, roleRegistry: current.roleRegistry, earnChain: chain,
      earnCycleIndex: cycle, earnCycles: String(decoding: JSONSerialization.data(withJSONObject: history), as: UTF8.self),
      discoveryHighWater: current.discoveryHighWater, discoveryRecoveryRequired: current.discoveryRecoveryRequired, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
    return encoded
  }

  func saveRobinhoodAllocation(_ expected: WalletRecord, plan: RobinhoodAllocation) throws {
    Self.vaultAllocationLock.lock()
    defer { Self.vaultAllocationLock.unlock() }
    let current = try load()
    defer { current.close() }
    try require(current.id == expected.id && current.journalId == current.id && expected.journalId == current.journalId && expected.entropy == current.entropy && current.id == plan.walletId &&
      current.verified && !current.discoveryRecoveryRequired && !current.earnRecoveryRequired)
    if let saved = try RobinhoodAllocation.saved(current) {
      try require(saved == plan)
      return
    }
    guard var rows = try JSONSerialization.jsonObject(with: Data(current.earnCycles.utf8)) as? [[String:Any]]
    else { throw WalletFailure.invalid }
    let greatest = max(current.discoveryHighWater, current.earnCycleIndex, rows.compactMap { $0["cycleIndex"] as? Int }.max() ?? 0)
    try require(plan.cycle == greatest + 1)
    if rows.isEmpty && current.earnChain != 0 {
      let profile = current.earnChain == 1 ? "ethereum-usdc" : "robinhood-usdg"
      rows.append(["cycleIndex": current.earnCycleIndex, "chainId": current.earnChain,
        "intentId": storedEarnIntentIdentity(walletId: current.id, profile: profile, cycleIndex: current.earnCycleIndex).id])
    }
    rows.append(plan.row)
    try saveRobinhoodCycles(current,rows:rows)
  }

  func finishRobinhoodAllocation(_ expected: WalletRecord, plan: RobinhoodAllocation) throws {
    Self.vaultAllocationLock.lock()
    defer { Self.vaultAllocationLock.unlock() }
    let current = try load()
    defer { current.close() }
    try require(current.verified && current.id == expected.id && current.id == current.journalId &&
      current.journalId == expected.journalId && !current.discoveryRecoveryRequired && !current.earnRecoveryRequired)
    guard try RobinhoodAllocation.saved(current) == plan,
      let row = try EarnFlowJournal(store:self,record:current).privateFunding(forCycle:plan.cycle),
      row.id == plan.id, row.distribution == plan.weights, row.complete, row.depositSlot == row.legs.count,
      var rows = try JSONSerialization.jsonObject(with:Data(current.earnCycles.utf8)) as? [[String:Any]],
      let i = rows.firstIndex(where: { $0["depositJourneyId"] as? String == plan.id }) else { throw WalletFailure.invalid }
    rows[i]["depositFinished"] = true
    try saveRobinhoodCycles(current,rows:rows)
  }

  private func saveRobinhoodCycles(_ current: WalletRecord, rows:[[String:Any]]) throws {
    // Keep the selected intent: other Earn operations may still reference it.
    let updated = try WalletRecord(id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: true, journalId: current.journalId, roleRegistry: current.roleRegistry, earnChain: current.earnChain,
      earnCycleIndex: current.earnCycleIndex, earnCycles: String(decoding: JSONSerialization.data(withJSONObject: rows), as: UTF8.self),
      discoveryHighWater: current.discoveryHighWater, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
  }

  /// Freeze the per-wallet gas suballocation before preparing any payout. A retry
  /// may read the same value; it cannot change the original distribution or reserve.
  func freezeEarnGasReserve(_ expected: WalletRecord, intentId: String, gasReserveJson: String) throws -> String {
    Self.vaultAllocationLock.lock()
    defer { Self.vaultAllocationLock.unlock() }
    let current = try load()
    defer { current.close() }
    try require(current.verified && expected.verified && current.id == expected.id &&
      current.journalId == expected.journalId && current.entropy == expected.entropy &&
      !current.earnRecoveryRequired && !current.discoveryRecoveryRequired)
    try require(gasReserveJson.utf8.count <= 2048)
    guard let reserve = try JSONSerialization.jsonObject(with: Data(gasReserveJson.utf8)) as? [String:Any],
      var history = try JSONSerialization.jsonObject(with: Data(current.earnCycles.utf8)) as? [[String:Any]],
      let index = history.firstIndex(where: { $0["intentId"] as? String == intentId })
    else { throw WalletFailure.invalid }
    var row = history[index]
    try require(row["earnContractVersion"] as? Int == 3 && row["walletGeneration"] as? String == current.journalId)
    if let frozen = row["gasReserve"] as? [String:Any] {
      try require(NSDictionary(dictionary: frozen).isEqual(to: reserve))
    } else {
      try require(row["depositFinished"] as? Bool == false && row["depositAbandoned"] as? Bool != true)
      row["gasReserve"] = reserve
    }
    let encoded = String(decoding: try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]), as: UTF8.self)
    try validateSavedEarnVault(rowJson: encoded)
    history[index] = row
    let updated = try WalletRecord(id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: current.verified, journalId: current.journalId, roleRegistry: current.roleRegistry, earnChain: current.earnChain,
      earnRecoveryRequired: current.earnRecoveryRequired, earnCycleIndex: current.earnCycleIndex,
      earnCycles: String(decoding: try JSONSerialization.data(withJSONObject: history, options: [.sortedKeys]), as: UTF8.self),
      discoveryHighWater: current.discoveryHighWater, discoveryRecoveryRequired: current.discoveryRecoveryRequired, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
    return encoded
  }

  func bindEarnChain(_ expected: WalletRecord, chain: Int) throws {
    try require([1, 4663].contains(chain))
    let current = try load()
    defer { current.close() }
    try require(current.verified && expected.verified && current.id == expected.id
      && current.journalId == expected.journalId && current.entropy == expected.entropy)
    try require(!current.selectedVaultCycle)
    try require(current.earnChain == 0 || current.earnChain == chain || current.earnRecoveryRequired)
    if current.earnChain == chain { return }
    var cycles = current.earnCycles
    if current.earnChain == 0 && !current.earnRecoveryRequired {
      let profile = chain == 1 ? "ethereum-usdc" : "robinhood-usdg"
      guard var rows = try JSONSerialization.jsonObject(with:Data(cycles.utf8)) as? [[String:Any]],
        !rows.contains(where: { $0["cycleIndex"] as? Int == current.earnCycleIndex }) else { throw WalletFailure.invalid }
      rows.append(["cycleIndex": current.earnCycleIndex, "chainId": chain, "privateAccount": "shared",
        "intentId": storedEarnIntentIdentity(walletId:current.id,profile:profile,cycleIndex:current.earnCycleIndex).id])
      cycles = String(decoding: try JSONSerialization.data(withJSONObject: rows), as: UTF8.self)
    }
    let updated = try WalletRecord(
      id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: true, journalId: current.journalId, roleRegistry: current.roleRegistry,
      earnChain: chain, earnRecoveryRequired: current.earnRecoveryRequired,
      earnCycleIndex: current.earnCycleIndex, earnCycles: cycles, discoveryHighWater: current.discoveryHighWater, discoveryRecoveryRequired: current.discoveryRecoveryRequired, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
  }

  private struct Metadata: Codable {
    let version: Int
    let id: String
    let journalId: String
    let credential: StoredCredential
    let catalogueRevision: Int?
    let verified: Bool
    let roleRegistry: String
    let earnChain: Int
    let earnRecoveryRequired: Bool
    let earnCycleIndex: Int
    let discoveryHighWater: Int
    let discoveryRecoveryRequired: Bool
    let earnCycles: String

    init(version: Int, id: String, journalId: String, credential: StoredCredential, verified: Bool,
      roleRegistry: String, earnChain: Int, earnRecoveryRequired: Bool, earnCycleIndex: Int,
      earnCycles: String, discoveryHighWater: Int, discoveryRecoveryRequired: Bool, catalogueRevision: Int?) {
      self.catalogueRevision = catalogueRevision
      self.version = version
      self.id = id
      self.journalId = journalId
      self.credential = credential
      self.verified = verified
      self.roleRegistry = roleRegistry
      self.earnChain = earnChain
      self.earnRecoveryRequired = earnRecoveryRequired
      self.earnCycleIndex = earnCycleIndex
      self.discoveryHighWater = discoveryHighWater
      self.discoveryRecoveryRequired = discoveryRecoveryRequired
      self.earnCycles = earnCycles
    }

    private enum CodingKeys: String, CodingKey {
      case version, id, journalId, credential, verified, roleRegistry, earnChain
      case earnRecoveryRequired, earnCycleIndex, earnCycles, discoveryHighWater, discoveryRecoveryRequired, catalogueRevision
    }

    init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      version = try values.decode(Int.self, forKey: .version)
      catalogueRevision = try values.decodeIfPresent(Int.self, forKey: .catalogueRevision)
      id = try values.decode(String.self, forKey: .id)
      journalId = try values.decode(String.self, forKey: .journalId)
      credential = try values.decode(StoredCredential.self, forKey: .credential)
      verified = try values.decode(Bool.self, forKey: .verified)
      roleRegistry = try values.decodeIfPresent(String.self, forKey: .roleRegistry) ?? #"{"version":1,"nextRecipient":3}"#
      earnChain = try values.decodeIfPresent(Int.self, forKey: .earnChain) ?? 0
      earnRecoveryRequired = try values.decodeIfPresent(Bool.self, forKey: .earnRecoveryRequired) ?? false
      earnCycleIndex = try values.decodeIfPresent(Int.self, forKey: .earnCycleIndex) ?? 0
      discoveryHighWater = try values.decodeIfPresent(Int.self, forKey: .discoveryHighWater) ?? -1
      discoveryRecoveryRequired = try values.decodeIfPresent(Bool.self, forKey: .discoveryRecoveryRequired) ?? false
      earnCycles = try values.decodeIfPresent(String.self, forKey: .earnCycles) ?? "[]"
    }
  }
}

internal struct RobinhoodAllocation: Equatable {
  let walletId: String
  let budget: String
  let cycle: Int
  let weights: [Int]
  let id: String

  init(walletId: String, budget: String, cycle: Int, weights: [Int], id: String = "deposit_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()) throws {
    try require((1...1_000_000).contains(cycle) && (1...5).contains(weights.count))
    _ = try earnDistributionAllocations(distribution: EarnFlowHost.encode(["version":1, "weightsBps":weights]),
      creditedAtoms: budget, splitOffsetAtoms: "0")
    self.walletId = walletId
    self.budget = budget
    self.cycle = cycle
    self.weights = weights
    self.id = id
  }

  var row: [String:Any] {
    ["cycleIndex":cycle, "chainId":4663, "privateAccount":"shared", "investmentSlot":0,
      "intentId":storedEarnIntentIdentity(walletId:walletId,profile:"robinhood-usdg",cycleIndex:cycle).id,
      "distributionBudgetAtoms":budget, "distribution":["version":1,"weightsBps":weights] as [String:Any],
      "depositFinished":false, "depositJourneyId":id]
  }

  func summary(_ wallet: WalletRecord) throws -> [String:Any] {
    let amounts = try earnDistributionAllocations(distribution: EarnFlowHost.encode(["version":1,"weightsBps":weights]),
      creditedAtoms:budget, splitOffsetAtoms:"0")
    let owners = try deriveEarnDistributionAddresses(entropy:wallet.entropy, chainId:4663, cycleIndex:UInt32(cycle), count:UInt32(weights.count))
    return ["planId":id,"budget":budget,"wallets":zip(owners,amounts).map { ["address":$0.0,"amount":$0.1] }]
  }

  static func saved(_ wallet: WalletRecord) throws -> Self? {
    guard let rows = try JSONSerialization.jsonObject(with:Data(wallet.earnCycles.utf8)) as? [[String:Any]]
    else { throw WalletFailure.invalid }
    let open = rows.filter { $0["chainId"] as? Int == 4663 && $0["vaultRef"] == nil && $0["depositJourneyId"] != nil &&
      $0["depositFinished"] as? Bool == false && $0["depositAbandoned"] as? Bool != true }
    guard let row = open.first else { return nil }
    guard open.count == 1, let distribution = row["distribution"] as? [String:Any],
      let weights = distribution["weightsBps"] as? [Int], let budget = row["distributionBudgetAtoms"] as? String,
      let cycle = row["cycleIndex"] as? Int, let id = row["depositJourneyId"] as? String else { throw WalletFailure.invalid }
    return try Self(walletId:wallet.id,budget:budget,cycle:cycle,weights:weights,id:id)
  }
}
