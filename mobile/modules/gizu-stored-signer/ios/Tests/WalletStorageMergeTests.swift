import CryptoKit
import Foundation
import XCTest
@testable import GizuStoredSignerNative

final class WalletStorageMergeTests: WalletTestCase {
  private let aad = Data("io.gizu.storedwallet.v1:wallet:gizu.io:gizu-stored-evm-v1".utf8)

  private func wallet(vault: Bool, catalogue: Int? = nil) throws -> WalletRecord {
    var cycles = "[]"
    if vault {
      let url = try XCTUnwrap(Bundle.module.url(forResource: "vault-cycle-v3", withExtension: "json", subdirectory: "Fixtures"))
      var row = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
      row["walletGeneration"] = id
      row["intentId"] = "earn-v3:\(id):eip155:8453:0x1111111111111111111111111111111111111111:5"
      cycles = String(decoding: try JSONSerialization.data(withJSONObject: [row]), as: UTF8.self)
    }
    return try WalletRecord(id: id, credential: credential(), entropy: Data(repeating: 0, count: 32),
      verified: true, earnChain: vault ? 8453 : 0, earnRecoveryRequired: catalogue != nil,
      earnCycleIndex: vault ? 5 : 0, earnCycles: cycles,
      discoveryHighWater: 17, discoveryRecoveryRequired: true, catalogueRevision: catalogue)
  }

  private func write(_ wallet: WalletRecord, store: WalletStorage, version: Int,
    catalogue: Int?, recovery: Bool = true, includeDiscovery: Bool = true, padding: Int = 0) throws {
    var metadata: [String: Any] = ["version": version, "id": wallet.id, "journalId": wallet.journalId,
      "credential": try JSONSerialization.jsonObject(with: JSONEncoder().encode(wallet.credential)),
      "verified": true, "roleRegistry": wallet.roleRegistry, "earnChain": wallet.earnChain,
      "earnRecoveryRequired": recovery, "earnCycleIndex": wallet.earnCycleIndex, "earnCycles": wallet.earnCycles]
    if let catalogue { metadata["catalogueRevision"] = catalogue }
    if includeDiscovery {
      metadata["discoveryHighWater"] = wallet.discoveryHighWater
      metadata["discoveryRecoveryRequired"] = wallet.discoveryRecoveryRequired
    }
    if padding > 0 { metadata["futureField"] = String(repeating: "x", count: padding) }
    var clear = try JSONSerialization.data(withJSONObject: metadata)
    clear.append(wallet.entropy)
    defer { clear.wipe() }
    try store.files.write("wallet.enc", bytes: WalletEnvelope.encrypt(clear, key: XCTUnwrap(store.keys.existing()), aad: aad))
  }

  private func version(_ store: WalletStorage) throws -> Int {
    var clear = try WalletEnvelope.decrypt(store.files.read("wallet.enc", limit: WalletLimits.vaultWalletRecordBytes),
      key: XCTUnwrap(store.keys.existing()), aad: aad)
    defer { clear.wipe() }
    let metadata = try XCTUnwrap(JSONSerialization.jsonObject(with: clear.dropLast(32)) as? [String: Any])
    return try XCTUnwrap(metadata["version"] as? Int)
  }

  func testBothExistingVersionFourFormsAndCombinedRecordRemainReadable() throws {
    for (hasVault, catalogue) in [(true, nil as Int?), (false, 3), (true, 3)] {
      let original = try wallet(vault: hasVault, catalogue: catalogue)
      defer { original.close() }
      let store = try storage()
      try write(original, store: store, version: 4, catalogue: catalogue, includeDiscovery: hasVault)
      let loaded = try store.load()
      defer { loaded.close() }
      XCTAssertEqual(loaded.hasVaultCycles, hasVault)
      XCTAssertEqual(loaded.catalogueRevision, catalogue)
      XCTAssertEqual(loaded.earnCycles, original.earnCycles)
      XCTAssertEqual(loaded.discoveryHighWater, hasVault ? 17 : -1)
      XCTAssertEqual(loaded.discoveryRecoveryRequired, hasVault)
      try store.save(loaded)
      XCTAssertEqual(try version(store), 4)
      if catalogue != nil { XCTAssertThrowsError(try store.requireReconciledCatalogue()) }
      else { XCTAssertNoThrow(try store.requireReconciledCatalogue()) }
    }
  }

