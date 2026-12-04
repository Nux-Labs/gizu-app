import XCTest

@testable import GizuStoredSignerNative

private let cashoutAsset = "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near"
private final class CashoutFixture: CashoutGateway {
  let store: WalletStorage
  let journal: CashoutJournal
  let sources: [CashoutSource]
  var source: CashoutSource { sources[0] }
  var approvals = 0, nonce = 0
  var submitted: [String] = []
  var loseResponse = false, ready = false, malformed = false
  var routeSucceeded = false
  var changedToken: String?
  var privateReads = 0
  var availableAtoms = "3000000"
  var beforePrepare: ((CashoutPlan, Int, String?) throws -> Void)?
  init(store: WalletStorage, record: WalletRecord) throws {
    self.store = store
    journal = CashoutJournal(store: store, record: record)
    sources = try cashoutSources(record)
  }
  func engine(checkpoint: @escaping () async throws -> Void = {}) -> CashoutEngine {
    CashoutEngine(
      store: store, journal: journal, gateway: self,
      read: { source in
        self.privateReads += 1
        return [
          "confidentialAddress": source.address, "assetId": cashoutAsset,
          "available": self.availableAtoms,
          "timestampMs": UInt64(Date().timeIntervalSince1970 * 1000), "authenticated": true,
          "operationScoped": false,
        ]
      }, authority: {}, checkpoint: checkpoint, catalogue: { _ in self.sources },
      assertCanStart: { try assertCashoutCanStart(store: self.store, record: $0) })
  }
  func prepare(group: [String: Any], index: Int, source: CashoutSource, anchor: String?)
    async throws -> [String: Any]
  {
    let plan = try JSONDecoder().decode(
      CashoutPlan.self, from: JSONSerialization.data(withJSONObject: group["plan"]!))
    try beforePrepare?(plan, index, anchor)
    let recipient = (group["recipients"] as! [String])[plan.children[index].slot]
    let amount = plan.children[index].amountAtoms
    let destination = plan.proposal.destinationChainId
    let id = plan.proposal.operationId + "_\(index)"
    let now = UInt64(Date().timeIntervalSince1970 * 1000)
    let expiry = now + 45000
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let deadline = formatter.string(from: Date(timeIntervalSince1970: Double(expiry) / 1000))
    let minimum = try cashoutSubtract(amount, "1000")
    nonce += 1
    let payload = try CashoutJSON.text([
      "signer_id": source.address, "verifying_contract": "intents.far", "deadline": deadline,
      "nonce": Data(repeating: UInt8(nonce), count: 32).base64EncodedString(),
      "intents": [
        [
          "intent": "transfer", "receiver_id": "deposit-\(id)",
          "tokens": ["imt:" + String(repeating: "a", count: 64) + ":" + cashoutAsset: amount],
        ]
      ],
    ])
    let request: [String: Any] = [
      "dry": false, "swapType": "EXACT_INPUT", "depositType": "CONFIDENTIAL_INTENTS",
      "recipientType": "DESTINATION_CHAIN", "recipient": recipient,
      "refundType": "CONFIDENTIAL_INTENTS",
      "refundTo": source.address, "originAsset": cashoutAsset,
      "destinationAsset": try fundingOriginAsset(destination),
      "amount": amount, "slippageTolerance": 100, "confidentiality": "advanced",
    ]
    return [
      "operationId": id, "recoveryEnvelope": "sealed-\(id)", "confidentialAccount": source.address,
      "destinationRecipient": recipient,
      "destinationToken": try changedToken ?? fundingUsdc(destination),
      "destinationChainId": destination,
      "assetId": cashoutAsset, "amountAtoms": amount, "minimumDestinationAtoms": minimum,
      "observedAtMs": now, "expiresAtMs": expiry, "quoteRequest": request,
      "quoteResponse": [
        "quoteRequest": request, "signature": "provider",
        "quote": [
          "depositAddress": "deposit-\(id)", "amountIn": malformed ? "1" : amount,
          "amountOut": minimum, "minAmountOut": minimum, "deadline": deadline,
        ],
      ],
      "intent": ["standard": "erc191", "payload": payload],
    ]
  }
  func submit(_ signed: String) async throws -> [String: Any] {
    XCTAssertGreaterThan(approvals, 0)
    XCTAssertTrue(try journal.active()!.children.contains { $0.signedData == signed })
    submitted.append(signed)
    if loseResponse { throw WalletFailure.unavailable }
    return ["intentHash": "intent-\(submitted.count)"]
  }
  func status(_ row: CashoutRecord, recipients: [String]) async throws -> [String: Any] {
    let paid = ready && row.children.allSatisfy { $0.signedData != nil }
    var result: [String: Any] = [
      "authenticated": true, "operationScoped": true, "operationId": row.operationId,
      "verification": "destination-receipt-group-v1",
      "groupId": try cashoutGroupIdentity(plan: row.plan, recipients: recipients),
      "observedAtMs": UInt64(Date().timeIntervalSince1970 * 1000),
      "nativeReceivedAtMs": UInt64(Date().timeIntervalSince1970 * 1000),
      "status": paid ? "paid" : routeSucceeded ? "awaitingReceipt" : "pending",
      "routes": row.children.indices.filter { row.children[$0].signedData != nil }.map {
        ["index": $0, "status": paid || routeSucceeded ? "SUCCESS" : "PROCESSING"] as [String: Any]
      },
    ]
    if paid {
      result["slots"] = try recipients.indices.map { slot -> [String: Any] in
        let minimum = try earnAmountSum(
          values: row.children.filter { $0.plan.slot == slot }.map(\.minimumDestinationAtoms))
        let total = try earnAmountSum(values: [minimum, "123"])
        return [
          "slot": slot, "destinationRecipient": recipients[slot],
          "minimumDestinationAtoms": minimum,
          "receivedAtoms": total,
          "receipts": [
            [
              "transactionHash": "0x" + String(repeating: "b", count: 64), "logIndex": slot,
              "receivedAtoms": total,
            ]
          ],
        ]
      }
    }
    return result
  }
  func approve(_ text: String, _ hash: String) throws {
    XCTAssertTrue(text.contains("Guaranteed net output"))
    XCTAssertTrue(text.contains("Maximum fees/route deduction"))
    XCTAssertEqual(hash.count, 66)
    approvals += 1
  }
}

