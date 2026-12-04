import Foundation
import XCTest

@testable import GizuStoredSignerNative

final class CatalogueServer: CatalogueObjects {
  var objects: [String: WalletCatalogue.Object] = [:]
  var loseAck: String?
  var failPut: String?
  var putCount = 0

  func get(_ id: String, token: String) async throws -> WalletCatalogue.Object? { objects[id] }
  func delete(_ id: String, token: String) async throws { objects.removeValue(forKey: id) }
  func put(_ id: String, token: String, expected: Int, ciphertext: String) async throws -> WalletCatalogue.Object {
    if failPut == id { throw WalletFailure.unavailable }
    guard (objects[id]?.revision ?? 0) == expected else { throw WalletCatalogueRemote.Failure.conflict }
    putCount += 1
    let result = WalletCatalogue.Object(version: 1, revision: expected + 1, ciphertext: ciphertext)
    objects[id] = result
    if loseAck == id {
      loseAck = nil
      throw WalletFailure.unavailable
    }
    return result
  }
}

/// A lost broadcast response leaves exact signed bytes available for retry.
private final class TransferRPCFixture: StoredTransferRPC {
  var sent = [String]()
  func call(_ method: String, _ params: [Any]) async throws -> Any { NSNull() }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    switch method {
    case "eth_chainId": return "0x279f"
    case "eth_getCode": return "0x"
    case "eth_getTransactionCount": return "0x0"
    case "eth_getBalance": return "0xde0b6b3a7640000"
    case "eth_estimateGas": return "0x5208"
    case "eth_gasPrice", "eth_maxPriorityFeePerGas": return "0x1"
    case "eth_sendRawTransaction":
      sent.append(params[0] as! String)
      throw WalletFailure.unavailable
    default: throw WalletFailure.invalid
    }
  }
}

