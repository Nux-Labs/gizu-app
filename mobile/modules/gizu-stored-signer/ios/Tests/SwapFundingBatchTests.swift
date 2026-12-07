import XCTest

@testable import GizuStoredSignerNative

final class SwapFundingBatchTests: WalletTestCase {
  private let target = "0x12f190a9f9d7d37a250758b26824b97ce941bf54"
  private let gateway = "https://api.gizu.io"

  /// Synthetic permit/root/receipt vectors, never a funded execution or provider signature.
  private func avalancheParent(
    _ fixture: String, extraSource: Bool = false, legacyPrivate: Bool = false
  ) throws -> (
    WalletStorage, WalletRecord, StoredSwapFile, SwapFundingBatch
  ) {
    let store = try storage()
    let wallet = try WalletRecord(id: id, credential: credential(), entropy: Data(repeating: 7, count: 32),
      verified: true, roleRegistry: #"{"version":1,"nextRecipient":6}"#)
    try store.create(wallet)
    let prefix = legacyPrivate ? "avalanche-synthetic-" : "base-private-avalanche-synthetic-"
    let path = try XCTUnwrap(
      Bundle.module.url(
        forResource: prefix + fixture,
        withExtension: "json", subdirectory: "Fixtures"))
    let state = String(decoding: try Data(contentsOf: path), as: UTF8.self)
    let root = try swapObject(state)
    let owner = root["source"] as! String
    var sources = [SwapFundingChild(sourceId: "43114:\(owner)", sourceChainId: 43114,
      token: try fundingUsdc(43114), sourceIndex: 1, address: owner, budgetAtoms: "10000000",
      balanceAtoms: "10000000", state: state, operationId: root["id"] as? String)]
    if extraSource {
      sources.append(SwapFundingChild(sourceId: "8453:\(owner)", sourceChainId: 8453,
        token: try fundingUsdc(8453), sourceIndex: 1, address: owner,
        budgetAtoms: "1000000", balanceAtoms: "10000000"))
    }
    let parent = SwapFundingBatch(operationId: "avalanche_parent", generation: wallet.journalId,
      target: target, chainId: 4663, budgetAtoms: extraSource ? "16000000" : "15000000",
      approvedExistingPrivateAtoms: "5000000", recipientIndices: [3, 4, 5],
      weights: [3000, 3000, 4000], sources: sources, reviewed: true)
    let ledger = FundingReservations(store: store, record: wallet)
    try ledger.reserve(parentId: parent.operationId, sources: sources.map {
      ["sourceId": $0.sourceId, "sourceChainId": $0.sourceChainId, "token": $0.token,
        "address": $0.address, "budgetAtoms": $0.budgetAtoms, "balanceAtoms": $0.balanceAtoms]
    })
    let saved = StoredSwapFile(store: store, record: wallet)
    try saved.saveBatch(parent, state: state, fundingAddress: owner)
    return (store, wallet, saved, parent)
  }

  @MainActor func testCatalogueRetainsSignedBatchAndReservationsAcrossRestore() async throws {
    let (store, wallet, _, parent) = try avalancheParent("signed", extraSource: true)
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    let revision = try await writer.sync {}
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let archive = try await crypto.read(minimumRevision: revision) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    let swap = try XCTUnwrap(snapshot.history.first { $0.domain == "gizu-swap" })
    let payload = try swapObject(swap.data)
    XCTAssertEqual(payload["state"] as? String, parent.sources[0].state)
    let batch = try XCTUnwrap(payload["batch"] as? [String: Any])
    XCTAssertEqual((batch["sources"] as? [Any])?.count, 2)
    let ledger = try XCTUnwrap(snapshot.history.first { $0.domain == "gizu-funding-reservations" })
    XCTAssertEqual((try swapObject(ledger.data)["entries"] as? [Any])?.count, 2)
    let restored = try storage()
    try restored.restore(wallet, catalogue: archive)
    XCTAssertEqual(try restored.recoveredSwapPhase(restored.load()), "FUNDING")
    XCTAssertThrowsError(try restored.requireReconciledCatalogue())
  }

  @MainActor func testAutomaticCheckpointBlocksSignedSubmissionAndRestoresExactOperation() async throws {
    let (store, wallet, saved, original) = try avalancheParent("signed")
    defer { wallet.close() }
    let remote = CatalogueServer()
    let checkpoint: @MainActor () async throws -> Void = {
      try await WalletCatalogueWriter.syncIfEnrolled(store: store, walletId: saved.walletId, generation: saved.generation, remote: remote) {}
    }
    try await checkpoint()
    XCTAssertTrue(remote.objects.isEmpty)

    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: remote)
    _ = try await writer.sync {}
    let catalogue = try WalletCatalogue(entropy: wallet.entropy)
    var parent = original
    var root = try swapObject(XCTUnwrap(parent.sources[0].state))
    root["step"] = ["step": "fundingSubmit"]
    let state = String(decoding: try JSONSerialization.data(withJSONObject: root), as: UTF8.self)
    parent.sources[0].state = state
    try saved.saveBatch(parent, state: state, fundingAddress: parent.sources[0].address)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway,
      transport: { _, _, _ in XCTFail("Sent a request before acknowledgement"); return (0, "") })
    try engine.restore()
    remote.loseAck = catalogue.locator
    do {
      _ = try await engine.advance(checkpoint: checkpoint)
      XCTFail("Expected the lost acknowledgement to stop transport")
    } catch WalletFailure.unavailable {}
    let persisted = try XCTUnwrap(try saved.load()?["state"] as? String)
    let archive = try await catalogue.read(minimumRevision: 2) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: archive.snapshot)
    let swap = try XCTUnwrap(snapshot.history.first { $0.domain == "gizu-swap" })
    XCTAssertEqual(try swapObject(swap.data)["state"] as? String, persisted)
    let signed = try XCTUnwrap((root["data"] as? NSDictionary)?["signedOperation"] as? NSArray)
    XCTAssertEqual((try swapObject(persisted)["data"] as? NSDictionary)?["signedOperation"] as? NSArray, signed)

    var urls: [String] = []
    let resumed = StoredSwapEngine(storage: store, saved: saved, gateway: gateway,
      transport: { _, url, _ in
        urls.append(url)
        withUnsafeCurrentTask { $0?.cancel() }
        return (0, "")
      })
    try resumed.restore()
    try resumed.retry()
    let task = Task { try await resumed.advance(checkpoint: checkpoint) }
    do { _ = try await task.value; XCTFail("Expected cancellation after the status lookup") }
    catch is CancellationError {}
    XCTAssertEqual(urls.count, 1)
    XCTAssertTrue(urls.first?.hasSuffix("/receipt") == true)
    XCTAssertNil(try writer.state().pending)
  }

  func testAvalanchePendingPermitRootAndBaselineStayStickyAfterRestartAndCancel() throws {
    let (store, wallet, saved, parent) = try avalancheParent("signed")
    defer { wallet.close() }
    let source = parent.sources[0]
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try engine.restore()
    try engine.cancel()
    XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
      chainId: 43114, owner: source.address), "10000000")
    let after = try saved.load()!["state"] as! String
    let beforeData = try swapObject(source.state!)["data"] as! NSDictionary
    let afterData = try swapObject(after)["data"] as! NSDictionary
    for key in ["signedOperation", "privateBaseline", "preparedPermit", "permitState"] {
      XCTAssertEqual(afterData[key] as? NSObject, beforeData[key] as? NSObject)
    }
    XCTAssertNotEqual(try engine.view()["phase"] as? String, "CANCELLED")
  }

  func testLegacyPrivateSignedPermitIsRejectedWithoutDiscardingTheStoredPlan() throws {
    let (store, wallet, saved, parent) = try avalancheParent("signed", legacyPrivate: true)
    defer { wallet.close() }
    let source = parent.sources[0]
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    XCTAssertThrowsError(try engine.restore())
    XCTAssertThrowsError(try assertCashoutCanStart(store: store, record: wallet))
    XCTAssertEqual(try saved.load()?["state"] as? String, source.state)
    XCTAssertEqual(
      try FundingReservations(store: store, record: wallet).reservedAtoms(
        chainId: 43114, owner: source.address), "10000000")
  }

  func testAvalancheCanonicalFailedSourceRetiresWithoutPrivateCreditOrUnsignedSibling() throws {
    let (store, wallet, saved, parent) = try avalancheParent("reverted", extraSource: true)
    defer { wallet.close() }
    let source = parent.sources[0]
    let cache = FundingPortfolioCache(store: store, walletId: wallet.id, generation: wallet.journalId)
    try cache.save(FundingNetworkSnapshot(balances: [source.address: "10000000"],
      checkedAt: 123, block: "0x1"), chain: 43114)
    try cache.save(FundingNetworkSnapshot(balances: [source.address: "3000000"],
      checkedAt: 123, block: "0x1"), chain: 143)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try engine.restore()
    XCTAssertEqual(try engine.view()["phase"] as? String, "CANCELLED")
    XCTAssertEqual(try engine.view()["pausedCode"] as? String, "FUNDING_FAILED")
    XCTAssertEqual(try engine.view()["sourceReverted"] as? Bool, true)
    let ledger = FundingReservations(store: store, record: wallet)
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 43114, owner: source.address), "0")
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 8453, owner: source.address), "0")
    XCTAssertNil(try cache.load(chain: 43114)?.balances[source.address])
    XCTAssertEqual(try cache.load(chain: 143)?.balances[source.address], "3000000")
    let persisted = try saved.load()!["batch"] as! [String: Any]
    XCTAssertNil(persisted["downstreamState"])
    let child = (persisted["sources"] as! [[String: Any]])[0]
    XCTAssertNil(child["creditedAtoms"])
    XCTAssertEqual(child["state"] as? String, source.state)
    try cache.save(FundingNetworkSnapshot(balances: [source.address: "2000000"],
      checkedAt: 456, block: "0x2"), chain: 43114)
    let resumed = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try resumed.restore()
    try resumed.cancel()
    XCTAssertEqual(try cache.load(chain: 43114)?.balances[source.address], "2000000")
    XCTAssertNil((try saved.load()!["batch"] as! [String: Any])["downstreamState"])
  }

  /// Preserve the real signed permit and baseline; only the confirmed provider outcome changes.
  private func fundingOutcomeParent(_ outcome: String) throws -> (
    WalletStorage, WalletRecord, StoredSwapFile, SwapFundingBatch
  ) {
    let (store, wallet, saved, original) = try avalancheParent("signed", extraSource: true)
    var parent = original
    var root = try swapObject(XCTUnwrap(parent.sources[0].state))
    root["step"] = ["step": "credit"]
    root["paused"] = outcome == "REFUNDED" ? "FUNDING_REFUNDED" : "FUNDING_ROUTE_FAILED"
    if outcome == "REFUNDED" {
      var data = try XCTUnwrap(root["data"] as? [String: Any])
      data["fundingRefunded"] = true
      root["data"] = data
    }
    let state = String(decoding: try JSONSerialization.data(withJSONObject: root), as: UTF8.self)
    _ = try SwapOperation.restore(state: state, gateway: gateway)
    parent.sources[0].state = state
    try saved.saveBatch(parent, state: state, fundingAddress: parent.sources[0].address)
    return (store, wallet, saved, parent)
  }

  func testConfirmedRefundRetiresSignedSourceAndUnsignedSiblingWithoutCreditOrReplay() async throws {
    let (store, wallet, saved, original) = try fundingOutcomeParent("REFUNDED")
    defer { wallet.close() }
    let source = original.sources[0]
    let cache = FundingPortfolioCache(store: store, walletId: wallet.id, generation: wallet.journalId)
    let other = "0x2000000000000000000000000000000000000002"
    try cache.save(FundingNetworkSnapshot(balances: [source.address: "10000000", other: "3000000"],
      checkedAt: 123, block: "0x1"), chain: 43114)
    try cache.save(FundingNetworkSnapshot(balances: [source.address: "4000000"],
      checkedAt: 123, block: "0x1"), chain: 143)
    let ledger = FundingReservations(store: store, record: wallet)
    for replay in 0..<2 {
      let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway,
        transport: { _, _, _ in
          XCTFail("Confirmed refund must never replay signed funding")
          withUnsafeCurrentTask { $0?.cancel() }
          return (0, "")
        })
      try engine.restore()
      try engine.cancel()
      try engine.retry()
      let task = Task { try await engine.advance() }
      do { _ = try await task.value } catch is CancellationError {}
      let view = try engine.view()
      XCTAssertEqual(view["phase"] as? String, "CANCELLED")
      XCTAssertEqual(view["sourceRefunded"] as? Bool, true)
      XCTAssertEqual(view["confirmedFundingSources"] as? Int, 0)
      XCTAssertEqual(view["fundedAtoms"] as? String, "0")
      XCTAssertEqual(try ledger.reservedAtoms(chainId: 43114, owner: source.address), "0")
      XCTAssertEqual(try ledger.reservedAtoms(chainId: 8453, owner: source.address), "0")
      let parent = try JSONDecoder().decode(SwapFundingBatch.self,
        from: JSONSerialization.data(withJSONObject: saved.load()!["batch"] as Any))
      XCTAssertTrue(parent.cancelRequested)
      XCTAssertEqual(parent.recipientIndices, [3, 4, 5])
      XCTAssertEqual(parent.weights, [3000, 3000, 4000])
      XCTAssertEqual(parent.approvedExistingPrivateAtoms, "5000000")
      XCTAssertNil(parent.fundedAtoms)
      XCTAssertNil(parent.downstreamState)
      XCTAssertNil(parent.sources[0].creditedAtoms)
      XCTAssertEqual(parent.sources[0].originObservationInvalidated, true)
      XCTAssertEqual(try swapObject(XCTUnwrap(parent.sources[0].state))["data"] as? NSDictionary,
        try swapObject(XCTUnwrap(source.state))["data"] as? NSDictionary)
      XCTAssertEqual(try cache.load(chain: 143)?.balances[source.address], "4000000")
      if replay == 0 {
        XCTAssertNil(try cache.load(chain: 43114)?.balances[source.address])
        XCTAssertEqual(try cache.load(chain: 43114)?.balances[other], "3000000")
        try cache.save(FundingNetworkSnapshot(balances: [source.address: "2000000"],
          checkedAt: 456, block: "0x2"), chain: 43114)
      } else {
        XCTAssertEqual(try cache.load(chain: 43114)?.balances[source.address], "2000000")
      }
    }
  }

  func testLiveRefundStatusIsPersistedBeforeRetiringTheParent() async throws {
    let (store, wallet, saved, original) = try fundingOutcomeParent("FAILED")
    defer { wallet.close() }
    let source = original.sources[0]
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway,
      transport: { method, url, _ in
        XCTAssertEqual(method, "POST")
        XCTAssertTrue(url.hasSuffix("/aurora/status"))
        return (200, #"{"status":"REFUNDED"}"#)
      })
    try engine.restore()
    try engine.unlock(record: wallet)
    try engine.retry()
    _ = try await engine.advance()
    XCTAssertEqual(try engine.view()["phase"] as? String, "CANCELLED")
    XCTAssertEqual(try engine.view()["sourceRefunded"] as? Bool, true)
    let ledger = FundingReservations(store: store, record: wallet)
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 43114, owner: source.address), "0")
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 8453, owner: source.address), "0")
    let state = try swapObject(saved.load()!["state"] as! String)
    XCTAssertEqual((state["data"] as? NSDictionary)?["fundingRefunded"] as? Bool, true)
    let parent = try XCTUnwrap(saved.load()!["batch"] as? [String: Any])
    XCTAssertEqual(parent["terminal"] as? String, "CANCELLED")
    XCTAssertNil(parent["downstreamState"])
  }

  func testFailedSignedFundingStaysReservedAfterRestoreAndCancel() throws {
    let (store, wallet, saved, original) = try fundingOutcomeParent("FAILED")
    defer { wallet.close() }
    let source = original.sources[0]
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try engine.restore()
    try engine.cancel()
    XCTAssertNotEqual(try engine.view()["phase"] as? String, "CANCELLED")
    XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
      chainId: 43114, owner: source.address), "10000000")
    XCTAssertEqual(try swapObject(saved.load()!["state"] as! String)["data"] as? NSDictionary,
      try swapObject(XCTUnwrap(source.state))["data"] as? NSDictionary)
  }

  func testNewFundingCanReplaceConfirmedRefundWithoutAnExtraRestore() async throws {
    let (store, wallet, saved, original) = try fundingOutcomeParent("REFUNDED")
    defer { wallet.close() }
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: services("15000000", owner: original.sources[0].address))
    XCTAssertNotEqual(try engine.view()["operationId"] as? String, original.operationId)
    XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
      chainId: 43114, owner: original.sources[0].address), "0")
  }

  func testNewBuyAndSaleReplaceOnlyConfirmedRetiredFunding() throws {
    for sale in [false, true] {
      for outcome in ["REFUNDED", "FAILED"] {
        let (store, wallet, saved, original) = try fundingOutcomeParent(outcome)
        defer { wallet.close() }
        try saved.portfolio.watch(target)
        let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
        let start = {
          if sale { try engine.startSell(record: wallet, holdingId: "\(self.target):all") }
          else { try engine.start(record: wallet, target: self.target, amountAtoms: "1000000") }
        }
        if outcome == "REFUNDED" {
          try start()
          XCTAssertNotEqual(try engine.view()["operationId"] as? String, original.operationId)
          let root = try XCTUnwrap(saved.load())
          XCTAssertNil(root["batch"])
          let plan = try XCTUnwrap(try swapObject(root["state"] as! String)["plan"] as? [String: Any])
          XCTAssertEqual(plan["kind"] as? String, sale ? "confidentialSell" : "confidentialSwap")
        } else {
          XCTAssertThrowsError(try start())
          XCTAssertEqual(try saved.load()?["operationId"] as? String, original.operationId)
        }
        XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
          chainId: 43114, owner: original.sources[0].address), outcome == "REFUNDED" ? "0" : "10000000")
      }
    }
  }

  func testClosedRefundedEngineStartsANewBuyWithoutReusingItsOldParent() throws {
    let (store, wallet, saved, original) = try fundingOutcomeParent("REFUNDED")
    defer { wallet.close() }
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try engine.restore()
    engine.close()
    try engine.start(record: wallet, target: target, amountAtoms: "1000000")
    XCTAssertNotEqual(try engine.view()["operationId"] as? String, original.operationId)
    XCTAssertNil(try saved.load()?["batch"])
  }

  func testRecoveryStartsFreshOnlyAfterConfirmedSourceRetirement() throws {
    for outcome in ["REFUNDED", "FAILED"] {
      let (store, wallet, saved, original) = try fundingOutcomeParent(outcome)
      defer { wallet.close() }
      let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
      try engine.startRecovery(record: wallet, target: target)
      let root = try XCTUnwrap(saved.load())
      if outcome == "REFUNDED" {
        XCTAssertNotEqual(try engine.view()["operationId"] as? String, original.operationId)
        XCTAssertNil(root["batch"])
        let plan = try XCTUnwrap(try swapObject(root["state"] as! String)["plan"] as? [String: Any])
        XCTAssertEqual(plan["kind"] as? String, "confidentialRecovery")
      } else {
        XCTAssertEqual(try engine.view()["operationId"] as? String, original.operationId)
        XCTAssertNotEqual(try engine.view()["phase"] as? String, "CANCELLED")
      }
      XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
        chainId: 43114, owner: original.sources[0].address), outcome == "REFUNDED" ? "0" : "10000000")
    }
  }

  func testAvalancheConfirmedCreditUsesTheSameSinglePrivateHandoff() async throws {
    let (store, wallet, saved, parent) = try avalancheParent("completed")
    defer { wallet.close() }
    var requested = false
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway,
      transport: { _, _, _ in
        let batch = try! saved.load()!["batch"] as! [String: Any]
        let plan = try! swapObject(batch["downstreamState"] as! String)["plan"] as! [String: Any]
        XCTAssertEqual(plan["kind"] as? String, "confidentialPayout")
        XCTAssertEqual(plan["amountAtoms"] as? String, "13976577")
        XCTAssertEqual(plan["recipientIndices"] as? [UInt32], parent.recipientIndices)
        XCTAssertEqual(plan["weights"] as? [UInt32], parent.weights)
        requested = true
        withUnsafeCurrentTask { $0?.cancel() }
        return (0, "")
      })
    try engine.restore()
    let task = Task { try await engine.advance() }
    do { _ = try await task.value; XCTFail("Cancelled after the saved private handoff") }
    catch is CancellationError {}
    XCTAssertTrue(requested)
    XCTAssertEqual(try FundingReservations(store: store, record: wallet).reservedAtoms(
      chainId: 43114, owner: parent.sources[0].address), "0")
  }

  func testCrashAfterReservationBeforeParentSaveDoesNotStrandUnsignedSources() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let ledger = FundingReservations(store: store, record: wallet)
    try ledger.reserve(
      parentId: "crashed-before-save",
      sources: [
        [
          "sourceId": "orphan", "sourceChainId": 143, "token": fundingUsdc(143),
          "address": owner, "budgetAtoms": "10000000", "balanceAtoms": "10000000",
        ]
      ])
    let saved = StoredSwapFile(store: store, record: wallet)
    XCTAssertNil(try saved.load())
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: services("0", owner: owner))
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 143, owner: owner), "10000000")
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 8453, owner: owner), "5000000")
  }

  func testOldBackendCapability404UsesLegacyMonadFeePlannerWithoutNewMetadata() async throws {
    XCTAssertEqual(try SwapFundingServices.enabledChains(status: 404, body: ""), [143])
    let owner = "0x" + String(repeating: "1", count: 40)
    let recipient = "0x" + String(repeating: "2", count: 40)
    var requested = ""
    let api = SwapFundingServices.native(
      gateway: gateway,
      transport: { method, url, body in
        requested = url
        XCTAssertEqual(method, "POST")
        XCTAssertEqual(try? swapObject(body!)["budget"] as? String, "15000000")
        return (
          200,
          "{\"chainId\":143,\"owner\":\"\(owner)\",\"token\":\"\(MainnetPortfolio.usdc)\",\"feeCap\":\"100000\"}"
        )
      })
    let fee = try await api.fee(143, owner, recipient, "15000000")
    XCTAssertEqual(fee, "100000")
    XCTAssertEqual(requested, gateway + "/v1/earn/monad/funding-plan")
  }

  func testAvalancheFeePlanningRejectsDeprecatedOriginAndWrongTransport() async throws {
    let owner = "0x" + String(repeating: "1", count: 40)
    let recipient = "0x" + String(repeating: "2", count: 40)
    for mutation in 0..<4 {
      let body: [String: Any] = [
        "sourceChainId": 43114, "chainId": 43114, "owner": owner,
        "token": try fundingUsdc(43114), "feeCap": "200000",
        "version": 3, "transport": mutation == 1 ? "pimlico-7702" : "biconomy-permit",
        "originAsset": mutation == 0
          ? "nep245:v2_1.omni.hot.tg:43114_3atVJH3r5c4GqiSYmg9fECvjc47o"
          : "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near",
        "amount": "9800000", "principalAtoms": "9800000", "budget": "10000000",
      ]
      var response = body
      if mutation == 2 { response["budget"] = "11000000" }
      let api = SwapFundingServices.native(gateway: gateway, transport: { method, url, _ in
        XCTAssertEqual(method, "POST")
        XCTAssertEqual(url, self.gateway + "/v1/funding/43114/plan")
        return (200, String(decoding: try! JSONSerialization.data(withJSONObject: response), as: UTF8.self))
      })
      do {
        let fee = try await api.fee(43114, owner, recipient, "10000000")
        if mutation != 3 { XCTFail("Changed Avalanche source identity or gross budget admitted") }
        XCTAssertEqual(fee, "200000")
      } catch {
        if mutation == 3 { throw error }
      }
    }
  }

  func testReviewedFifteenUsdcInputIsNotArtificiallyCappedAtTen() throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try engine.start(record: wallet, target: target, amountAtoms: "15000000")
    let state = try swapObject(saved.load()!["state"] as! String)
    XCTAssertEqual((state["plan"] as? [String: Any])?["amountAtoms"] as? String, "15000000")
  }
  private func services(_ privateAtoms: String, owner: String) -> SwapFundingServices {
    SwapFundingServices(
      sources: { _ in
        try [143, 8453].map { chain in
          [
            "sourceChainId": chain, "token": try fundingUsdc(chain), "decimals": 6,
            "accountIndex": 1, "owner": owner, "balanceAtoms": "10000000", "complete": true,
            "stale": false,
          ]
        }
      },
      privateBalance: { wallet in
        [
          "confidentialAddress": try deriveAccountAddressRange(
            entropy: wallet.entropy, start: 2, count: 1)[0],
          "assetId": "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
          "available": privateAtoms, "timestampMs": Int64(Date().timeIntervalSince1970 * 1000),
          "authenticated": true, "operationScoped": false,
        ]
      }, fee: { _, _, _, _ in "100000" })
  }
  func testFifteenUsdcBudgetCombinesMonadAndAvalancheOnTheSameAccountOne() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    var api = services("0", owner: owner)
    let read = api.sources
    api.sources = { storage in
      var rows = try await read(storage)
      rows[1]["sourceChainId"] = 43114
      rows[1]["token"] = try fundingUsdc(43114)
      return rows
    }
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(record: wallet, target: target, amountAtoms: "15000000",
      chainId: 4663, services: api)
    let batch = try saved.load()!["batch"] as! [String: Any]
    let sources = batch["sources"] as! [[String: Any]]
    XCTAssertEqual(sources.map { $0["sourceChainId"] as! Int }, [143, 43114])
    XCTAssertEqual(sources.map { $0["budgetAtoms"] as! String }, ["10000000", "5000000"])
    XCTAssertEqual(sources.map { ($0["address"] as! String).lowercased() }, [owner.lowercased(), owner.lowercased()])
    XCTAssertEqual(batch["budgetAtoms"] as? String, "15000000")
    XCTAssertNil(batch["downstreamState"])
  }

  func testFifteenUsdcSwapUsesTwoAccountOneSourcesAndRestoresSavedRecipients() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: services("0", owner: owner))
    let root = try saved.load()!
    let batch = root["batch"] as! [String: Any]
    let sources = batch["sources"] as! [[String: Any]]
    XCTAssertEqual(root["version"] as? Int, 2)
    XCTAssertEqual(sources.map { $0["sourceChainId"] as! Int }, [143, 8453])
    XCTAssertEqual(sources.map { $0["budgetAtoms"] as! String }, ["10000000", "5000000"])
    XCTAssertEqual(batch["budgetAtoms"] as? String, "15000000")
    XCTAssertNil(batch["downstreamState"])
    XCTAssertThrowsError(try assertCashoutCanStart(store: store, record: wallet))
    let restarted = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try restarted.restore()
    XCTAssertEqual(try restarted.view()["operationId"] as? String, root["operationId"] as? String)
    XCTAssertEqual(try restarted.view()["phase"] as? String, "REVIEW")
    let restoredBatch = try saved.load()!["batch"] as! NSDictionary
    XCTAssertEqual(restoredBatch, batch as NSDictionary)
    let second = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    do {
      try await second.startFunding(
        record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
        services: services("0", owner: owner))
      XCTFail("Unfinished parent cannot be replaced")
    } catch {}
  }
  func testPrivateFirstFundingCapsOneDownstreamAtTheOriginalBudget() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    var api = services("50000000", owner: owner)
    api.sources = { _ in XCTFail("Private-only spending must not discover public funding"); return [] }
    api.fee = { _, _, _, _ in XCTFail("Private-only spending must not prepare a funding provider"); return "0" }
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: api)
    let root = try saved.load()!
    let batch = root["batch"] as! [String: Any]
    XCTAssertEqual(batch["approvedExistingPrivateAtoms"] as? String, "15000000")
    XCTAssertEqual((batch["sources"] as! [Any]).count, 0)
    let downstream = try swapObject(batch["downstreamState"] as! String)["plan"] as! [String: Any]
    XCTAssertEqual(downstream["kind"] as? String, "confidentialPayout")
    XCTAssertEqual(downstream["amountAtoms"] as? String, "15000000")
    XCTAssertEqual(
      downstream["recipientIndices"] as? NSArray, batch["recipientIndices"] as? NSArray)
    XCTAssertEqual(downstream["weights"] as? NSArray, batch["weights"] as? NSArray)
  }

  func testUnsupportedTargetCannotStrandSourceReservations() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let engine = StoredSwapEngine(
      storage: store, saved: StoredSwapFile(store: store, record: wallet), gateway: gateway)
    do {
      try await engine.startFunding(
        record: wallet, target: "0x" + String(repeating: "1", count: 40), amountAtoms: "15000000",
        chainId: 4663, services: services("0", owner: owner))
      XCTFail("unsupported target")
    } catch {}
    let ledger = FundingReservations(store: store, record: wallet)
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 143, owner: owner), "0")
    XCTAssertEqual(try ledger.reservedAtoms(chainId: 8453, owner: owner), "0")
  }

  private func completedParent(secondSource: Bool) throws -> (
    WalletStorage, WalletRecord, StoredSwapFile, SwapFundingBatch
  ) {
    let store = try storage()
    let wallet = try WalletRecord(
      id: id, credential: credential(), entropy: Data(repeating: 7, count: 32), verified: true,
      roleRegistry: #"{"version":1,"nextRecipient":6}"#)
    try store.create(wallet)
    let fixture = Bundle.module.url(
      forResource: "base-private-fund-only-complete", withExtension: "json",
      subdirectory: "Fixtures")!
    let state = String(decoding: try Data(contentsOf: fixture), as: UTF8.self)
    let root = try swapObject(state)
    let owner = root["source"] as! String
    let first = SwapFundingChild(
      sourceId: "143:\(owner)", sourceChainId: 143, token: try fundingUsdc(143), sourceIndex: 1,
      address: owner, budgetAtoms: "2000000", balanceAtoms: "10000000", state: state,
      operationId: root["id"] as? String, creditedAtoms: "1996980")
    var sources = [first]
    if secondSource {
      sources.append(
        SwapFundingChild(
          sourceId: "8453:\(owner)", sourceChainId: 8453, token: try fundingUsdc(8453),
          sourceIndex: 1, address: owner, budgetAtoms: "1000000", balanceAtoms: "10000000"))
    }
    let batch = SwapFundingBatch(
      operationId: "parent_restore", generation: wallet.journalId, target: target, chainId: 4663,
      budgetAtoms: secondSource ? "3500000" : "2500000", approvedExistingPrivateAtoms: "500000",
      recipientIndices: [3, 4, 5], weights: [3000, 3000, 4000], sources: sources, reviewed: true)
    let ledger = FundingReservations(store: store, record: wallet)
    try ledger.reserve(
      parentId: batch.operationId,
      sources: sources.map {
        [
          "sourceId": $0.sourceId, "sourceChainId": $0.sourceChainId, "token": $0.token,
          "address": $0.address, "budgetAtoms": $0.budgetAtoms, "balanceAtoms": $0.balanceAtoms,
        ]
      })
    try ledger.markSigned(
      parentId: batch.operationId, sourceId: first.sourceId, operationId: first.operationId!)
    let saved = StoredSwapFile(store: store, record: wallet)
    try saved.saveBatch(batch, state: state, fundingAddress: owner)
    return (store, wallet, saved, batch)
  }
  func testRestoreAfterOneCreditPersistsItBeforeStartingAnotherSource() async throws {
    let (store, wallet, saved, original) = try completedParent(secondSource: true)
    defer { wallet.close() }
    var observed = false
    let engine = StoredSwapEngine(
      storage: store, saved: saved, gateway: gateway,
      transport: { _, _, _ in
        let batch = try! saved.load()!["batch"] as! [String: Any]
        let sources = batch["sources"] as! [[String: Any]]
        XCTAssertEqual(sources[0]["state"] as? String, original.sources[0].state)
        XCTAssertEqual(sources[0]["creditedAtoms"] as? String, "1996980")
        let next = try! swapObject(sources[1]["state"] as! String)["plan"] as! [String: Any]
        XCTAssertEqual(next["kind"] as? String, "confidentialFunding")
        XCTAssertEqual(next["sourceIndex"] as? Int, 1)
        XCTAssertEqual(next["sourceChainId"] as? Int, 8453)
        XCTAssertEqual(next["amountAtoms"] as? String, "1000000")
        XCTAssertEqual(next["chainId"] as? Int, 4663)
        XCTAssertNil(batch["downstreamState"])
        observed = true
        withUnsafeCurrentTask { $0?.cancel() }
        return (0, "")
      })
    try engine.restore()
    let run = Task { try await engine.advance() }
    do {
      _ = try await run.value
      XCTFail("cancelled after persisted request")
    } catch is CancellationError {}
    XCTAssertTrue(observed)
    XCTAssertEqual(try saved.load()!["operationId"] as? String, original.operationId)
  }
  func testConfirmedCreditHandoffCapsPrivateExecutionAndDoesNotReplaySource() async throws {
    let (store, wallet, saved, original) = try completedParent(secondSource: false)
    defer { wallet.close() }
    var observed = false
    let engine = StoredSwapEngine(
      storage: store, saved: saved, gateway: gateway,
      transport: { _, _, _ in
        let batch = try! saved.load()!["batch"] as! [String: Any]
        let plan = try! swapObject(batch["downstreamState"] as! String)["plan"] as! [String: Any]
        XCTAssertEqual(plan["kind"] as? String, "confidentialPayout")
        XCTAssertEqual(plan["amountAtoms"] as? String, "2496980")
        XCTAssertEqual(plan["recipientIndices"] as? [UInt32], original.recipientIndices)
        XCTAssertEqual(plan["weights"] as? [UInt32], original.weights)
        XCTAssertEqual(
          (batch["sources"] as! [[String: Any]])[0]["state"] as? String, original.sources[0].state)
        observed = true
        withUnsafeCurrentTask { $0?.cancel() }
        return (0, "")
      })
    try engine.restore()
    let run = Task { try await engine.advance() }
    do {
      _ = try await run.value
      XCTFail("cancelled after persisted request")
    } catch is CancellationError {}
    XCTAssertTrue(observed)
    XCTAssertEqual(try saved.load()!["operationId"] as? String, original.operationId)
  }

  func testUnsignedCancellationReleasesAllSourcesAndKeepsPrivateFundsPrivate() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: services("2000000", owner: owner))
    try engine.cancel()
    XCTAssertEqual(try engine.view()["phase"] as? String, "CANCELLED")
    XCTAssertEqual(
      try FundingReservations(store: store, record: wallet).reservedAtoms(
        chainId: 143, owner: owner), "0")
    XCTAssertEqual(
      try FundingReservations(store: store, record: wallet).reservedAtoms(
        chainId: 8453, owner: owner), "0")
    let batch = try saved.load()!["batch"] as! [String: Any]
    XCTAssertEqual(batch["approvedExistingPrivateAtoms"] as? String, "2000000")
    XCTAssertNil(batch["downstreamState"])
  }
  func testStalePrivateObservationCannotCreateAParentOrReserveFunds() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    var api = services("2000000", owner: owner)
    let read = api.privateBalance
    api.privateBalance = { wallet in
      var result = try await read(wallet)
      result["timestampMs"] = Int64(Date().timeIntervalSince1970 * 1000) - 60001
      return result
    }
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    do {
      try await engine.startFunding(
        record: wallet, target: target, amountAtoms: "15000000", chainId: 4663, services: api)
      XCTFail("stale private funding observation")
    } catch {}
    XCTAssertNil(try saved.load())
    XCTAssertEqual(
      try FundingReservations(store: store, record: wallet).reservedAtoms(
        chainId: 143, owner: owner), "0")
  }
  func testChangedOrDuplicateConfirmedCreditCannotIncreaseTheHandoff() throws {
    let (_, wallet, _, original) = try completedParent(secondSource: false)
    defer { wallet.close() }
    var changed = original
    changed.sources[0].creditedAtoms = "1996981"
    XCTAssertThrowsError(try changed.validate(walletId: wallet.id, generation: wallet.journalId))
    changed = original
    changed.sources.append(changed.sources[0])
    changed.budgetAtoms = "4500000"
    XCTAssertThrowsError(try changed.validate(walletId: wallet.id, generation: wallet.journalId))
  }

  func testRestoredWalletGenerationCannotAuthorizeTheOldFundingParent() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let engine = StoredSwapEngine(
      storage: store, saved: StoredSwapFile(store: store, record: wallet), gateway: gateway)
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663,
      services: services("0", owner: owner))
    let replacement = try WalletRecord(
      id: wallet.id, credential: wallet.credential, entropy: wallet.entropy, verified: true,
      journalId: UUID().uuidString, roleRegistry: wallet.roleRegistry)
    defer { replacement.close() }
    XCTAssertThrowsError(try engine.approve(record: replacement))
    XCTAssertThrowsError(try engine.unlock(record: replacement))
  }

  func testBackendFundingAdmissionUsesExactEnabledNetworksAndOnly404FallsBackToMonad() throws {
    XCTAssertEqual(
      try SwapFundingServices.enabledChains(
        status: 200, body: #"{"fundingContractVersion":2,"fundingChainIds":[143]}"#), [143])
    XCTAssertEqual(
      try SwapFundingServices.enabledChains(
        status: 200, body: #"{"fundingContractVersion":2,"fundingChainIds":[8453,42161]}"#),
      [8453, 42161])
    XCTAssertEqual(try SwapFundingServices.enabledChains(status: 404, body: "legacy"), [143])
    for body in [
      #"{"fundingContractVersion":1,"fundingChainIds":[143]}"#,
      #"{"fundingContractVersion":2,"fundingChainIds":[]}"#,
      #"{"fundingContractVersion":2,"fundingChainIds":[143,143]}"#,
      #"{"fundingContractVersion":2,"fundingChainIds":[1]}"#,
      #"{"fundingContractVersion":2,"fundingChainIds":["143"]}"#, "unavailable",
    ] {
      XCTAssertThrowsError(try SwapFundingServices.enabledChains(status: 200, body: body))
    }
    XCTAssertThrowsError(try SwapFundingServices.enabledChains(status: 0, body: ""))
    XCTAssertThrowsError(
      try SwapFundingServices.enabledChains(
        status: 503, body: #"{"fundingContractVersion":2,"fundingChainIds":[143]}"#))
  }

  func testSavedSignedFundingAdoptsStickyOwnershipBeforeCancelAndResume() async throws {
    for missingEntry in [false, true] {
      let (store, wallet, saved, original) = try completedParent(secondSource: false)
      defer { wallet.close() }
      let first = original.sources[0]
      let ledger = FundingReservations(store: store, record: wallet)
      try ledger.complete(
        parentId: original.operationId, sourceId: first.sourceId, operationId: first.operationId!)
      try ledger.reserve(
        parentId: original.operationId,
        sources: [
          [
            "sourceId": first.sourceId, "sourceChainId": first.sourceChainId, "token": first.token,
            "address": first.address, "budgetAtoms": first.budgetAtoms,
            "balanceAtoms": first.balanceAtoms,
          ]
        ])
      if missingEntry { try ledger.releaseUnsigned(parentId: original.operationId) }
      // The exact native signed state reached disk before the sticky ledger update.
      var crashed = original
      crashed.sources[0].creditedAtoms = nil
      try saved.saveBatch(crashed, state: first.state!, fundingAddress: first.address)
      let restored = StoredSwapEngine(
        storage: store, saved: saved, gateway: gateway,
        transport: { _, _, _ in
          XCTFail("Completed native credit must not be queried again")
          return (0, "")
        })
      try restored.restore()
      XCTAssertEqual(try ledger.reservedAtoms(chainId: 143, owner: first.address), "2000000")
      XCTAssertNoThrow(try restored.cancel())
      XCTAssertEqual(try ledger.reservedAtoms(chainId: 143, owner: first.address), "2000000")
      try restored.retry()
      _ = try await restored.advance()
      XCTAssertEqual(try restored.view()["phase"] as? String, "CANCELLED")
      XCTAssertEqual(try ledger.reservedAtoms(chainId: 143, owner: first.address), "0")
      let batch = try saved.load()!["batch"] as! [String: Any]
      XCTAssertNil(batch["downstreamState"])
      let replayed = try swapObject((batch["sources"] as! [[String: Any]])[0]["state"] as! String)
      let before = try swapObject(first.state!)
      let replayedData = replayed["data"] as! [String: Any]
      let beforeData = before["data"] as! [String: Any]
      XCTAssertEqual(replayed["id"] as? String, before["id"] as? String)
      XCTAssertEqual(
        replayedData["signedOperation"] as? NSArray, beforeData["signedOperation"] as? NSArray)
      XCTAssertEqual(
        replayedData["privateBaseline"] as? String, beforeData["privateBaseline"] as? String)
      XCTAssertEqual(
        replayedData["fundingQuote"] as? NSDictionary, beforeData["fundingQuote"] as? NSDictionary)
      XCTAssertEqual(replayedData["available"] as? String, beforeData["available"] as? String)
    }
  }

  func testRestoredConfirmedCreditSuppressesOnlyItsOldSourceCache() throws {
    let (store, wallet, saved, original) = try completedParent(secondSource: false)
    defer { wallet.close() }
    let source = original.sources[0]
    let other = "0x2000000000000000000000000000000000000002"
    let cache = FundingPortfolioCache(
      store: store, walletId: wallet.id, generation: wallet.journalId)
    try cache.save(
      FundingNetworkSnapshot(
        balances: [source.address.lowercased(): "2000000", other: "3000000"], checkedAt: 100,
        block: "0x1"), chain: 143)
    try cache.save(
      FundingNetworkSnapshot(
        balances: [source.address.lowercased(): "4000000"], checkedAt: 100, block: "0x1"),
      chain: 8453)
    let restored = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try restored.restore()
    XCTAssertNil(try cache.load(chain: 143)?.balances[source.address.lowercased()])
    XCTAssertEqual(try cache.load(chain: 143)?.balances[other], "3000000")
    XCTAssertEqual(try cache.load(chain: 143)?.invalidated, true)
    XCTAssertEqual(try cache.load(chain: 8453)?.balances[source.address.lowercased()], "4000000")
    XCTAssertEqual(try cache.load(chain: 8453)?.invalidated, false)
    // A later confirmed source deposit is a new observation, independent of this old credit.
    try cache.save(
      FundingNetworkSnapshot(
        balances: [source.address.lowercased(): "1000000"], checkedAt: 200, block: "0x2"),
      chain: 143)
    let resumed = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try resumed.restore()
    XCTAssertEqual(try cache.load(chain: 143)?.balances[source.address.lowercased()], "1000000")
    XCTAssertEqual(try cache.load(chain: 143)?.invalidated, false)
  }

  func testOneSufficientArbitrumSourceIsPreferredToTwoSmallerNetworks() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    var api = services("0", owner: owner)
    let read = api.sources
    api.sources = { storage in
      var rows = try await read(storage)
      rows.append([
        "sourceChainId": 42161, "token": try fundingUsdc(42161), "decimals": 6, "accountIndex": 1,
        "owner": owner, "balanceAtoms": "20000000", "complete": true, "stale": false,
      ])
      rows.append([
        "sourceChainId": 43114, "token": try fundingUsdc(43114), "decimals": 6, "accountIndex": 1,
        "owner": owner, "balanceAtoms": "10000000", "complete": true, "stale": false,
      ])
      return rows
    }
    var probedChains: [Int] = []
    api.fee = { chain, _, _, _ in probedChains.append(chain); return "100000" }
    let saved = StoredSwapFile(store: store, record: wallet)
    let engine = StoredSwapEngine(storage: store, saved: saved, gateway: gateway)
    try await engine.startFunding(
      record: wallet, target: target, amountAtoms: "15000000", chainId: 4663, services: api)
    let batch = try saved.load()!["batch"] as! [String: Any]
    let sources = batch["sources"] as! [[String: Any]]
    XCTAssertEqual(probedChains, [42161])
    XCTAssertEqual(sources.count, 1)
    XCTAssertEqual(sources.first?["sourceChainId"] as? Int, 42161)
    XCTAssertEqual(sources.first?["budgetAtoms"] as? String, "15000000")
  }

}