final class CashoutTests: WalletTestCase {
  private func fixture() throws -> CashoutFixture {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    return try CashoutFixture(store: store, record: wallet)
  }
  func testMultipleOwnedSourcesShareReceivingSlotsWithoutDuplicateAllocations() async throws {
    let store = try storage()
    let wallet = try WalletRecord(
      id: id, credential: credential(), entropy: Data(repeating: 0, count: 32),
      verified: true, earnChain: 4663, earnCycles: "[{\"chainId\":4663,\"cycleIndex\":0}]")
    defer { wallet.close() }
    try store.create(wallet)
    let f = try CashoutFixture(store: store, record: wallet)
    _ = try await f.engine().prepare(amount: "5000000", destinationChainId: 143)
    let row = try XCTUnwrap(f.journal.active())
    XCTAssertEqual(row.plan.proposal.sources.count, 2)
    XCTAssertEqual(row.plan.proposal.recipientIndices.count, 2)
    XCTAssertTrue((2...3).contains(row.children.count))
    f.ready = true
    let result = try await f.engine().execute(
      id: row.operationId, revision: row.revision, approve: f.approve)
    XCTAssertEqual(result["status"] as? String, "paid")
    XCTAssertEqual(f.submitted.count, row.children.count)
    XCTAssertEqual(
      result["receivedAtoms"] as? String, String(5_000_000 - row.children.count * 1000 + 246))
  }

