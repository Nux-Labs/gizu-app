import XCTest

@testable import GizuStoredSignerNative

final class EarnGasFundingTests: WalletTestCase {
  let orderHash = "0x" + String(repeating: "aa", count: 32)
  func permit() -> EarnGasFunding {
    EarnGasFunding(
      operationId: "gas_test", owner: EarnValues.router, account: "private", input: "1000000",
      minimum: "100", overhead: "2", gasPrice: "1", deadline: 120, permitJSON: "private permit")
  }
  @MainActor func testLostResponseRetriesSameOrderAfterRestartAndKeepsVaultLocked() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    var row = LegacyPrivateFunding(id: "private", budget: "2000000", cycle: 0)
    for slot in 0..<2 {
      row.legs[slot].quote = "quote"
      row.legs[slot].signed = "signed"
      row.legs[slot].receipt = CashoutReceipt(
        transactionHash: "tx", logIndex: UInt64(slot), receivedAtoms: "1000000", blockNumber: "1",
        blockHash: "block")
    }
    try journal.savePrivateFunding(row, replacing: nil)
    var previous = row
    row.gas = permit()
    try journal.savePrivateFunding(row, replacing: previous)
    previous = row
    row.gas?.orderJSON = #"{"signature":"original"}"#
    row.gas?.orderHash = orderHash
    row.gas?.baseline = "0"
    row.gas?.orderMinimum = "100"
    try journal.savePrivateFunding(row, replacing: previous)
    XCTAssertThrowsError(try assertCashoutInactive(store: store, record: wallet))
    var deliveries = [String]()
    do {
      _ = try await journal.submitGasFunding(row, authorize: {}) { body in
        deliveries.append(try rpcText(body, "signature"))
        throw WalletFailure.unavailable
      }
      XCTFail("Expected a lost submission response")
    } catch WalletFailure.unavailable {}
    let reopened = EarnFlowJournal(store: store, record: wallet)
    let recovered = try XCTUnwrap(reopened.privateFunding())
    XCTAssertEqual(recovered.gas?.stage, "signed")
    var replacement = recovered
    replacement.gas?.orderJSON = "replacement"
    XCTAssertThrowsError(try reopened.savePrivateFunding(replacement, replacing: recovered))
    let pending = try await reopened.submitGasFunding(recovered, authorize: {}) { body in
      deliveries.append(try rpcText(body, "signature"))
      return ["orderHash": self.orderHash]
    }
    _ = try await reopened.submitGasFunding(pending, authorize: {}) { _ in
      XCTFail("duplicate send")
      return [:]
    }
    XCTAssertEqual(deliveries, ["original", "original"])
    var settled = pending
    settled.gas?.received = "102"
    try reopened.savePrivateFunding(settled, replacing: pending)
    XCTAssertNoThrow(try assertCashoutInactive(store: store, record: wallet))
  }

  func testExpiredOrderRequiresFinalizedUnusedNonceBit() async throws {
    final class ProofRPC: StoredTransferRPC {
      var timestamp = "0x78", invalidator = "0"
      func call(_ method: String, _ params: [Any]) async throws -> Any {
        try require(method == "eth_getBlockByNumber" && params.first as? String == "finalized")
        return ["timestamp": timestamp, "hash": "0x" + String(repeating: "ab", count: 32)]
      }
      func text(_ method: String, _ params: [Any]) async throws -> String {
        if method == "eth_chainId" { return "0x1" }
        let query = try EarnValues.object(params[0])
        let pin = try EarnValues.object(params[1])
        try require(
          try method == "eth_call" && rpcText(query, "to") == EarnFusionRPC.router
            && rpcText(query, "data") == "0x143e86a7" + EarnValues.addressWord(EarnValues.router)
              + earnAmountWord(value: "1")
            && pin["requireCanonical"] as? Bool == true)
        return try "0x" + earnAmountWord(value: invalidator)
      }
    }
    let transport = ProofRPC()
    let rpc = EarnFusionRPC(rpc: transport)
    var gas = permit()
    // Nonce 259 (word 1, bit 3) occupies maker-traits bits 120...159.
    let traits = try earnQuantityValue(value: "0x103" + String(repeating: "0", count: 30))
    gas.orderJSON = try CashoutJSON.text(["order": ["makerTraits": traits]])
    let stillLive = try await rpc.expiredUnused(gas)
    XCTAssertFalse(stillLive)
    transport.timestamp = "0x79"
    transport.invalidator = "8"
    let consumed = try await rpc.expiredUnused(gas)
    XCTAssertFalse(consumed)
    transport.invalidator = "4"
    let unused = try await rpc.expiredUnused(gas)
    XCTAssertTrue(unused)
  }

  func testFillBindsProtocolLogToFullOrderAndExactInput() throws {
    var gas = permit()
    gas.orderHash = orderHash
    let fill: [String: Any] = [
      "address": EarnFusionRPC.router, "topics": [try cashoutHash("OrderFilled(bytes32,uint256)")],
      "data": orderHash + String(repeating: "0", count: 64),
    ]
    let transfer: [String: Any] = [
      "address": EarnValues.usdc,
      "topics": [
        try cashoutHash("Transfer(address,address,uint256)"),
        try "0x" + EarnValues.addressWord(gas.owner),
        try "0x" + EarnValues.addressWord(EarnFusionRPC.settlement),
      ],
      "data": try "0x" + earnAmountWord(value: gas.input),
    ]
    XCTAssertNoThrow(try EarnFusionRPC.verifyLogs([fill, transfer], gas: gas))
    XCTAssertThrowsError(try EarnFusionRPC.verifyLogs([fill], gas: gas))
    XCTAssertThrowsError(try EarnFusionRPC.verifyLogs([fill, transfer, transfer], gas: gas))
    gas.orderHash = "0x" + String(repeating: "b", count: 64)
    XCTAssertThrowsError(try EarnFusionRPC.verifyLogs([fill, transfer], gas: gas))
  }
}
