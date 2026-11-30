import XCTest

@testable import GizuStoredSignerNative

final class FundingPortfolioTests: XCTestCase {
  private let owner = "0x" + String(repeating: "a", count: 40)
  private func observation(_ chain: Int, _ amount: String?, stale: Bool = false, reserved: String? = "0") -> FundingObservation {
    FundingObservation(sourceChainId: chain, accountIndex: 1, owner: owner, balanceAtoms: amount,
      checkedAt: 123, complete: amount != nil, stale: stale, syncPending: amount == nil, reservedAtoms: reserved)
  }

  func testSameOwnerOnThreeChainsCountsEachNativeUsdcOnce() throws {
    let value = try fundingPortfolio([observation(143, "10000000"), observation(8453, "10000000"), observation(42161, "5000000")])
    let cash = value["fundingCash"] as? [String: Any]
    XCTAssertEqual(cash?["observedAtoms"] as? String, "25000000")
    XCTAssertEqual(cash?["availableAtoms"] as? String, "25000000")
    XCTAssertEqual(cash?["complete"] as? Bool, true)
    XCTAssertEqual((value["fundingSources"] as? [[String: Any]])?.count, 3)
  }

  func testUnavailableSourcePreservesCachedObservationAndPreventsSpendableTotal() throws {
    let value = try fundingPortfolio([observation(143, "10000000"), observation(8453, "10000000", stale: true), observation(42161, nil)])
    let cash = value["fundingCash"] as? [String: Any]
    XCTAssertEqual(cash?["observedAtoms"] as? String, "20000000")
    XCTAssertTrue(cash?["availableAtoms"] is NSNull)
    XCTAssertEqual(cash?["complete"] as? Bool, false)
    let rows = value["fundingSources"] as? [[String: Any]]
    XCTAssertTrue(rows?[2]["balanceAtoms"] is NSNull)
  }

  func testReservationsRemainChainQualifiedAndDuplicateIdentityIsRejected() throws {
    let value = try fundingPortfolio([observation(143, "10000000"), observation(8453, "10000000", reserved: "4000000"), observation(42161, "0")])
    XCTAssertEqual((value["fundingCash"] as? [String: Any])?["availableAtoms"] as? String, "16000000")
    XCTAssertThrowsError(try fundingPortfolio([observation(143, "1"), observation(143, "1")]))
  }

  func testAvalancheNativeUsdcCountsOnceWithTheSameAccountOneOwner() throws {
    XCTAssertEqual(try fundingUsdc(43114), "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e")
    let value = try fundingPortfolio([
      observation(143, "10000000"), observation(8453, "0"), observation(42161, "0"),
      observation(43114, "10000000", reserved: "5000000"),
    ])
    let cash = value["fundingCash"] as! [String: Any]
    XCTAssertEqual(cash["observedAtoms"] as? String, "20000000")
    XCTAssertEqual(cash["availableAtoms"] as? String, "15000000")
    let rows = value["fundingSources"] as! [[String: Any]]
    XCTAssertEqual(rows[3]["owner"] as? String, rows[0]["owner"] as? String)
    XCTAssertNotEqual(rows[3]["sourceId"] as? String, rows[0]["sourceId"] as? String)
    XCTAssertThrowsError(try fundingPortfolio([observation(43114, "1"), observation(43114, "1")]))
  }

  func testAvalancheCannotObserveACompanionOrAnotherAccountAsFundingCash() throws {
    var row = observation(43114, "10000000")
    row = FundingObservation(sourceChainId: row.sourceChainId, accountIndex: 3, owner: row.owner,
      balanceAtoms: row.balanceAtoms, checkedAt: row.checkedAt, complete: true, stale: false,
      syncPending: false)
    XCTAssertThrowsError(try fundingPortfolio([row]))
  }

  func testExactUint256AmountsDoNotUseFloatingPoint() throws {
    let value = try fundingPortfolio([observation(143, "9007199254740993"), observation(8453, "10"), observation(42161, "0")])
    XCTAssertEqual((value["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "9007199254741003")
  }
}
