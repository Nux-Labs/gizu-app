import XCTest
@testable import GizuStoredSignerNative

final class PrivateEarnPreviewTests: XCTestCase {
  @MainActor func testSeparateQuotesPreserveRemainderAndLimitGasRequestToInvestmentWallet() async throws {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let api = ConfidentialBalance { url, body in
      let body = try XCTUnwrap(body)
      if url.hasSuffix("/incoming-deposit-preview") {
        XCTAssertEqual(Set(body.keys), ["owner", "incomingAtoms"])
        XCTAssertEqual(body["owner"] as? String, "investment")
        XCTAssertEqual(body["incomingAtoms"] as? String, "900001")
        return ["owner":"investment", "incomingAtoms":"900001", "vaultAtoms":"850001",
          "readOnly":true, "executionAvailable":false, "depositGasWei":"1", "reserveWei":"2", "additionalEthWei":"3"]
      }
      XCTAssertTrue(url.hasSuffix("/native/payout/preview"))
      let hold = body["leg"] as? String == "hold"
      XCTAssertEqual(body["recipient"] as? String, hold ? "held" : "investment")
      XCTAssertEqual(body["amountAtoms"] as? String, hold ? "100000" : "900001")
      XCTAssertNil(body["hold"])
      XCTAssertNil(body["invest"])
      var row = body
      row["minimumOutputAtoms"] = body["amountAtoms"]
      row["estimatedOutputAtoms"] = body["amountAtoms"]
      row["readOnly"] = true
      row["executionAvailable"] = false
      row["feePolicy"] = ["route":"payoutEthereum", "totalBps":2] as [String:Any]
      row["expiresAtMs"] = now + (hold ? 20000 : 45000)
      return row
    }
    let result = try await api.reviewIncomingFunding(budget:"1000001", available:"2000000", observed:now,
      account:"shared", holdOwner:"held", investOwner:"investment", checkCurrent:{})
    XCTAssertEqual(result["status"] as? String, "ready")
    XCTAssertEqual(result["expiresAtMs"] as? Int64, now + 20000)
    XCTAssertEqual(result["vaultAtoms"] as? String, "850001")
  }
}

final class PrivateEarnFundingRecoveryTests: WalletTestCase {
  func testVaultHandoffRequiresBothReceiptsAndTheSameCycleAndInvestmentOwner() throws {
    var row = LegacyPrivateFunding(id: "private_saved", budget: "1000000", cycle: 3)
    let intent: [String: Any] = ["cycleIndex": 3, "status": "prepared", "profileId": "ethereum-usdc",
      "destinations": [["role": "hold", "address": "held"], ["role": "invest", "address": "invested"]]]
    row.legs[1].quote = #"{"destinationRecipient":"invested"}"#
    let receipt = CashoutReceipt(transactionHash:"tx",logIndex:0,receivedAtoms:"890000",blockNumber:"1",blockHash:"block")
    row.legs[1].receipt = receipt
    XCTAssertThrowsError(try row.fundedSnapshot(intent:intent))
    row.legs[0].receipt = receipt
    XCTAssertEqual(try row.fundedSnapshot(intent:intent)["investmentReceivedAtoms"] as? String,"890000")
    var differentCycle = intent
    differentCycle["cycleIndex"] = 4
    XCTAssertThrowsError(try row.fundedSnapshot(intent:differentCycle))
    row.legs[1].quote = #"{"destinationRecipient":"held"}"#
    XCTAssertThrowsError(try row.fundedSnapshot(intent:intent))
  }
  @MainActor func testLostHoldResponseReplaysOnlySavedBytesAndUnlocksInvestmentAfterConfirmation() async throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store, record:wallet)
    var hold = LegacyPrivateFunding(id:"private_test",budget:"10000000",cycle:0)
    hold.legs[0].signed = "original hold signature"
    hold.legs[0].quote = "original hold quote"
    try journal.savePrivateFunding(hold,replacing:nil)
    var delivered = [String]()
    do {
      _ = try await journal.submitPrivateFunding(hold,slot:0,authorize:{}) { signed in
        delivered.append(signed)
        throw WalletFailure.unavailable
      }
      XCTFail("Expected a lost response")
    } catch WalletFailure.unavailable {}
    let reopened = EarnFlowJournal(store:store,record:wallet)
    let recovered = try XCTUnwrap(reopened.privateFunding())
    XCTAssertEqual(recovered.legs[0].status,"submissionUnknown")
    XCTAssertEqual(recovered.slot,0)
    XCTAssertThrowsError(try assertCashoutCanStart(store:store,record:wallet))
    var changed = recovered
    changed.legs[0].signed = "replacement"
    XCTAssertThrowsError(try reopened.savePrivateFunding(changed,replacing:recovered))
    var pending = try await reopened.submitPrivateFunding(recovered,slot:0,authorize:{}) { delivered.append($0) }
    XCTAssertEqual(delivered, ["original hold signature","original hold signature"])
    _ = try await reopened.submitPrivateFunding(pending,slot:0,authorize:{}) { _ in XCTFail("Already submitted") }
    let prior = pending
    pending.legs[0].receipt = CashoutReceipt(transactionHash:"hold tx",logIndex:0,receivedAtoms:"990000",blockNumber:"1",blockHash:"block")
    try reopened.savePrivateFunding(pending,replacing:prior)
    XCTAssertEqual(try journal.privateFunding()?.slot,1)
    var investment = pending
    investment.legs[1].signed = "investment signature"
    investment.legs[1].quote = "investment quote"
    try journal.savePrivateFunding(investment,replacing:pending)
    _ = try await journal.submitPrivateFunding(investment,slot:1,authorize:{}) { delivered.append($0) }
    XCTAssertEqual(delivered.last,"investment signature")
  }
}
