import CryptoKit
import Foundation
import UIKit
import XCTest
@testable import GizuStoredSignerNative

final class WalletCatalogueTests: WalletTestCase {
  @MainActor func testRestoreRequiresExplicitSourceAndSupportsCancellation() async throws {
    for title in ["Restore backup only", "Restore read-only catalogue", "Cancel"] {
      let screen = NativeWalletUI()
      screen.onCancel = { [weak screen] in screen?.stop() }
      let choice = Task { try await screen.chooseRestoreSource(address: "0x1234") }
      await Task.yield()
      func descendants(_ view: UIView) -> [UIView] {
        [view] + view.subviews.flatMap { descendants($0) }
      }
      let controls = descendants(screen.view)
      XCTAssertTrue(controls.compactMap { ($0 as? UILabel)?.text }
        .contains { $0.contains("cannot spend") && $0.contains("0x1234") })
      let button = try XCTUnwrap(controls.compactMap { $0 as? UIButton }
        .first { $0.configuration?.title == title })
      // SwiftPM runs these UIKit tests without a UIApplication event dispatcher.
      let action = try XCTUnwrap(button.actions(forTarget: screen, forControlEvent: .touchUpInside)?.first)
      _ = screen.perform(NSSelectorFromString(action))
      do {
        let source = try await choice.value
        XCTAssertNotEqual(title, "Cancel")
        XCTAssertEqual(source, title == "Restore backup only" ? .backup : .readOnlyCatalogue)
      } catch WalletFailure.cancelled {
        XCTAssertEqual(title, "Cancel")
      }
    }
  }

  private struct Fixture: Decodable {
    let locator: String
    let token: String
    let pageID: String
    let clear: Data
    let root: WalletCatalogue.Object
    let page: WalletCatalogue.Object
  }

  private func fixture(_ platform: String) throws -> Fixture {
    let url = try XCTUnwrap(Bundle.module.url(forResource: platform + "-wallet-catalogue",
      withExtension: "json", subdirectory: "Fixtures"))
    return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
  }

  func testReadsAndroidAndSwiftCatalogues() async throws {
    let catalogue = try WalletCatalogue(entropy: Data(0..<32))
    for platform in ["android", "ios"] {
      let f = try fixture(platform)
      XCTAssertEqual(catalogue.locator, f.locator)
      XCTAssertEqual(catalogue.token, f.token)
      XCTAssertEqual(try catalogue.pageID(random: Data((0..<32).reversed())), f.pageID)
      let result = try await catalogue.read(minimumRevision: 3) { id, token in
        XCTAssertEqual(token, f.token)
        if id == f.locator { return f.root }
        XCTAssertEqual(id, f.pageID)
        return f.page
      }
      XCTAssertEqual(result.snapshot, f.clear)
      XCTAssertEqual(result.revision, 3)
      XCTAssertThrowsError(try catalogue.open(f.root, id: f.pageID))
      XCTAssertThrowsError(try catalogue.open(.init(version: 1, revision: 2,
        ciphertext: f.root.ciphertext), id: f.locator))
    }
  }

