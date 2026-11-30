import XCTest

@testable import GizuStoredSignerNative

final class StoredSwapHTTPTests: XCTestCase {
  func testFundingCapabilityGetNegotiatesVersionThreeThroughExistingTransport() throws {
    let request = try XCTUnwrap(StoredSwapHTTP.request("GET", "https://api.gizu.io/v1/funding/capabilities", nil))
    XCTAssertEqual(request.httpMethod, "GET")
    XCTAssertNil(request.httpBody)
    XCTAssertEqual(request.value(forHTTPHeaderField: "x-gizu-funding-contract"), "3")
  }

  func testCapabilityNegotiationDoesNotChangeOtherRequestsOrAllowQueryRoutes() throws {
    let post = try XCTUnwrap(StoredSwapHTTP.request("POST", "https://api.gizu.io/v1/funding/43114/plan", "{}"))
    XCTAssertEqual(post.httpBody, Data("{}".utf8))
    XCTAssertEqual(post.value(forHTTPHeaderField: "Content-Type"), "application/json")
    XCTAssertNil(post.value(forHTTPHeaderField: "x-gizu-funding-contract"))
    XCTAssertNil(StoredSwapHTTP.request("DELETE", "https://api.gizu.io/v1/funding/capabilities", nil))
    XCTAssertNil(StoredSwapHTTP.request("GET", "https://api.gizu.io/v1/funding/capabilities?version=3", nil))
    XCTAssertNil(StoredSwapHTTP.request("GET", "http://example.com/v1/funding/capabilities", nil))
  }
}
