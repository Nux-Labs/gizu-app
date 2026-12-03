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
