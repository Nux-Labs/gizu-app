import XCTest

@testable import GizuStoredSignerNative

final class FundingCapabilitiesTests: XCTestCase {
  private let v3 = #"{"fundingContractVersion":3,"fundingChainIds":[143,8453,42161,43114],"fundingTransports":{"143":"pimlico-7702","8453":"pimlico-7702","42161":"pimlico-7702","43114":"biconomy-permit"},"ethereumEnabled":"unrelated"}"#

  func testVersionThreeRequiresExactTransportMapAndIntersectsInstalledNativeSupport() throws {
    XCTAssertEqual(try FundingCapabilities.enabledChains(status: 200, body: v3), [143, 8453, 42161, 43114])
    XCTAssertEqual(try FundingCapabilities.enabledChains(status: 200, body: v3,
      nativeChainIds: [143, 8453, 42161]), [143, 8453, 42161])
    XCTAssertEqual(try FundingCapabilities.enabledChains(status: 200, body: v3,
      nativeChainIds: [43114]), [43114])
  }

  func testLegacyVersionTwoAnd404RemainCompatibleWithoutEthereumCoupling() throws {
    XCTAssertEqual(try FundingCapabilities.enabledChains(status: 404, body: "legacy"), [143])
    XCTAssertEqual(try FundingCapabilities.enabledChains(status: 200,
      body: #"{"fundingContractVersion":2,"fundingChainIds":[8453,42161],"ethereumEnabled":null}"#), [8453, 42161])
    XCTAssertThrowsError(try FundingCapabilities.enabledChains(status: 200,
      body: #"{"fundingContractVersion":2,"fundingChainIds":[43114]}"#,
      nativeChainIds: [143, 8453, 42161, 43114]))
  }

  func testNewWithdrawalRequiresMatchingContractAndValidFundingAdmission() throws {
    let withdrawal = v3.replacingOccurrences(
      of: #"{"fundingContractVersion":3"#,
      with: #"{"confidentialWithdrawalContractVersion":2,"fundingContractVersion":3"#)
    XCTAssertEqual(
      try FundingCapabilities.enabledChains(
        status: 200, body: withdrawal,
        requiresWithdrawal: true), [143, 8453, 42161, 43114])
    let disabled = withdrawal.replacingOccurrences(of: ",43114]", with: "]")
      .replacingOccurrences(of: #","43114":"biconomy-permit""#, with: "")
    XCTAssertEqual(
      try FundingCapabilities.enabledChains(
        status: 200, body: disabled,
        requiresWithdrawal: true), [143, 8453, 42161])
    for body in [
      v3, withdrawal.replacingOccurrences(of: "Version\":2", with: "Version\":1"),
      #"{"confidentialWithdrawalContractVersion":2,"fundingContractVersion":2,"fundingChainIds":[43114]}"#,
    ] {
      XCTAssertThrowsError(
        try FundingCapabilities.enabledChains(
          status: 200, body: body,
          requiresWithdrawal: true))
    }
    XCTAssertThrowsError(
      try FundingCapabilities.enabledChains(
        status: 404, body: "legacy",
        requiresWithdrawal: true))
  }

  func testMalformedOrMismatchedTransportsNeverPartiallyAdmitSources() throws {
    for body in [
      v3.replacingOccurrences(of: "biconomy-permit", with: "pimlico-7702"),
      v3.replacingOccurrences(of: #","43114":"biconomy-permit""#, with: ""),
      v3.replacingOccurrences(of: #""fundingTransports":{"#, with: #""fundingTransports":{"1":"pimlico-7702","#),
      v3.replacingOccurrences(of: "[143,8453,42161,43114]", with: "[143,143,42161,43114]"),
      v3.replacingOccurrences(of: "[143,8453,42161,43114]", with: "[143,8453,42161,true]"),
      v3.replacingOccurrences(of: "[143,8453,42161,43114]", with: "[143,8453,42161,1]"),
      v3.replacingOccurrences(of: #""fundingContractVersion":3"#, with: #""fundingContractVersion":4"#),
      #"{"fundingContractVersion":3,"fundingChainIds":[],"fundingTransports":{}}"#,
    ] {
      XCTAssertThrowsError(try FundingCapabilities.enabledChains(status: 200, body: body))
    }
    for status: UInt16 in [0, 400, 401, 500, 503] {
      XCTAssertThrowsError(try FundingCapabilities.enabledChains(status: status, body: v3))
    }
  }
}