  func testRestoreCommitsHistoryUnderNewGenerationAndKeepsRecoveryGate() async throws {
    let f = try fixture("android")
    let catalogue = try WalletCatalogue(entropy: Data(0..<32))
    let archive = try await catalogue.read(minimumRevision: 0) { id, _ in id == f.locator ? f.root : f.page }
    let store = try storage()
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(0..<32))
    defer { wallet.close() }
    try store.restore(wallet, catalogue: archive)
    let saved = try store.load()
    defer { saved.close() }
    XCTAssertNotEqual(saved.journalId, wallet.journalId)
    XCTAssertEqual(try registryNext(saved.roleRegistry), 4)
    XCTAssertEqual(saved.earnCycleIndex, 1)
    XCTAssertEqual(saved.earnChain, 4663)
    XCTAssertTrue(saved.earnRecoveryRequired)
    XCTAssertEqual(saved.catalogueRevision, 3)
    XCTAssertThrowsError(try store.requireReconciledCatalogue())
    let bytes = try store.files.read("gizu-catalogue-\(saved.journalId).enc")
    let key = try XCTUnwrap(store.keys.existing())
    let clear = try WalletEnvelope.decrypt(bytes, key: key,
      aad: Data("gizu-catalogue:v1:\(saved.id):\(saved.journalId)".utf8))
    XCTAssertEqual(clear.prefix(4), Data([0, 0, 0, 3]))
    XCTAssertEqual(clear.dropFirst(4), f.clear)
    XCTAssertThrowsError(try store.restore(wallet, catalogue: archive))
  }

  func testReadOnlyPaymentCheckAfterRestoringAndroidCatalogue() async throws {
    let f = try fixture("android-pending")
    let catalogue = try WalletCatalogue(entropy: Data(0..<32))
    let archive = try await catalogue.read(minimumRevision: 0) { id, _ in id == f.locator ? f.root : f.page }
    let store = try storage()
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(0..<32))
    try store.restore(wallet, catalogue: archive)
    let restored = try store.load()
    let payments = try RestoredPayment.load(store: store, wallet: restored)
    XCTAssertEqual(payments.count, 1)
    let payment = try XCTUnwrap(payments.first)
    XCTAssertEqual(payment.from, try deriveAccountAddresses(entropy: wallet.entropy)[0].lowercased())
    XCTAssertEqual(payment.amountMON, "0.001")
    XCTAssertEqual(payment.to, "0x" + String(repeating: "b", count: 40))
    let rpc = PaymentRPC(payment)
    for (receipt, finalized, expected): (String?, String, TransferStepStatus) in [
      (nil, "0x1", .pending), ("0x1", "0x0", .pending), ("0x1", "0x1", .finalized),
      ("0x0", "0x1", .reverted)
    ] {
      rpc.receipt = receipt
      rpc.finalized = finalized
      let status = try await payment.check(rpc: rpc)
      XCTAssertEqual(status, expected)
      XCTAssertThrowsError(try store.requireReconciledCatalogue())
    }
    rpc.value = "0x0"
    do {
      _ = try await payment.check(rpc: rpc)
      XCTFail("Accepted a different amount")
    } catch WalletFailure.invalid {}
  }

  func testMultiplePagesPreserveUnknownHistoryAndMissingPageAborts() async throws {
    let f = try fixture("android")
    let catalogue = try WalletCatalogue(entropy: Data(0..<32))
    var snapshot = try XCTUnwrap(JSONSerialization.jsonObject(with: f.clear) as? [String: Any])
    var history = try XCTUnwrap(snapshot["history"] as? [[String: Any]])
    history.append(["domain": "future-domain", "data": String(repeating: "x", count: 70_000),
      "snapshotRevision": 3])
    snapshot["history"] = history
    let bytes = try JSONSerialization.data(withJSONObject: snapshot)
    let ids = try [0, 1].map { try catalogue.pageID(random: Data(repeating: UInt8($0), count: 32)) }
    let manifest = WalletCatalogue.Manifest(version: 1, size: bytes.count,
      digest: SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
      pages: ids, previousPages: [])
    let root = try catalogue.seal(JSONEncoder().encode(manifest), id: catalogue.locator, revision: 3)
    var objects = [catalogue.locator: root]
    for (i, id) in ids.enumerated() {
      let start = i * WalletCatalogue.pageSize
      let end = min(bytes.count, start + WalletCatalogue.pageSize)
      objects[id] = try catalogue.seal(Data(bytes[start..<end]), id: id, revision: 1)
    }
    func get(_ id: String, _ token: String) throws -> WalletCatalogue.Object {
      guard let object = objects[id] else { throw WalletFailure.unavailable }
      return object
    }
    let archive = try await catalogue.read(minimumRevision: 3, get: get)
    XCTAssertEqual(archive.snapshot, bytes)
    objects.removeValue(forKey: ids[1])
    do {
      _ = try await catalogue.read(minimumRevision: 3, get: get)
      XCTFail("Accepted a partial catalogue")
    } catch WalletFailure.unavailable {}
  }

  func testCycleConflictLeavesOriginalStorageUntouched() throws {
    let f = try fixture("android")
    let archive = try WalletCatalogue.Archive(revision: 3, snapshot: f.clear)
    let store = try storage()
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(0..<32),
      earnChain: 1, earnCycleIndex: 1, earnCycles: #"[{"cycleIndex":1,"chainId":1}]"#)
    defer { wallet.close() }
    XCTAssertThrowsError(try store.restore(wallet, catalogue: archive))
    XCTAssertEqual(store.state(), "absent")
  }

  func testRejectsRollbackAndSubstitutedPage() async throws {
    let catalogue = try WalletCatalogue(entropy: Data(0..<32))
    let f = try fixture("android")
    do {
      _ = try await catalogue.read(minimumRevision: 4) { id, _ in
        XCTAssertEqual(id, f.locator)
        return f.root
      }
      XCTFail("Accepted rollback")
    } catch WalletFailure.invalid {}
    let replacement = try catalogue.seal(Data(repeating: 0, count: f.clear.count), id: f.pageID, revision: 1)
    do {
      _ = try await catalogue.read(minimumRevision: 0) { id, _ in id == f.locator ? f.root : replacement }
      XCTFail("Accepted different page content")
    } catch WalletFailure.invalid {}
  }
}

private final class PaymentRPC: StoredTransferRPC {
  let payment: RestoredPayment
  let block = "0x" + String(repeating: "c", count: 64)
  var receipt: String?
  var finalized = "0x0"
  var value = "0x38d7ea4c68000"
  init(_ payment: RestoredPayment) { self.payment = payment }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    XCTAssertEqual(method, "eth_chainId")
    return "0x279f"
  }
  func call(_ method: String, _ params: [Any]) async throws -> Any {
    switch method {
    case "eth_getTransactionReceipt":
      guard let receipt else { return NSNull() }
      return ["status": receipt, "from": payment.from, "to": payment.to, "transactionHash": payment.hash,
        "blockHash": block, "blockNumber": "0x1"]
    case "eth_getTransactionByHash":
      return ["hash": payment.hash, "from": payment.from, "to": payment.to, "value": value, "blockHash": block]
    case "eth_getBlockByNumber":
      return ["hash": block, "number": params.first as? String == "finalized" ? finalized : "0x1"]
    default:
      XCTFail("Unexpected RPC method: " + method)
      throw WalletFailure.invalid
    }
  }
}
