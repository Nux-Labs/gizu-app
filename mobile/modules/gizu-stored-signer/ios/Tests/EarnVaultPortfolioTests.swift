import XCTest

@testable import GizuStoredSignerNative

final class EarnVaultPortfolioTests: WalletTestCase {
  private final class Observer: MainnetPortfolioRPC {
    let chain: Int
    var held = 25
    var fail = false
    var ownersRead = [String]()
    var assetDecimals = 8
    var token = "0x" + String(repeating: "9", count: 40)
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
          case "0x313ce567": return word(call["to"] == token ? assetDecimals : 18)
          case "0x70a08231":
            ownersRead.append("0x" + data.suffix(40))
            return word(held)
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

  func testRestoredLegacyEthereumPositionsAggregateOnceAndKeepLastGoodBalance() async throws {
    for cycles in ["[]", #"[{"chainId":1,"cycleIndex":1},{"chainId":1,"cycleIndex":2,"distribution":{"weightsBps":[4000,6000]}},{"chainId":4663,"cycleIndex":3}]"#] {
      let backup = try WalletRecord(id: id, credential: credential(), entropy: Data(0..<32),
        verified: true, earnChain: 1, earnCycleIndex: 1, earnCycles: cycles)
      let store = try storage()
      try store.restore(backup)
      let restored = try store.load()
      defer { backup.close(); restored.close() }
      let cache = FundingPortfolioCache(store: store, walletId: id, generation: restored.journalId)
      let rpc = Observer(1)
      rpc.token = EarnValues.usdc.lowercased()
      rpc.assetDecimals = 6
      var expected = try deriveEarnCycleAddresses(entropy: restored.entropy, chainId: 1, cycleIndex: 1)
      if cycles != "[]" {
        expected += try deriveEarnDistributionAddresses(entropy: restored.entropy, chainId: 1,
          cycleIndex: 2, count: 2)
      }
      func read() async throws -> [String: Any] {
        let rows = try await EarnVaultPortfolio.positions(restored, fundingRPC: { chain in
          return chain == 1 ? rpc : Observer(chain)
        }, clock: { 123 }, cache: cache)
        XCTAssertEqual(rows.compactMap { $0["chainId"] as? Int }, cycles == "[]" ? [1] : [1, 4663])
        return try XCTUnwrap(rows.first)
      }
      rpc.fail = true
      let unavailable = try await read()
      XCTAssertTrue(unavailable["underlyingAtoms"] is NSNull)
      XCTAssertTrue(unavailable["observedUnderlyingAtoms"] is NSNull)
      rpc.fail = false
      let fresh = try await read()
      XCTAssertEqual(rpc.ownersRead.sorted(), expected.map { $0.lowercased() }.sorted())
      XCTAssertEqual(fresh["assetId"] as? String, "1:" + EarnValues.vault.lowercased())
      XCTAssertEqual(fresh["shareAtoms"] as? String, String(expected.count * 25))
      XCTAssertEqual(fresh["valueUsdcAtoms"] as? String, String(expected.count * 50))
      XCTAssertNil(fresh["vault"])
      XCTAssertEqual(fresh["readOnly"] as? Bool, true)
      rpc.fail = true
      let stale = try await read()
      XCTAssertEqual(stale["stale"] as? Bool, true)
      XCTAssertTrue(stale["valueUsdcAtoms"] is NSNull)
      XCTAssertEqual(stale["observedUnderlyingAtoms"] as? String, String(expected.count * 50))
      rpc.fail = false
      rpc.held = 0
      let empty = try await read()
      XCTAssertEqual(empty["valueUsdcAtoms"] as? String, "0")
      XCTAssertTrue(try store.load().earnRecoveryRequired)
    }
  }

