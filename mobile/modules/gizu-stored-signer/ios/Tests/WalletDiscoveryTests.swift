import Foundation
import XCTest

@testable import GizuStoredSignerNative

final class WalletDiscoveryTests: WalletTestCase {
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
    XCTAssertEqual(resumed.offsets, [8, 1])
    XCTAssertEqual(resumed.scanned, -1)
    XCTAssertEqual(resumed.checkedCount, 9)
    XCTAssertEqual(resumed.findings.first?.assets, ["Private USDC"])
    for _ in 1..<8 { resumed.observe(chainOffset: 1, finding: nil) }
    try journal.save(resumed)
    XCTAssertEqual(try journal.load().scanned, 0)
    XCTAssertEqual(try journal.load().checkedCount, 16)
    let current = try storage.load()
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