  func testInterruptedWithdrawalUsesSavedGroupSealForAnUnquotedReceiver() async throws {
    let first = try fixture()
    first.availableAtoms = "5000000"
    first.beforePrepare = { plan, index, _ in
      if plan.children[index].slot == 1 { throw WalletFailure.unavailable }
    }
    do {
      _ = try await first.engine().prepare(amount: "5000000", destinationChainId: 8453)
      XCTFail("The gateway disconnected before the second receiver was quoted")
    } catch WalletFailure.unavailable {}
    let saved = try XCTUnwrap(first.journal.active())
    XCTAssertEqual(saved.plan.proposal.recipientIndices.count, 2)
    XCTAssertEqual(saved.children.map { $0.plan.slot }, [0, 1])
    let prepared = try XCTUnwrap(saved.children[0].preparedText)
    XCTAssertNil(saved.children[1].preparedText)
    let seal = try CashoutJSON.string(CashoutJSON.object(prepared), "recoveryEnvelope")

    let wallet = try first.store.load()
    defer { wallet.close() }
    let restarted = try CashoutFixture(store: first.store, record: wallet)
    restarted.availableAtoms = "5000000"
    restarted.nonce = first.nonce
    restarted.beforePrepare = { plan, index, anchor in
      XCTAssertEqual(plan, saved.plan)
      if plan.children[index].slot == 1 {
        guard anchor == seal else { throw WalletFailure.unavailable }
      }
    }
    let ready = try await restarted.engine().prepare(amount: "5000000", destinationChainId: 8453)
    XCTAssertEqual(ready["status"] as? String, "review")
    let resumed = try XCTUnwrap(restarted.journal.active())
    XCTAssertEqual(resumed.plan, saved.plan)
    XCTAssertEqual(resumed.children[0].preparedText, prepared)
    XCTAssertNotNil(resumed.children[1].preparedText)
    let current = try first.store.load()
    defer { current.close() }
    XCTAssertEqual(current.roleRegistry, wallet.roleRegistry)
    XCTAssertTrue(restarted.submitted.isEmpty)
  }

  func testGroupCommitmentMatchesAndroidAndBackend() throws {
    func groupId(_ chain: Int) throws -> String {
      let p = CashoutProposal(
        destinationChainId: chain, operationId: "cash_group", amountAtoms: "3000000",
        sources: [
        CashoutSource(
          kind: "swap", profileChainId: 0, cycleIndex: 0,
          address: "0x" + String(repeating: "1", count: 40), amountAtoms: "1000000"),
        CashoutSource(
          kind: "earn", profileChainId: 4663, cycleIndex: 0,
          address: "0x" + String(repeating: "3", count: 40), amountAtoms: "2000000"),
      ], recipientIndices: [3], weightsBps: [10000])
    let plan = try JSONDecoder().decode(
      CashoutPlan.self, from: Data(confidentialWithdrawalPlan(proposal: EarnValues.json(p)).utf8))
      return try cashoutGroupIdentity(
        plan: plan, recipients: ["0x" + String(repeating: "2", count: 40)])
    }
    XCTAssertEqual(
      try groupId(143), "71c268aa360824df760921b8243fc94f4c84a5fb08a31282be89e16d9bda93ea")
    XCTAssertEqual(
      try groupId(8453), "333e27c7eb9e094707adb3cc4f160ec749d13f81a36075983604e95ccd8d4e88")
  }
  func testExactArithmeticRejectsUnderflow() throws {
    XCTAssertEqual(
      try cashoutSubtract("100000000000000000000000000000000000", "1"),
      "99999999999999999999999999999999999")
    XCTAssertEqual(try cashoutSubtract("10", "10"), "0")
    XCTAssertThrowsError(try cashoutSubtract("1", "2"))
    XCTAssertEqual(cashoutUSDC("1"), "0.000001")
  }