  func testCatalogueBarrierSurvivesRegistryChainAndDiscoveryUpdates() throws {
    let original = try wallet(vault: false, catalogue: 3)
    defer { original.close() }
    let store = try storage()
    try store.create(original)
    XCTAssertEqual(try version(store), 4)
    try store.persistRegistry(#"{"version":1,"nextRecipient":8}"#, expectedId: id)
    var current = try store.load()
    XCTAssertEqual(current.catalogueRevision, 3)
    try store.bindEarnChain(current, chain: 1)
    current.close()
    current = try store.load()
    XCTAssertEqual(current.catalogueRevision, 3)
    let discovery = WalletDiscoveryStore(storage: store, record: current)
    current.close()
    try discovery.recordFinding(.init(chainId: 1, cycle: 18, role: "invest", slot: nil, assets: []))
    let updated = try store.load()
    defer { updated.close() }
    XCTAssertEqual(updated.catalogueRevision, 3)
    XCTAssertEqual(updated.discoveryHighWater, 18)
    XCTAssertTrue(updated.discoveryRecoveryRequired)
    XCTAssertThrowsError(try store.requireReconciledCatalogue())
  }

  func testInvalidVersionMarkersAndCatalogueGatesReject() throws {
    for (version, hasVault, catalogue, recovery) in [
      (3, false, 3 as Int?, true), (3, true, nil, true), (4, false, nil, true),
      (4, true, 0, true), (4, true, -1, true), (4, true, 3, false), (5, true, 3, true),
    ] {
      let original = try wallet(vault: hasVault)
      defer { original.close() }
      let store = try storage()
      try write(original, store: store, version: version, catalogue: catalogue, recovery: recovery)
      XCTAssertThrowsError(try store.load(), "Invalid version/marker/recovery combination: \(version), \(String(describing: catalogue)), \(recovery)")
    }
  }

  func testVaultRestoreKeepsDiscoveryAndImmutableVaultMetadata() throws {
    let original = try wallet(vault: true)
    defer { original.close() }
    let store = try storage()
    try store.restore(original)
    let restored = try store.load()
    defer { restored.close() }
    XCTAssertNotEqual(restored.journalId, original.journalId)
    XCTAssertEqual(restored.earnCycles, original.earnCycles)
    XCTAssertEqual(restored.discoveryHighWater, 17)
    XCTAssertTrue(restored.discoveryRecoveryRequired)
    XCTAssertTrue(restored.earnRecoveryRequired)
    XCTAssertTrue(restored.hasVaultCycles)
    XCTAssertEqual(try version(store), 4)
  }

  func testLegacyCatalogueWalletRetainsSmallRecordBound() throws {
    let original = try wallet(vault: false, catalogue: 3)
    defer { original.close() }
    let store = try storage()
    try write(original, store: store, version: 4, catalogue: 3, padding: 9000)
    XCTAssertThrowsError(try store.load())
  }

  func testCatalogueFileAllowanceDoesNotWidenUnrelatedFiles() throws {
    let store = try storage()
    let bytes = Data(repeating: 7, count: 4 * 1024 * 1024 + 1)
    try store.files.write("gizu-catalogue-test.enc", bytes: bytes)
    XCTAssertEqual(try store.files.read("gizu-catalogue-test.enc", limit: WalletCatalogue.maxSize + 36), bytes)
    XCTAssertThrowsError(try store.files.write("unrelated.enc", bytes: bytes))
    XCTAssertThrowsError(try store.files.write("wallet.enc", bytes: Data(repeating: 0, count: WalletLimits.vaultWalletRecordBytes + 1)))
  }
}
