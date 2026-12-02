import Foundation
import XCTest

@testable import GizuStoredSignerNative

final class WalletDiscoveryTests: WalletTestCase {
  func testRestoredPaymentReviewSurvivesSixChainDiscoveryWithoutUnlockingSpending() throws {
    let storage = try storage()
    let restored = try WalletRecord(id: id, credential: credential(), entropy: Data(repeating: 0, count: 32),
      verified: true, earnRecoveryRequired: true, catalogueRevision: 3)
    defer { restored.close() }
    try storage.create(restored)
    let journal = WalletDiscoveryStore(storage: storage, record: restored)
    var state = try journal.load()
    state.target = 0
    XCTAssertEqual(state.status(recoveryRequired: true, catalogueRevision: 3)["canReviewRestoredPayments"] as? Bool, true)
    for chain in WalletDiscoveryState.chains.indices {
      for _ in 0..<WalletDiscoveryState.candidatesPerChain { state.observe(chainOffset: chain, finding: nil) }
    }
    try journal.save(state)
    let resumed = try journal.load()
    let status = resumed.status(recoveryRequired: true, catalogueRevision: 3)
    XCTAssertEqual(status["phase"] as? String, "ready")
    XCTAssertEqual(status["scannedThroughCycle"] as? Int, 0)
    XCTAssertEqual(status["scannedCandidates"] as? Int, 48)
    XCTAssertEqual(status["canReviewRestoredPayments"] as? Bool, true)
    XCTAssertEqual(status["recoveryRequired"] as? Bool, true)
    XCTAssertNil(resumed.status(recoveryRequired: true)["canReviewRestoredPayments"])
    XCTAssertThrowsError(try storage.requireReconciledCatalogue())
  }

  func testCandidateCheckpointSurvivesReloadAndKeepsRestoreGate() throws {
    let storage = try storage()
    let backup = try record(verified: true)
    defer { backup.close() }
    try storage.restore(backup)
    let restored = try storage.load()
    defer { restored.close() }
    let journal = WalletDiscoveryStore(storage: storage, record: restored)
    var state = try journal.load()
    state.target = 2
    for _ in 0..<7 { state.observe(chainOffset: 0, finding: nil) }
    state.observe(
      chainOffset: 0,
      finding: .init(
        chainId: 1, cycle: 0, role: "confidential", slot: nil, assets: ["Private USDC"]))
    state.observe(chainOffset: 1, finding: nil)
    try journal.save(state)

    var resumed = try WalletDiscoveryStore(storage: storage, record: restored).load()
    XCTAssertEqual(resumed.offsets, [8, 1, 0, 0, 0, 0])
    XCTAssertEqual(resumed.scanned, -1)
    XCTAssertEqual(resumed.checkedCount, 9)
    XCTAssertEqual(resumed.findings.first?.assets, ["Private USDC"])
    for _ in 1..<8 { resumed.observe(chainOffset: 1, finding: nil) }
    for chain in 2..<6 {
      for _ in 0..<8 { resumed.observe(chainOffset: chain, finding: nil) }
    }
    try journal.save(resumed)
    XCTAssertEqual(try journal.load().scanned, 0)
    XCTAssertEqual(try journal.load().checkedCount, 48)
    try journal.recordFinding(.init(chainId: 8453, cycle: 9, role: "invest", slot: 0, assets: ["Vault shares"]))
    try journal.recordFinding(.init(chainId: 143, cycle: 1, role: "invest", slot: 0, assets: ["USDC"]))
    let current = try storage.load()
    XCTAssertEqual(current.discoveryHighWater, 9)
    XCTAssertTrue(current.discoveryRecoveryRequired)
    defer { current.close() }
    XCTAssertTrue(current.earnRecoveryRequired)

    try storage.files.write("wallet.enc", bytes: Data([1]))
    try storage.restore(backup)
    XCTAssertThrowsError(try journal.save(resumed))
    let replacement = try storage.load()
    defer { replacement.close() }
    XCTAssertEqual(
      try WalletDiscoveryStore(storage: storage, record: replacement).load().checkedCount, 0)
  }
}