final class WalletCatalogueWriterTests: WalletTestCase {
  @MainActor func testSwapSyncRestoresLastSavedStepOnAnotherInstallation() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let saved = StoredSwapFile(store: store, record: wallet)
    let target = "0x12f190a9f9d7d37a250758b26824b97ce941bf54"
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: "https://api.gizu.io")
    try engine.start(record: wallet, target: target, amountAtoms: "15000000")
    let savedState = try XCTUnwrap(try saved.load()?["state"] as? String)
    let summary = #"{"operationId":"prior","phase":"COMPLETE","direction":"buy","targetSymbol":"TEST","receivedTargetAtoms":"125"}"#
    try saved.portfolio.remember(state: savedState, status: summary)
    let latest = try store.load()
    let server = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: latest, remote: server)
    let revision = try await writer.sync {}
    let duplicate = try await writer.sync {}
    XCTAssertEqual(duplicate, revision)
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let archive = try await crypto.read(minimumRevision: revision) { id, _ in try XCTUnwrap(server.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    let swap = try XCTUnwrap(snapshot.history.first { $0.domain == "gizu-swap" })
    XCTAssertEqual(try swapObject(swap.data)["state"] as? String, try saved.load()?["state"] as? String)
    let holdings = try XCTUnwrap(snapshot.history.first { $0.domain == "gizu-holdings" })
    let assets = try XCTUnwrap(try swapObject(holdings.data)["assets"] as? [[String: Any]])
    XCTAssertEqual(assets.first?["source"] as? String, "swap")
    let history = try XCTUnwrap(try swapObject(holdings.data)["history"] as? [String: [String: Any]])
    XCTAssertEqual(history["prior"]?["targetSymbol"] as? String, "TEST")
    XCTAssertEqual(history["prior"]?["receivedTargetAtoms"] as? String, "125")
    let restored = try storage()
    try restored.restore(wallet, catalogue: archive)
    let record = try restored.load()
    XCTAssertEqual(try restored.recoveredSwapPhase(record), try engine.view()["phase"] as? String)
    XCTAssertThrowsError(try restored.requireReconciledCatalogue())
    XCTAssertNil(try StoredSwapFile(store: restored, record: record).load())
  }

  @MainActor func testAutomaticSyncPublishesCompletionBeforeReturningToTheUser() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let remote = CatalogueServer()
    let initial = try await WalletCatalogueWriter(store: store, wallet: wallet, remote: remote).sync {}
    let saved = StoredSwapFile(store: store, record: wallet)
    let fixture = try XCTUnwrap(Bundle.module.url(forResource: "base-private-fund-only-complete",
      withExtension: "json", subdirectory: "Fixtures"))
    let state = String(decoding: try Data(contentsOf: fixture), as: UTF8.self)
    let root = try swapObject(state)
    try saved.save(operationId: XCTUnwrap(root["id"] as? String), state: state,
      fundingAddress: XCTUnwrap(root["source"] as? String))
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: "https://api.gizu.io",
      transport: { _, _, _ in XCTFail("A completed operation needs no submission"); return (0, "") })
    try engine.restore()
    guard case .done = try await engine.advance(checkpoint: {
      try await WalletCatalogueWriter.syncIfEnrolled(store: store, walletId: saved.walletId, generation: saved.generation, remote: remote) {}
    }) else { return XCTFail("Expected a completed Swap") }
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let archive = try await crypto.read(minimumRevision: initial + 1) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let restored = try storage()
    try restored.restore(wallet, catalogue: archive)
    XCTAssertEqual(try restored.recoveredSwapPhase(restored.load()), "COMPLETE")
    XCTAssertThrowsError(try restored.requireReconciledCatalogue())
  }

  @MainActor func testStockDiscoveryCacheNeverBlocksTransferCatalogueSync() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: CatalogueServer())
    let cache = SwapPortfolioStore(store: store, record: wallet).discovery
    let token = "0x" + String(repeating: "a", count: 40)
    try cache.save(.init(checkedAt: 1, tokens: []), chain: .base)
    _ = try await writer.sync {}
    try cache.save(.init(checkedAt: 2, tokens: [token]), chain: .base)
    try cache.saveBalances([token: .init(atoms: "5", checkedAt: 2)], chain: .base)
    _ = try await writer.sync {}
  }

  @MainActor func testRetiredTransferArchiveIsExcludedFromNewCatalogues() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let archivedId = UUID().uuidString
    let raw = "0x" + String(repeating: "ab", count: 40_000)
    let archive = StoredOperationRecord(operationId: archivedId, walletId: wallet.id,
      steps: [StoredStep(index: 0, accountIndex: 0, from: "sender", to: "recipient",
        valueWei: "1", status: .finalized, raw: raw)])
    let key = try XCTUnwrap(store.keys.existing())
    let aad = Data("gizu-stored-operations:v1:\(wallet.id):\(wallet.journalId)".utf8)
    try store.files.write("archive-\(archivedId).enc",
      bytes: WalletEnvelope.encrypt(JSONEncoder().encode([archive]), key: key, aad: aad))
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    _ = try await writer.sync {}
    XCTAssertEqual(remote.objects.count, 2)
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let recovered = try await crypto.read(minimumRevision: 1) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: recovered.snapshot)
    XCTAssertTrue(snapshot.history.isEmpty)
  }

  @MainActor func testRecoversLostAckAndRetainsThreeReadableRevisions() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    let catalogue = try WalletCatalogue(entropy: wallet.entropy)
    remote.loseAck = catalogue.locator
    do {
      _ = try await writer.sync {}
      XCTFail("Expected uncertain root acknowledgement")
    } catch WalletFailure.unavailable {}
    let acknowledged = try await writer.sync {}
    XCTAssertEqual(acknowledged, 1)
    XCTAssertEqual(remote.putCount, 2)
    for revision in 2...5 {
      try store.persistRegistry("{\"version\":1,\"nextRecipient\":\(revision + 3)}", expectedId: id)
      let current = try store.load()
      defer { current.close() }
      let updated = WalletCatalogueWriter(store: store, wallet: current, remote: remote)
      let synced = try await updated.sync {}
      XCTAssertEqual(synced, revision)
    }
    let latest = try store.load()
    defer { latest.close() }
    _ = try await WalletCatalogueWriter(store: store, wallet: latest, remote: remote).sync {}
    XCTAssertEqual(remote.objects.count, 4)
    let root = try XCTUnwrap(remote.objects[catalogue.locator])
    let manifest = try JSONDecoder().decode(WalletCatalogue.Manifest.self,
      from: catalogue.open(root, id: catalogue.locator))
    XCTAssertEqual(manifest.previousPages.count, 2)
    for id in manifest.previousPages.flatMap({ $0 }) { XCTAssertNotNil(remote.objects[id]) }
    let archive = try await catalogue.read(minimumRevision: 5) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    XCTAssertTrue(snapshot.history.isEmpty)
    remote.objects.removeValue(forKey: catalogue.locator)
    do {
      _ = try await writer.sync {}
      XCTFail("Recreated a deleted committed root")
    } catch WalletCatalogueRemote.Failure.conflict {}
  }

  @MainActor func testFailedPagePublicationRetriesAndForeignRootCannotBeOverwritten() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    let catalogue = try WalletCatalogue(entropy: wallet.entropy)
    remote.failPut = catalogue.locator
    do {
      _ = try await writer.sync {}
      XCTFail("Expected failed publication")
    } catch WalletFailure.unavailable {}
    XCTAssertEqual(remote.objects.count, 1)
    remote.failPut = nil
    _ = try await writer.sync {}
    XCTAssertEqual(remote.objects.count, 2)
    remote.objects[catalogue.locator] = try catalogue.seal(Data(), id: catalogue.locator, revision: 2)
    let calls = remote.putCount
    do {
      _ = try await writer.sync {}
      XCTFail("Overwrote concurrent update")
    } catch WalletCatalogueRemote.Failure.conflict {}
    XCTAssertEqual(calls, remote.putCount)
    try store.files.write("gizu-unsupported-\(wallet.journalId).enc", bytes: Data([1]))
    do {
      _ = try await writer.sync {}
      XCTFail("Published without reservations")
    } catch WalletCatalogueRemote.Failure.incompatibleHistory {}
    let restored = try storage()
    try restored.restore(wallet)
    XCTAssertFalse(WalletCatalogueWriter.eligible(try restored.load()))
  }
}
