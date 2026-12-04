import XCTest
@testable import GizuStoredSignerNative

final class EarnGuardedFeesTests: XCTestCase {
  func testReviewedBudgetIncludesOneFeeBuffer() throws {
    XCTAssertEqual(try EarnGuardedFees.reviewedBudget(gasUnits:"150000",rate:"100"),"15750000")
    XCTAssertEqual(try EarnGuardedFees.reviewedBudget(gasUnits:"150000",rate:"101"),"16050000")
  }

  func testUnsignedRateUsesApprovalHeadroomWithoutExceedingIt() throws {
    // Review approved 150k gas at 100 plus 5%. A 1% movement still fits.
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"100",minimumRate:"100",gasUnits:"150000",remainingBudget:"15750000"),"105")
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"101",minimumRate:"101",gasUnits:"150000",remainingBudget:"15750000"),"105")
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"105",minimumRate:"105",gasUnits:"150000",remainingBudget:"15750000"),"105")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"106",minimumRate:"106",gasUnits:"150000",remainingBudget:"15750000"))
  }

  func testFinalizedApprovalMaximumRemainsCommitted() throws {
    // A 50k-gas approval signed at 105 commits 5,250,000, even if it paid less.
    let remaining = FundingAtoms.subtract("15750000","5250000")
    XCTAssertEqual(remaining,"10500000")
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"101",minimumRate:"101",gasUnits:"100000",remainingBudget:remaining),"105")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"106",minimumRate:"106",gasUnits:"100000",remainingBudget:remaining))
  }

  func testLegacyApprovedBudgetIsNeverIncreased() throws {
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"100",minimumRate:"100",gasUnits:"150000",remainingBudget:"15000000"),"100")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"101",minimumRate:"101",gasUnits:"150000",remainingBudget:"15000000"))
  }

  func testAffordableRateRoundsDownInsteadOfExceedingTheBudget() throws {
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"101",minimumRate:"101",gasUnits:"150000",remainingBudget:"15749999"),"104")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"105",minimumRate:"105",gasUnits:"150000",remainingBudget:"15749999"))
  }

  func testGasUnitsAndBudgetsRemainExactBeyondMachineIntegerAmounts() throws {
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"101",minimumRate:"101",gasUnits:"18446744073709551615",
      remainingBudget:"1936908127739502919575"),"105")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"100",minimumRate:"100",gasUnits:"0",remainingBudget:"100000"))
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"100",minimumRate:"100",gasUnits:"18446744073709551616",remainingBudget:"100000"))
  }


  func testGasPriceSuggestionCanBeClampedAboveTheFreshBaseAndTip() throws {
    XCTAssertEqual(try EarnGuardedFees.transactionRate(suggested:"110",minimumRate:"100",gasUnits:"150000",remainingBudget:"15750000"),"105")
    XCTAssertThrowsError(try EarnGuardedFees.transactionRate(suggested:"110",minimumRate:"106",gasUnits:"150000",remainingBudget:"15750000"))
  }

}