  func testOriginalRobinhoodAllocationReportsOnlyObservedShares() async throws {
    let store = try storage(), owner = try record(verified: true)
    defer { owner.close() }
    try store.save(owner)
    let plan = try RobinhoodAllocation(walletId:owner.id,budget:"990001",cycle:1,weights:[2500,7500])
    try store.saveRobinhoodAllocation(owner,plan:plan)
    let wallet = try store.load()
    defer { wallet.close() }
    let rpc = Observer(4663)
    rpc.token = SwapChain.robinhood.payoutToken
    rpc.assetDecimals = 6
    func position() async throws -> [String:Any] {
      let rows = try await EarnVaultPortfolio.positions(wallet, fundingRPC: { chain in
        XCTAssertEqual(chain,4663)
        return rpc
      }, clock: { 123 })
      return try XCTUnwrap(rows.first)
    }
    rpc.held = 0
    let unfunded = try await position()
    XCTAssertEqual(unfunded["shareAtoms"] as? String,"0")
    XCTAssertEqual(unfunded["readOnly"] as? Bool,true)
    rpc.held = 25
    let funded = try await position()
    XCTAssertEqual(funded["shareAtoms"] as? String,"50")
    XCTAssertEqual(funded["underlyingAtoms"] as? String,"100")
    rpc.fail = true
    let unknown = try await position()
    XCTAssertTrue(unknown["shareAtoms"] is NSNull)
  }

  func testAndroidRobinhoodBackupAggregatesLegacyAndDistributedWalletsOnce() async throws {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "android-robinhood-earn-backup",
      withExtension: "json", subdirectory: "Fixtures"))
    let backup = try StoredBackupCodec.decrypt(Data(contentsOf: url), prf: Data(repeating: 7, count: 32))
    defer { backup.close() }
    let store = try storage()
    try store.restore(backup)
    let restored = try store.load()
    defer { restored.close() }
    let rpc = Observer(4663)
    rpc.token = SwapChain.robinhood.payoutToken
    rpc.assetDecimals = 6
    let cache = FundingPortfolioCache(store: store, walletId: restored.id, generation: restored.journalId)
    func read() async throws -> [String: Any] {
      let rows = try await EarnVaultPortfolio.positions(restored, fundingRPC: { chain in
        XCTAssertEqual(chain, 4663)
        return rpc
      }, clock: { 123 }, cache: cache)
      XCTAssertEqual(rows.count, 1)
      return try XCTUnwrap(rows.first)
    }
    rpc.fail = true
    let missing = try await read()
    XCTAssertTrue(missing["observedUnderlyingAtoms"] is NSNull)
    rpc.fail = false
    let fresh = try await read()
    // From Android's ownedEarnCycleAddresses for both cycles in the encrypted fixture.
    let androidOwners = [
      "0x70dd60e0a33ed4687fbee90c3f2bc3df891633b0",
      "0xc72495c267e26a9fcecc8d9c123f51ebd7105231",
      "0xd039a4385e6f0fe83c62fe3bc7dc74ccadb4e388",
      "0x400cb4ebe50c6ef5d7aecda49e832baca727e255",
      "0xec9ca3e6b8e36658940f890f07f3c3558b9f8bb8",
      "0x259a8a600457481d282558239a5f8b209d2681f0",
    ]
    XCTAssertEqual(rpc.ownersRead.sorted(), androidOwners.sorted())
    XCTAssertEqual(fresh["assetId"] as? String, "4663:" + EarnValues.robinhoodVault)
    XCTAssertEqual(fresh["symbol"] as? String, "USDG")
    XCTAssertEqual(fresh["shareAtoms"] as? String, String(androidOwners.count * 25))
    XCTAssertEqual(fresh["underlyingAtoms"] as? String, String(androidOwners.count * 50))
    XCTAssertTrue(fresh["valueUsdcAtoms"] is NSNull)
    XCTAssertEqual(fresh["readOnly"] as? Bool, true)
    rpc.fail = true
    let stale = try await read()
    XCTAssertEqual(stale["stale"] as? Bool, true)
    XCTAssertTrue(stale["underlyingAtoms"] is NSNull)
    XCTAssertEqual(stale["observedUnderlyingAtoms"] as? String, String(androidOwners.count * 50))
    XCTAssertEqual(stale["shareDecimals"] as? Int, 18)
    rpc.fail = false
    rpc.held = 0
    let empty = try await read()
    XCTAssertEqual(empty["complete"] as? Bool, true)
    XCTAssertEqual(empty["underlyingAtoms"] as? String, "0")
    XCTAssertTrue(restored.earnRecoveryRequired)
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
