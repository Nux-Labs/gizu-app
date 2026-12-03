import XCTest

@testable import GizuStoredSignerNative

private struct SweepRPC: MainnetPortfolioRPC {
  let call: ([PortfolioRequest]) throws -> [Any]
  func calls(_ requests: [PortfolioRequest]) async throws -> [Any] { try call(requests) }
}

final class SwapAssetSweepTests: WalletTestCase {
  let token = "0x" + String(repeating: "a", count: 40)
  let other = "0x" + String(repeating: "b", count: 40)
  private let word = SwapAssetSweep.word

  private func response(_ values: [(Bool, String)]) -> String {
    var offsets = ""
    var entries = ""
    for (ok, data) in values {
      offsets += word(values.count * 32 + entries.count / 2)
      entries += word(ok ? 1 : 0) + word(64) + word(data.count / 2) + data
      entries += String(repeating: "0", count: (64 - data.count % 64) % 64)
    }
    return "0x" + word(32) + word(values.count) + offsets + entries
  }

  func testRestoredWalletDiscoversBothChainsAndHomeReadsExactBalances() async throws {
    let store = try storage()
    let backup = try WalletRecord(
      id: id, credential: credential(), entropy: Data(0..<32), verified: true,
      roleRegistry: #"{"version":1,"nextRecipient":7}"#, earnCycles: #"[{"withdrawalIndex":6}]"#)
    try store.restore(backup)
    let record = try store.load()
    let eligible = try deriveAccountAddressRange(entropy: record.entropy, start: 3, count: 3).map {
      $0.lowercased()
    }
    let excluded = try deriveAccountAddressRange(entropy: record.entropy, start: 6, count: 1)[0]
      .lowercased()
    let ledger = SwapPortfolioStore(store: store, record: record)
    for chain in SwapChain.allCases {
      var requests = 0
      let rpc = SweepRPC { calls in
        if calls.first?.method == "eth_chainId" { return [chain.hexId, "0x42"] }
        requests += 1
        XCTAssertEqual(calls.count, 1)
        let req = calls[0]
        XCTAssertEqual(req.params[1] as? String, "0x42")
        let payload = try XCTUnwrap(req.params[0] as? [String: String])
        XCTAssertEqual(payload["to"], "0xca11bde05977b3631167028862be2a173976ca11")
        let data = try XCTUnwrap(payload["data"])
        XCTAssertTrue(data.hasPrefix("0xbce38bd7" + self.word(0) + self.word(64)))
        XCTAssertFalse(data.contains(excluded.dropFirst(2)))
        for address in eligible { XCTAssertTrue(data.contains(address.dropFirst(2))) }
        var values = [(true, self.word(4)), (true, self.word(0)), (true, self.word(2))]
        if data.contains(self.other.dropFirst(2)) {
          values += [(false, ""), (true, "01"), (true, self.word(0))]
        }
        return [self.response(values)]
      }
      let sweep = SwapAssetSweep(chain: chain, rpc: rpc)
      let result = try await sweep.discover(
        store: store, catalogue: [token, other, token.uppercased()], now: 100)
      XCTAssertEqual(result["added"] as? [String], [token])
      let skipped = try await sweep.discover(store: store, catalogue: [token], now: 101)
      XCTAssertEqual(skipped["swept"] as? Bool, false)
      XCTAssertEqual(requests, 1)
      let rows = try await sweep.ownedRows(ledger: ledger, holders: eligible, now: 102)
      XCTAssertEqual(rows.first?["balanceAtoms"] as? String, "6")
      XCTAssertEqual(rows.first?["assetId"] as? String, "\(chain.rawValue):\(token)")
      let stale = try await SwapAssetSweep(
        chain: chain, rpc: SweepRPC { _ in throw URLError(.timedOut) }
      )
      .ownedRows(ledger: ledger, holders: eligible, now: 103)
      XCTAssertEqual(stale.first?["observedAtoms"] as? String, "6")
      XCTAssertEqual(stale.first?["complete"] as? Bool, false)
      let state = try ledger.discovery.state(chain)
      XCTAssertTrue(state.due(99))
      XCTAssertTrue(state.due(86_400_100))
      XCTAssertFalse(state.due(86_400_099))
      let retry = try await sweep.discover(store: store, catalogue: [token], now: 86_400_100)
      XCTAssertEqual(retry["added"] as? [String], [])
      XCTAssertEqual(requests, 2)
    }
    // Exercise the native method backing the Home refresh, including offline USDC sources.
    let offline = SweepRPC { _ in throw URLError(.notConnectedToInternet) }
    let home = MainnetPortfolio(
      rpc: offline,
      fundingRPC: { id in
        SweepRPC { calls in
          guard let chain = SwapChain(rawValue: UInt64(id)) else {
            throw URLError(.notConnectedToInternet)
          }
          if calls.count == 2 && calls[1].method == "eth_blockNumber" {
            return [chain.hexId, "0x42"]
          }
          guard calls.first?.method == "eth_call" else { throw URLError(.notConnectedToInternet) }
          return [
            self.response([(true, self.word(4)), (true, self.word(0)), (true, self.word(2))])
          ]
        }
      })
    let portfolio = try await home.read(store: store)
    let assets = try XCTUnwrap(portfolio["ownedAssets"] as? [[String: Any]])
    let stocks = assets.filter { $0["token"] as? String == token }
    XCTAssertEqual(
      Set(stocks.compactMap { $0["assetId"] as? String }), ["4663:\(token)", "8453:\(token)"])
    XCTAssertTrue(stocks.allSatisfy { $0["balanceAtoms"] as? String == "6" })
    XCTAssertThrowsError(try ledger.chainOf(token))
    XCTAssertFalse(try store.files.exists("gizu-holdings-\(record.journalId).enc"))
  }

  func testMulticallBatchesStayWithinTransportLimitAndPreserveTokenOrder() async throws {
    let targets = (0..<501).map { "0x" + String(word($0).suffix(40)) }
    var batches = [[Int]]()
    var next = 0
    let sweep = SwapAssetSweep(
      chain: .base,
      rpc: SweepRPC { calls in
        if calls.first?.method == "eth_chainId" { return ["0x2105", "0x123"] }
        var counts = [Int]()
        let results = try calls.map { call -> String in
          let data = try XCTUnwrap((call.params[0] as? [String: String])?["data"])
          let count = try XCTUnwrap(Int(data.dropFirst(138).prefix(64), radix: 16))
          counts.append(count)
          XCTAssertEqual(data.count, 202 + count * (64 + 320))
          XCTAssertEqual(call.params[1] as? String, "0x123")
          return self.response(
            (0..<count).map { _ in
              defer { next += 1 }
              return (true, self.word(next))
            })
        }
        batches.append(counts)
        return results
      })
    let values = try await sweep.observe(tokens: targets, holders: [other])
    XCTAssertEqual(batches, [[250, 250], [1]])
    XCTAssertEqual(values.map(\.atoms), (0..<501).map(String.init))
  }

  func testValidationAndReplacementDuringRPCLeaveNewWalletDue() async throws {
    let store = try storage()
    let initial = try WalletRecord(
      id: id, credential: credential(), entropy: Data(0..<32), verified: true,
      roleRegistry: #"{"version":1,"nextRecipient":4}"#)
    try store.create(initial)
    let replacement = try WalletRecord(
      id: id, credential: credential(), entropy: initial.entropy,
      verified: true, journalId: UUID().uuidString)
    let sweep = SwapAssetSweep(
      chain: .base,
      rpc: SweepRPC { calls in
        if calls.first?.method == "eth_chainId" { return ["0x2105", "0x7"] }
        try store.save(replacement)
        return [self.response([(true, self.word(1))])]
      })
    do {
      _ = try await sweep.discover(store: store, catalogue: [token])
      XCTFail()
    } catch {}
    XCTAssertTrue(
      try SwapPortfolioStore(store: store, record: replacement).discovery.state(.base).due(100))
    let unreachable = SwapAssetSweep(
      chain: .base,
      rpc: SweepRPC { _ in
        XCTFail()
        throw WalletFailure.invalid
      })
    for (tokens, holders) in [
      ([token], ["0x12"]), (Array(repeating: token, count: 4097), []),
      (Array(repeating: token, count: 1001), Array(repeating: other, count: 40)),
    ] {
      do {
        _ = try await unreachable.observe(tokens: tokens, holders: holders)
        XCTFail()
      } catch {}
    }
    XCTAssertThrowsError(
      try SwapAssetSweep.balances("0x" + word(32) + word(1) + word(1000), count: 1))
  }
}
