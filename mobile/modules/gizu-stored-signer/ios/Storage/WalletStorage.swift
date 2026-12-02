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
    var clear = try WalletEnvelope.decrypt(
      files.read("wallet.enc", limit: WalletLimits.walletRecordBytes), key: key, aad: aad)
    defer { clear.wipe() }
    // Public metadata is JSON; entropy is a fixed binary suffix, never a JSON string.
    try require(clear.count > 32)
    let metadata = try JSONDecoder().decode(Metadata.self, from: clear.dropLast(32))
    try require([1, 2, 3, 4].contains(metadata.version))
    try require((metadata.version == 4) == (metadata.catalogueRevision != nil))
    if let revision = metadata.catalogueRevision { try require(revision > 0 && metadata.earnRecoveryRequired) }
    return try WalletRecord(
      id: metadata.id, credential: metadata.credential, entropy: Data(clear.suffix(32)),
      verified: metadata.verified, journalId: metadata.journalId, roleRegistry: metadata.roleRegistry,
      earnChain: metadata.earnChain, earnRecoveryRequired: metadata.earnRecoveryRequired,
      earnCycleIndex: metadata.earnCycleIndex, earnCycles: metadata.earnCycles, catalogueRevision: metadata.catalogueRevision)
  }

  func save(_ record: WalletRecord, allowKeyCreation: Bool = false) throws {
    var clear = try JSONEncoder().encode(
      Metadata(
        version: record.catalogueRevision == nil ? 3 : 4, id: record.id, journalId: record.journalId, credential: record.credential,
        verified: record.verified, roleRegistry: record.roleRegistry, earnChain: record.earnChain,
        earnRecoveryRequired: record.earnRecoveryRequired, earnCycleIndex: record.earnCycleIndex,
        earnCycles: record.earnCycles, catalogueRevision: record.catalogueRevision))
    clear.append(record.entropy)
    defer { clear.wipe() }
    try require(clear.count + 32 <= WalletLimits.walletRecordBytes)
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
        && committed.earnCycleIndex == record.earnCycleIndex && committed.earnCycles == record.earnCycles)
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
      earnCycles: cycles?.json ?? record.earnCycles, catalogueRevision: catalogue?.revision)
    defer { restored.close() }
    if let catalogue {
      // Publish the new wallet generation only after retaining all authenticated history.
      let key = try keys.existing() ?? keys.create()
      let aad = Data("gizu-catalogue:v1:\(record.id):\(generation)".utf8)
      var clear = withUnsafeBytes(of: UInt32(catalogue.revision).bigEndian) { Data($0) }
      clear.append(catalogue.snapshot)
      defer { clear.wipe() }
      try files.write("gizu-catalogue-\(generation).enc",
        bytes: WalletEnvelope.encrypt(clear, key: key, aad: aad))
    }
    try save(restored, allowKeyCreation: true)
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
      earnCycleIndex: current.earnCycleIndex, earnCycles: current.earnCycles, catalogueRevision: current.catalogueRevision)
    defer { updated.close() }
    try save(updated)
  }

  func bindEarnChain(_ expected: WalletRecord, chain: Int) throws {
    try require([1, 4663].contains(chain))
    let current = try load()
    defer { current.close() }
    try require(current.verified && expected.verified && current.id == expected.id
      && current.journalId == expected.journalId && current.entropy == expected.entropy)
    try require(current.earnChain == 0 || current.earnChain == chain || current.earnRecoveryRequired)
    if current.earnChain == chain { return }
    var cycles = current.earnCycles
    if current.earnChain == 0 && !current.earnRecoveryRequired && cycles == "[]" {
      let profile = chain == 1 ? "ethereum-usdc" : "robinhood-usdg"
      let rows: [[String: Any]] = [["cycleIndex": 0, "chainId": chain,
        "privateAccount": "shared", "intentId": "earn-v1:\(current.id.lowercased()):\(profile)"]]
      cycles = String(decoding: try JSONSerialization.data(withJSONObject: rows), as: UTF8.self)
    }
    let updated = try WalletRecord(
      id: current.id, credential: current.credential, entropy: Data(current.entropy),
      verified: true, journalId: current.journalId, roleRegistry: current.roleRegistry,
      earnChain: chain, earnRecoveryRequired: current.earnRecoveryRequired,
      earnCycleIndex: current.earnCycleIndex, earnCycles: cycles, catalogueRevision: current.catalogueRevision)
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
    let earnCycles: String

    init(version: Int, id: String, journalId: String, credential: StoredCredential, verified: Bool,
      roleRegistry: String, earnChain: Int, earnRecoveryRequired: Bool, earnCycleIndex: Int,
      earnCycles: String, catalogueRevision: Int?) {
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
      self.earnCycles = earnCycles
    }

    private enum CodingKeys: String, CodingKey {
      case version, id, journalId, credential, verified, roleRegistry, earnChain
      case earnRecoveryRequired, earnCycleIndex, earnCycles, catalogueRevision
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
      earnCycles = try values.decodeIfPresent(String.self, forKey: .earnCycles) ?? "[]"
    }
  }
}
