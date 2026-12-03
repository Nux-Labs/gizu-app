import Foundation
import XCTest

@testable import GizuStoredSignerNative

private final class CatalogueServer: CatalogueObjects {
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
  @MainActor func testSignedTransferMustBeRecoverableBeforeBroadcastOrRetry() async throws {
    let store = try storage()
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(0..<32), verified: true)
    try store.create(wallet)
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    _ = try await writer.sync {}
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let journal = try StoredOperationJournal(store: store, record: wallet)
    let rpc = TransferRPCFixture()
    let engine = StoredTransferEngine(store: store, journal: journal, rpc: rpc) {
      _ = try await writer.sync {}
    }
    let sender = try deriveWalletAddress(entropy: wallet.entropy)
    let operation = try engine.create(["chainId": 10143, "walletId": id, "transfers": [
      ["accountIndex": 0, "expectedFrom": sender, "to": "0x0e4e77B43a94A704E2a7a005238038F3EF00f407",
       "valueWei": "1000000000000000"] as [String: Any]]])
    let review = try await engine.prepare(operation.operationId, revision: operation.revision)
    remote.failPut = crypto.locator
    do {
      try await engine.execute(review, authority: {})
      XCTFail("Broadcast without catalogue acknowledgement")
    } catch WalletFailure.unavailable {}
    XCTAssertTrue(rpc.sent.isEmpty)
    let signed = try journal.get(operation.operationId)
    let raw = try XCTUnwrap(signed.steps[0].raw)
    remote.failPut = nil
    try await reconcile(journal, rpc: rpc)
    let retry = try await engine.prepare(operation.operationId, revision: journal.get(operation.operationId).revision)
    do {
      try await engine.execute(retry, authority: {})
      XCTFail("Expected lost RPC response")
    } catch WalletFailure.unavailable {}
    XCTAssertEqual(rpc.sent, [raw])
    let archive = try await crypto.read(minimumRevision: 2) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    let history = try XCTUnwrap(snapshot.history.first)
    XCTAssertTrue(history.data.contains(raw))
    XCTAssertTrue(history.data.contains(try XCTUnwrap(signed.steps[0].transactionHash)))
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

  @MainActor func testIncludesArchivedTransfersAcrossMultiplePages() async throws {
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
    XCTAssertEqual(remote.objects.count, 3)
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let recovered = try await crypto.read(minimumRevision: 1) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: recovered.snapshot)
    let row = try XCTUnwrap(snapshot.history.first)
    XCTAssertTrue(row.data.contains(raw))
    XCTAssertTrue(row.data.contains(archivedId))
  }

  @MainActor func testRecoversLostAckAndRetainsThreeReadableRevisions() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    try store.create(wallet)
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    let catalogue = try WalletCatalogue(entropy: wallet.entropy)
    let journal = try StoredOperationJournal(store: store, record: wallet)
    let op = try journal.create([StoredStep(index: 0, accountIndex: 0, from: "sender", to: "recipient", valueWei: "7")])
    remote.loseAck = catalogue.locator
    do {
      _ = try await writer.sync {}
      XCTFail("Expected uncertain root acknowledgement")
    } catch WalletFailure.unavailable {}
    let acknowledged = try await writer.sync {}
    XCTAssertEqual(acknowledged, 1)
    XCTAssertEqual(remote.putCount, 2)
    for revision in 2...5 {
      try journal.update(op.operationId) { $0.steps[0].nonce = String(revision) }
      let synced = try await writer.sync {}
      XCTAssertEqual(synced, revision)
    }
    _ = try await writer.sync {}
    XCTAssertEqual(remote.objects.count, 4)
    let root = try XCTUnwrap(remote.objects[catalogue.locator])
    let manifest = try JSONDecoder().decode(WalletCatalogue.Manifest.self,
      from: catalogue.open(root, id: catalogue.locator))
    XCTAssertEqual(manifest.previousPages.count, 2)
    for id in manifest.previousPages.flatMap({ $0 }) { XCTAssertNotNil(remote.objects[id]) }
    let archive = try await catalogue.read(minimumRevision: 5) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    XCTAssertEqual(snapshot.history.first?.domain, "gizu-stored-operations")
    XCTAssertTrue(snapshot.history.first!.data.contains(op.operationId))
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
    try store.files.write("gizu-funding-reservations-\(wallet.journalId).enc", bytes: Data([1]))
    do {
      _ = try await writer.sync {}
      XCTFail("Published without reservations")
    } catch WalletCatalogueRemote.Failure.incompatibleHistory {}
    let restored = try storage()
    try restored.restore(wallet)
    XCTAssertFalse(WalletCatalogueWriter.eligible(try restored.load()))
  }
}