  func testUnsupportedOrChangedDestinationCannotReadPrivateFundsOrAllocateAgain() async throws {
    let f = try fixture()
    let original = try f.store.load()
    defer { original.close() }
    do {
      _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 1)
      XCTFail("Unsupported destination")
    } catch {}
    XCTAssertEqual(f.privateReads, 0)
    let unchanged = try f.store.load()
    defer { unchanged.close() }
    XCTAssertEqual(unchanged.roleRegistry, original.roleRegistry)
    XCTAssertNil(try f.journal.active())

    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 8453)
    let saved = try XCTUnwrap(f.journal.active())
    let reads = f.privateReads
    do {
      _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 42161)
      XCTFail("An existing plan keeps its destination")
    } catch {}
    XCTAssertEqual(f.privateReads, reads)
    XCTAssertEqual(try f.journal.active(), saved)
  }

  func testPrepareRejectsWrongDestinationTokenBeforePersistingAQuote() async throws {
    let f = try fixture()
    f.changedToken = "0xa7d7079b0fead91f3e65f86e8915cb59c1a4c664"
    do {
      _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 43114)
      XCTFail("Bridged USDC token accepted")
    } catch {}
    let saved = try XCTUnwrap(f.journal.active())
    XCTAssertEqual(saved.plan.proposal.destinationChainId, 43114)
    XCTAssertNil(saved.children.first?.preparedText)
    XCTAssertTrue(f.submitted.isEmpty)
  }

  func testPrepareApproveAndResumeKeepsEveryDestinationAndAvoidsRepeatingSuccessfulRoute()
    async throws
  {
    let networks = [
      (143, "Monad", "0x754704bc059f8c67012fed69bc8a327a5aafb603"),
      (8453, "Base", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
      (42161, "Arbitrum", "0xaf88d065e77c8cc2239327c5edb3a432268e5831"),
      (43114, "Avalanche", "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e"),
    ]
    for (chain, label, token) in networks {
      let f = try fixture()
      let initial = try await f.engine().prepare(amount: "3000000", destinationChainId: chain)
      XCTAssertEqual(initial["destinationChainId"] as? Int, chain)
      XCTAssertEqual(initial["destinationToken"] as? String, token)
      let saved = try XCTUnwrap(f.journal.active())
      f.routeSucceeded = true
      let pending = try await f.engine().execute(id: saved.operationId, revision: saved.revision) {
        text, hash in
        XCTAssertTrue(text.contains("Receive on \(label)\n"))
        try f.approve(text, hash)
      }
      XCTAssertEqual(pending["status"] as? String, "pending")
      XCTAssertEqual(f.submitted.count, 1)
      let signed = try XCTUnwrap(f.journal.active())
      XCTAssertEqual(signed.plan, saved.plan)
      f.routeSucceeded = false
      let restarted = try await f.engine().execute(
        id: signed.operationId, revision: signed.revision, approve: f.approve)
      XCTAssertEqual(restarted["status"] as? String, "pending")
      XCTAssertEqual(f.submitted.count, 1)
      XCTAssertEqual(f.approvals, 1)
      XCTAssertEqual(f.nonce, 1)
      let observed = try XCTUnwrap(f.journal.active())
      f.ready = true
      let paid = try await f.engine().execute(
        id: observed.operationId, revision: observed.revision, approve: f.approve)
      XCTAssertEqual(paid["status"] as? String, "paid")
      XCTAssertEqual(paid["destinationChainId"] as? Int, chain)
      XCTAssertEqual(paid["destinationToken"] as? String, token)
      XCTAssertEqual(f.submitted.count, 1)
      XCTAssertEqual(f.approvals, 1)
    }
  }

  func testLegacyProposalCannotBeReadAsAQualifiedWithdrawal() throws {
    let legacy =
      #"{"operationId":"cash_group","amountAtoms":"3000000","sources":[{"kind":"swap","profileChainId":0,"cycleIndex":0,"address":"0x1111111111111111111111111111111111111111","amountAtoms":"3000000"}],"recipientIndices":[3],"weightsBps":[10000]}"#
    XCTAssertThrowsError(try JSONDecoder().decode(CashoutProposal.self, from: Data(legacy.utf8)))
  }

  func testPrivateBalanceRejectsPublicOrPreviouslyCanonicalAsset() throws {
    let owner = "0x" + String(repeating: "1", count: 40)
    var row: [String: Any] = [
      "confidentialAddress": owner, "assetId": cashoutAsset,
      "available": "3000000", "timestampMs": 123, "authenticated": true, "operationScoped": false,
    ]
    XCTAssertEqual(
      try ConfidentialBalance.publicBalance(row, address: owner, now: 123)["available"] as? String,
      "3000000")
    for asset in [
      "nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx",
      "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    ] {
      row["assetId"] = asset
      XCTAssertThrowsError(try ConfidentialBalance.publicBalance(row, address: owner, now: 123))
    }
  }

  func testFixedRandomDistributionAndSourceMatrixDoNotDependOnDestination() throws {
    let budgets: [(UInt64, ClosedRange<UInt32>)] = [
      (4_999_999, 1...1), (5_000_000, 2...2), (5_000_001, 2...2),
      (19_999_999, 2...2), (20_000_000, 2...2), (20_000_001, 2...3),
      (99_999_999, 2...3), (100_000_000, 2...3), (100_000_001, 3...4),
      (999_999_999, 3...4), (1_000_000_000, 3...4), (1_000_000_001, 4...5),
    ]
    let random = Data((0..<32).map(UInt8.init))
    let registry = try roleRegistryCovering(highestUsed: 5)
    for (amount, allowed) in budgets {
      let atoms = String(amount)
      let firstSource = amount / 3
      let sources = [
        CashoutSource(
          kind: "swap", profileChainId: 0, cycleIndex: 0,
          address: "0x" + String(repeating: "1", count: 40), amountAtoms: String(firstSource)),
        CashoutSource(
          kind: "earn", profileChainId: 4663, cycleIndex: 0,
          address: "0x" + String(repeating: "2", count: 40),
          amountAtoms: String(amount - firstSource)),
      ]
      var plans: [CashoutPlan] = []
      for chain in FundingCapabilities.chainIds {
        let choice = try chooseBuyLegs(budgetAtoms: atoms, random: random)
        XCTAssertTrue(allowed.contains(choice.count))
        XCTAssertEqual(choice.weights.reduce(0, +), 10_000)
        XCTAssertTrue(choice.weights.allSatisfy { (7_000...13_000).contains($0 * choice.count) })
        let allocation = try allocateSwapRecipientsN(registry: registry, count: choice.count)
        XCTAssertEqual(allocation.indices, Array(6..<(6 + choice.count)))
        let proposal = CashoutProposal(
          destinationChainId: chain, operationId: "cash_boundary", amountAtoms: atoms,
          sources: sources, recipientIndices: allocation.indices, weightsBps: choice.weights)
        let serialized = try confidentialWithdrawalPlan(proposal: EarnValues.json(proposal))
        let plan = try JSONDecoder().decode(CashoutPlan.self, from: Data(serialized.utf8))
        XCTAssertEqual(try earnAmountSum(values: plan.children.map(\.amountAtoms)), atoms)
        plans.append(plan)
      }
      let first = try XCTUnwrap(plans.first)
      for plan in plans.dropFirst() {
        XCTAssertEqual(plan.children, first.children)
        XCTAssertEqual(plan.proposal.recipientIndices, first.proposal.recipientIndices)
        XCTAssertEqual(plan.proposal.weightsBps, first.proposal.weightsBps)
      }
    }
  }
  func testCancelRetainsNonceHistoryAndLocksPlan() async throws {
    let f = try fixture()
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    let row = try XCTUnwrap(f.journal.active())
    let nonce = try XCTUnwrap(f.journal.active()?.children[0].nonce)
    XCTAssertThrowsError(try f.journal.update(row) { $0.plan.proposal.amountAtoms = "1" })
    XCTAssertThrowsError(try f.journal.create(row.plan))
    let cancelled = try f.journal.cancel(row)
    XCTAssertTrue(cancelled.terminal)
    XCTAssertNil(try f.journal.active())
    XCTAssertThrowsError(try f.journal.update(row) { _ in })
    XCTAssertThrowsError(
      try f.journal.assertFreshNonce(
        source: f.source.address, nonce: nonce, operationId: "other", index: 0))
  }
  func testReviewRejectionNeverSignsAndMalformedQuoteFailsClosed() async throws {
    let f = try fixture()
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    let row = try XCTUnwrap(f.journal.active())
    do {
      _ = try await f.engine().execute(id: row.operationId, revision: row.revision) { _, _ in
        throw WalletFailure.cancelled
      }
      XCTFail()
    } catch {}
    XCTAssertTrue(f.submitted.isEmpty)
    XCTAssertTrue(try f.journal.active()!.children.allSatisfy { $0.signedData == nil })
    let bad = try fixture()
    bad.malformed = true
    do {
      _ = try await bad.engine().prepare(amount: "3000000", destinationChainId: 143)
      XCTFail()
    } catch {}
    XCTAssertTrue(bad.submitted.isEmpty)
    XCTAssertEqual(try bad.journal.active()?.children[0].minimumDestinationAtoms, "0")
  }
  func testFailedCheckpointKeepsSignedWithdrawalOffTransport() async throws {
    let f = try fixture()
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    let row = try XCTUnwrap(f.journal.active())
    do {
      _ = try await f.engine(checkpoint: { throw WalletCatalogueWriter.ActivityFailure.syncPending })
        .execute(id: row.operationId, revision: row.revision, approve: f.approve)
      XCTFail("Submitted without a catalogue acknowledgement")
    } catch WalletCatalogueWriter.ActivityFailure.syncPending {}
    XCTAssertTrue(f.submitted.isEmpty)
    let pending = try XCTUnwrap(f.journal.active())
    let signed = try XCTUnwrap(pending.children.first?.signedData)
    _ = try await f.engine().execute(id: pending.operationId, revision: pending.revision, approve: f.approve)
    XCTAssertEqual(f.submitted.first, signed)
  }

  @MainActor func testCatalogueRestoresWithdrawalEarnAndNewerSwapTogether() async throws {
    let f = try fixture()
    let wallet = try f.store.load()
    defer { wallet.close() }
    let remote = CatalogueServer()
    let writer = WalletCatalogueWriter(store: f.store, wallet: wallet, remote: remote)
    let initial = try await writer.sync {}
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    let row = try XCTUnwrap(f.journal.active())
    let flow = EarnFlowJournal(store: f.store, record: wallet)
    let child = EarnFlowChild(childId: "catalogue-child", engine: "private-payout")
    try flow.insert(EarnFlowRecord(id: "journey", chainId: 1, registry: "saved-registry", reservation: "fixture",
      review: "review", snapshot: "{}", children: [child]))
    f.loseResponse = true
    _ = try await WalletCatalogueWriter.trackingActivity(store: f.store, remote: remote, authority: {}) {
      try await f.engine().execute(id: row.operationId, revision: row.revision, approve: f.approve)
    }
    XCTAssertGreaterThan(try writer.state().revision, initial)
    let signed = try XCTUnwrap(f.journal.active()?.children[0].signedData)
    let saved = StoredSwapFile(store: f.store, record: wallet)
    let newer = try f.store.load()
    defer { newer.close() }
    try StoredSwapEngine(storage: f.store, saved: saved, gateway: "https://api.gizu.io")
      .start(record: newer, target: "0x12f190a9f9d7d37a250758b26824b97ce941bf54", amountAtoms: "15000000")
    try await WalletCatalogueWriter.syncIfEnrolled(store: f.store, walletId: saved.walletId, generation: saved.generation, remote: remote) {}
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    let archive = try await crypto.read(minimumRevision: initial + 2) { id, _ in try XCTUnwrap(remote.objects[id]) }
    let restored = try storage()
    try restored.restore(wallet, catalogue: archive)
    let record = try restored.load()
    let rows = try XCTUnwrap(restored.retainedCatalogueSnapshot(record)).history
    let withdrawal = try XCTUnwrap(rows.first { $0.domain == "gizu-confidential-withdrawal" })
    let ops = try XCTUnwrap(try swapObject(withdrawal.data)["operations"] as? [[String: Any]])
    let children = try XCTUnwrap(ops.first?["children"] as? [[String: Any]])
    XCTAssertEqual(children.first?["signedData"] as? String, signed)
    XCTAssertEqual(children.first?["source"] as? Int, 0)
    XCTAssertNotNil(children.first?["balanceProof"] as? [String: Any])
    let earn = try swapObject(XCTUnwrap(rows.first { $0.domain == "gizu-earn-flow" }).data)
    let manifest = try XCTUnwrap(earn["manifest"] as? [String: Any])
    let ref = try XCTUnwrap((manifest["active"] as? [[String: Any]])?.first)
    let blobs = try XCTUnwrap(earn["blobs"] as? [String: String])
    let bodyDigest = try XCTUnwrap(ref["body"] as? String)
    let encodedBody = try XCTUnwrap(blobs[bodyDigest])
    let body = try XCTUnwrap(Data(base64Encoded: encodedBody))
    XCTAssertEqual(try JSONDecoder().decode(EarnFlowRecord.self, from: body).children.first?.childId, child.childId)
    XCTAssertNotNil(try restored.recoveredSwapPhase(record))
    XCTAssertThrowsError(try restored.requireReconciledCatalogue())
    // A broken dependency must not replace the acknowledged remote revision.
    let revision = try writer.state().revision
    try f.store.files.write("gizu-earn-blob-\(wallet.journalId)-\(bodyDigest).enc", bytes: Data([1]))
    do { _ = try await writer.sync {}; XCTFail("Published incomplete Earn history") } catch {}
    XCTAssertEqual(remote.objects[crypto.locator]?.revision, revision)
  }

  func testLostResponsePersistsExactBytesAcrossRestartAndNeedsNewApproval() async throws {
    let f = try fixture()
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    var row = try XCTUnwrap(f.journal.active())
    f.loseResponse = true
    let first = try await f.engine().execute(
      id: row.operationId, revision: row.revision, approve: f.approve)
    XCTAssertEqual(first["status"] as? String, "unknown")
    XCTAssertEqual(f.submitted.count, 1)
    let original = f.submitted[0]
    row = try XCTUnwrap(f.journal.active())
    XCTAssertThrowsError(try f.journal.cancel(row))
    XCTAssertThrowsError(try f.journal.update(row) { $0.children[0].signedData = "replacement" })
    do {
      _ = try await f.engine().execute(id: row.operationId, revision: row.revision) { _, _ in
        throw WalletFailure.cancelled
      }
      XCTFail()
    } catch {}
    XCTAssertEqual(f.submitted.count, 1)
    row = try XCTUnwrap(f.journal.active())
    f.loseResponse = false
    let pending = try await f.engine().execute(
      id: row.operationId, revision: row.revision, approve: f.approve)
    XCTAssertEqual(pending["status"] as? String, "pending")
    XCTAssertEqual(f.submitted[1], original)
    row = try XCTUnwrap(f.journal.active())
    f.ready = true
    let result = try await f.engine().execute(
      id: row.operationId, revision: row.revision, approve: f.approve)
    XCTAssertEqual(result["status"] as? String, "paid")
    let text = try CashoutJSON.text(result)
    XCTAssertFalse(text.contains(original))
    XCTAssertFalse(text.contains(f.source.address))
    XCTAssertNil(try f.journal.active())
  }
  func testSuccessfulGroupIsImmutableAndPrivateWorkIsExcluded() async throws {
    let f = try fixture()
    _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
    let wallet = try f.store.load()
    defer { wallet.close() }
    XCTAssertThrowsError(try assertCashoutInactive(store: f.store, record: wallet))
    let row = try XCTUnwrap(f.journal.active())
    f.ready = true
    let view = try await f.engine().execute(
      id: row.operationId, revision: row.revision, approve: f.approve)
    XCTAssertEqual(view["status"] as? String, "paid")
    let paid = try f.journal.get(row.operationId)
    XCTAssertThrowsError(try f.journal.update(paid) { $0.children[0].receivedAtoms = "1" })
    XCTAssertNoThrow(try assertCashoutInactive(store: f.store, record: wallet))
    let name = "gizu-confidential-withdrawal-\(f.journal.generation).enc"
    let encrypted = try f.store.files.read(name, limit: 8 * 1024 * 1024)
    XCTAssertFalse(String(decoding: encrypted, as: UTF8.self).contains(row.operationId))
    try f.store.files.write(name, bytes: Data(repeating: 0, count: 100))
    XCTAssertThrowsError(try f.journal.all())
    XCTAssertThrowsError(try assertCashoutInactive(store: f.store, record: wallet))
  }
  func testCancelledSwapWithSignedPayoutStillBlocksCashout() throws {
    var state: [String: Any] = [
      "step": ["step": "paused"], "cancelled": true,
      "data": ["signedOperation": NSNull(), "payouts": [["signed": "signature"]]],
    ]
    XCTAssertThrowsError(try assertCashoutSwapFinished(state))
    state["data"] = ["signedOperation": NSNull(), "payouts": []] as [String: Any]
    XCTAssertNoThrow(try assertCashoutSwapFinished(state))
    state["cancelled"] = false
    XCTAssertThrowsError(try assertCashoutSwapFinished(state))
  }
}

