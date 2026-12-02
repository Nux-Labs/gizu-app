import XCTest

@testable import GizuStoredSignerNative

final class EarnVaultPortfolioTests: WalletTestCase {
  private final class Observer: MainnetPortfolioRPC {
    let chain: Int
    var held = 25
    var fail = false
    let token = "0x" + String(repeating: "9", count: 40)
    let hash = "0x" + String(repeating: "a", count: 64)
    init(_ chain: Int) { self.chain = chain }

    func calls(_ requests: [PortfolioRequest]) async throws -> [Any] {
      func word(_ value: Int) -> String {
        let hex = String(value, radix: 16)
        return "0x" + String(repeating: "0", count: 64 - hex.count) + hex
      }
      return try requests.map { request in
        switch request.method {
        case "eth_chainId": return "0x" + String(chain, radix: 16)
        case "eth_getBlockByNumber": return ["number": "0x64", "hash": hash]
        case "eth_call":
          guard !fail, let call = request.params[0] as? [String: String], let data = call["data"],
            let pin = request.params[1] as? [String: Any], pin["blockHash"] as? String == hash,
            pin["requireCanonical"] as? Bool == true else { throw WalletFailure.unavailable }
          switch String(data.prefix(10)) {
          case "0x38d52e0f": return "0x" + (try EarnValues.addressWord(token))
          case "0x313ce567": return word(call["to"] == token ? 8 : 18)
          case "0x70a08231": return word(held)
          case "0x4cdad506":
            XCTAssertEqual(data.dropFirst(10), word(held).dropFirst(2))
            return word(2 * held)
          default: throw WalletFailure.invalid
          }
        default: throw WalletFailure.invalid
        }
      }
    }
  }

  func testAllSixChainsReadEachSlotAtCanonicalBlockAndKeepUnknownCoverage() async throws {
    let url = Bundle.module.url(forResource: "portfolio-vault-cycles", withExtension: "json",
      subdirectory: "Fixtures")!
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(repeating: 0, count: 32),
      verified: true, earnChain: 8453, earnCycleIndex: 7, earnCycles: String(contentsOf: url, encoding: .utf8))
    defer { wallet.close() }
    let store = try storage()
    let cache = FundingPortfolioCache(store: store, walletId: id, generation: id)
    let chains = [1, 4663, 143, 8453, 42161, 43114]
    let transports = Dictionary(uniqueKeysWithValues: chains.map { ($0, Observer($0)) })
    func read() async throws -> [[String: Any]] {
      try await EarnVaultPortfolio.positions(wallet, fundingRPC: { transports[$0]! }, clock: { 123 }, cache: cache)
    }
    let first = try await read()
    XCTAssertEqual(Set(first.compactMap { $0["chainId"] as? Int }), Set(chains))
    XCTAssertEqual(Set(first.compactMap { $0["assetId"] as? String }).count, 7)
    XCTAssertTrue(first.allSatisfy { $0["shareAtoms"] as? String == "25" && $0["decimals"] as? Int == 8 &&
      $0["shareDecimals"] as? Int == 18 && $0["valueUsdcAtoms"] is NSNull })
    XCTAssertEqual(first.filter { $0["chainId"] as? Int == 8453 }.compactMap {
      ($0["underlyingAtoms"] as? String).flatMap(Int.init) }.reduce(0, +), 100)
    transports[143]?.fail = true
    for transport in transports.values { transport.held = 9 }
    let later = try await read()
    XCTAssertTrue(later.filter { $0["chainId"] as? Int != 143 }.allSatisfy {
      $0["shareAtoms"] as? String == "9" && $0["underlyingAtoms"] as? String == "18" })
    let unknown = try XCTUnwrap(later.first { $0["chainId"] as? Int == 143 })
    XCTAssertEqual(unknown["complete"] as? Bool, false)
    XCTAssertTrue(unknown["underlyingAtoms"] is NSNull)
    XCTAssertEqual(unknown["observedUnderlyingAtoms"] as? String, "50")
  }
}