private final class CashoutFailingFiles: WalletFiles {
  let base: WalletFiles
  let keys: WalletKeyStore
  let id: String
  var failSignedWrite: Bool?
  init(base: WalletFiles, keys: WalletKeyStore, id: String) {
    self.base = base
    self.keys = keys
    self.id = id
  }
  func url(_ name: String) throws -> URL { try base.url(name) }
  func exists(_ name: String) throws -> Bool { try base.exists(name) }
  func read(_ name: String, limit: Int) throws -> Data { try base.read(name, limit: limit) }
  func write(_ name: String, bytes: Data) throws {
    if name.hasPrefix("gizu-confidential-withdrawal-"), let afterWrite = failSignedWrite {
      let aad = Data("gizu-confidential-withdrawal:v1:\(id):\(id)".utf8)
      var clear = try WalletEnvelope.decrypt(bytes, key: keys.existing()!, aad: aad)
      defer { clear.wipe() }
      if String(decoding: clear, as: UTF8.self).contains("signedData") {
        if afterWrite { try base.write(name, bytes: bytes) }
        throw WalletFailure.unavailable
      }
    }
    try base.write(name, bytes: bytes)
  }
}
extension CashoutTests {
  func testSignedWriteFailureNeverBroadcastsEvenAfterAtomicRename() async throws {
    for committed in [false, true] {
      let base = try storage()
      let wallet = try record(verified: true)
      defer { wallet.close() }
      let files = CashoutFailingFiles(base: base.files, keys: base.keys, id: id)
      let store = WalletStorage(files: files, keys: base.keys)
      try store.create(wallet)
      let f = try CashoutFixture(store: store, record: wallet)
      _ = try await f.engine().prepare(amount: "3000000", destinationChainId: 143)
      let row = try XCTUnwrap(f.journal.active())
      files.failSignedWrite = committed
      do {
        _ = try await f.engine().execute(
          id: row.operationId, revision: row.revision, approve: f.approve)
        XCTFail("Expected write failure")
      } catch {}
      XCTAssertTrue(f.submitted.isEmpty)
      files.failSignedWrite = nil
      let saved = try XCTUnwrap(f.journal.active())
      XCTAssertEqual(saved.children[0].signedData != nil, committed)
      XCTAssertThrowsError(try f.journal.cancel(saved))
      if !committed {
        // A durable pre-sign marker is safe to refresh only because nothing was submitted.
        f.ready = true
        let recovered = try await f.engine().execute(
          id: saved.operationId, revision: saved.revision, approve: f.approve)
        XCTAssertEqual(recovered["status"] as? String, "paid")
      }
    }
  }
}
