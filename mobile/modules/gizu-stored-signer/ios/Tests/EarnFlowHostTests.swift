import XCTest
@testable import GizuStoredSignerNative

final class EarnFlowHostTests: WalletTestCase {
  func testScopedBackendMinimumMatchesOnlySavedWithdrawalTerms() throws {
    let url = try XCTUnwrap(Bundle.module.url(forResource: "vault-minimum-return-v3", withExtension: "json", subdirectory: "Fixtures"))
    let golden = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    var evidence = try XCTUnwrap(golden["evidence"] as? [String: Any])
    // Reconstruct the controlled local child terms independently of the response's scope.
    let saved: [String: Any] = [
      "version": 3, "operationId": "return_1", "revision": 2,
      "vault": ["vaultId": "eip155:4663:0x1111111111111111111111111111111111111111",
                "descriptorHash": "0xe860d560db6b4065ea1414f1cda58d9feeb7d67e9e5b8a8d226ee4273e780c05", "registryRevision": "1"],
      "exitTransactionHash": "0x" + String(repeating: "b", count: 64),
      "returnTransactionHash": "0x" + String(repeating: "a", count: 64),
      "sourceOwner": "0x" + String(repeating: "2", count: 40),
      "depositAddress": "0x" + String(repeating: "3", count: 40),
      "confidentialAccount": "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a",
      "originAsset": "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near",
      "privateAssetId": "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
      "amountAtoms": "1000000", "minimumCreditAtoms": "990000",
    ]
    func json(_ object: [String: Any]) throws -> String {
      String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    }
    let expected = try json(saved)
    XCTAssertEqual(try validateEarnVaultReturnScope(expectedScopeJson: expected, authenticatedEvidenceJson: json(evidence)), "990000")
    var altered = saved
    altered["revision"] = 3
    evidence["scope"] = altered
    XCTAssertThrowsError(try validateEarnVaultReturnScope(expectedScopeJson: expected, authenticatedEvidenceJson: json(evidence)))
  }

  func testInterruptedChildReconcilesBeforeNextDispatch() throws {
    for chain in [1, 143, 4663, 8453, 42161, 43114] {
      for engines in [["source-funding", "private-credit", "private-payout", "gas-bootstrap", "vault-deposit", "verify-shares"],
                      ["vault-withdraw", "private-return", "verify-credit"]] {
        let store = try storage()
        let wallet = try record(verified: true)
        defer { wallet.close() }
        try store.save(wallet)
        let journal = EarnFlowJournal(store: store, record: wallet)
        let id = "journey-\(chain)"
        let children = engines.enumerated().map { EarnFlowChild(childId: "\(id)-\($0.offset)", engine: $0.element) }
        try journal.insert(EarnFlowRecord(id: id, chainId: chain, registry: "fixture", reservation: "fixture",
          review: "test review", snapshot: "{}", children: children))
        var revision = 1
        XCTAssertThrowsError(try journal.claim(id, revision: revision, authorize: { throw WalletFailure.invalid }))
        for child in children {
          let work = try journal.claim(id, revision: revision, authorize: {})
          XCTAssertEqual(work, .execute(child.childId))
          let restarted = EarnFlowJournal(store: store, record: wallet)
          revision += 1
          XCTAssertEqual(try restarted.claim(id, revision: revision, authorize: {}), .observe(child.childId))
          try restarted.observe(id, revision: revision, childId: child.childId, status: .complete)
          revision += 1
        }
        XCTAssertEqual(try journal.claim(id, revision: revision, authorize: {}), .complete)
      }
    }
  }
}

@MainActor private final class ControlledEarnProvider: EarnWithdrawalPolicy {
  let policyId = "base-erc4626"
  let chainId = 8453
  let family = "erc4626"
  let actions: Set<String> = ["deposit", "withdraw", "private-payout", "private-return", "gas-bootstrap"]
  var runtime = controlledVaultRuntime()
  var submitted: [String] = []
  var observed: [String] = []
  var settleWithdrawal = false
  var badReceipt = false
  var crossedCredit = false
  func capacity(descriptor: [String: Any], owner: String) async throws -> (assets: String, shares: String) {
    ("100", "200")
  }
  func quoteWithdrawal(position: [String: Any], amount: String) async throws -> EarnWithdrawalQuote {
    EarnWithdrawalQuote(shares: try earnAmountProduct(left: amount, right: "2"), minimumAssets: amount,
      maximumAssetFee: "0", maximumGasFee: "4", minimumPrivateCredit: try earnAmountProduct(left: amount, right: "100"), expiresAtMs: 5000,
      conversion: .init(originAsset: try rpcText(position, "originAsset"), inputAtoms: amount, outputAsset: ConfidentialBalance.assetId,
        minimumOutputAtoms: try earnAmountProduct(left: amount, right: "100"), privateRecipient: try rpcText(position, "privateRecipient"),
        depositAddress: "0x" + String(repeating: "33", count: 20), revision: 2))
  }
  func renewWithdrawal(position: [String: Any], childId: String, priorRevision: Int,
    canonicalProceeds: String?, exitHash: String?) async throws -> EarnWithdrawalQuote {
    let budget = try canonicalProceeds ?? rpcText(position, "amountAtoms")
    return EarnWithdrawalQuote(shares: try rpcText(position, "selectedSharesAtoms"), minimumAssets: try rpcText(position, "minimumAssetsAtoms"),
      maximumAssetFee: "0", maximumGasFee: "5", minimumPrivateCredit: budget, expiresAtMs: 9000,
      conversion: .init(originAsset: try rpcText(position, "originAsset"), inputAtoms: budget, outputAsset: ConfidentialBalance.assetId,
        minimumOutputAtoms: budget, privateRecipient: try rpcText(position, "privateRecipient"),
        depositAddress: try rpcText(position, "depositAddress"), revision: priorRevision + 1))
  }
  func verifyReadiness(descriptor: [String: Any]) async throws {}
  func prepare(record: WalletRecord, reservation: String) async throws -> EarnFlowPlan {
    throw WalletFailure.unavailable
  }
  func execute(_ child: EarnFlowChild, row: EarnFlowRecord,
    checkAuthorization: @MainActor () throws -> Void) async throws -> EarnFlowObservation {
    try checkAuthorization()
    submitted.append(child.childId)
    if settleWithdrawal {
      let snapshot = try EarnFlowHost.object(row.snapshot)
      let portions = try XCTUnwrap(snapshot["portions"] as? [[String: Any]])
      let i = try XCTUnwrap(row.children.firstIndex(where: { $0.childId == child.childId }))
      let portion = portions[i / 3]
      var receipt = portion
      receipt["receivedAssetsAtoms"] = portion["minimumAssetsAtoms"]
      receipt["burnedSharesAtoms"] = badReceipt ? "999" : portion["selectedSharesAtoms"]
      if child.engine == "private-return" {
        XCTAssertEqual(row.receivedAssets?[child.childId.replacingOccurrences(of: ":private-return", with: ":vault-withdraw")],
          portion["minimumAssetsAtoms"] as? String)
      }
      receipt["transactionHash"] = "0x" + String(repeating: child.engine == "private-return" ? "aa" : "bb", count: 32)
      receipt["amountAtoms"] = portion["conversionInputAtoms"]
      receipt["sender"] = portion["recipient"]
      var evidence: [String: Any]?
      if child.engine == "verify-credit" {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "vault-minimum-return-v3", withExtension: "json", subdirectory: "Fixtures"))
        var proof = try XCTUnwrap(EarnFlowHost.object(String(contentsOf: url, encoding: .utf8))["evidence"] as? [String: Any])
        let scope = try EarnFlowWithdrawal.expectedScope(row, index: i / 3, portion: portion)
        proof["scope"] = scope
        for (key, mapped) in [("operationId","operationId"), ("revision","revision"), ("vault","vault"),
          ("exitTransactionHash","exitTransactionHash"), ("confidentialAddress","confidentialAccount"),
          ("assetId","privateAssetId"), ("depositAddress","depositAddress"), ("transactionHash","returnTransactionHash"),
          ("verifiedMinimumAtoms","minimumCreditAtoms")] { proof[key] = scope[mapped] }
        if crossedCredit { proof["operationId"] = "sibling_withdrawal" }
        evidence = proof
      }
      return EarnFlowObservation(status: .complete, snapshot: "{}", verifiedReceipt: receipt, verifiedPrivateCredit: evidence)
    }
    throw CancellationError()
  }
  func reconcile(_ child: EarnFlowChild, row: EarnFlowRecord) async throws -> EarnFlowObservation {
    observed.append(child.childId)
    guard submitted.contains(child.childId) else { throw WalletFailure.invalid }
    return EarnFlowObservation(status: .complete, snapshot: "{}")
  }
}

extension EarnFlowHostTests {
  @MainActor func testProviderInterruptionAndReadOnlyRestartAcrossChains() async throws {
    XCTAssertTrue(EarnFlowHost.qualifiedPolicies.isEmpty)
    for chain in [1, 143, 4663, 8453, 42161, 43114] {
      let store = try storage()
      let wallet = try record(verified: true)
      defer { wallet.close() }
      try store.save(wallet)
      let journal = EarnFlowJournal(store: store, record: wallet)
      for engines in [["source-funding", "private-credit", "private-payout", "gas-bootstrap", "vault-deposit", "verify-shares"],
                      ["vault-withdraw", "private-return", "verify-credit"]] {
        let provider = ControlledEarnProvider()
        let id = "journey-\(chain)-\(engines[0])"
        let children = engines.map { EarnFlowChild(childId: "\(id):\($0)", engine: $0) }
        try journal.insert(EarnFlowRecord(id: id, chainId: chain, registry: "fixture", reservation: "fixture",
          review: "test review", snapshot: "{}", children: children))
        for _ in children {
          let row = try journal.get(id)
          try await EarnFlowHost.advance(journal, row: row, policy: provider, allowExecution: false,
            checkAuthorization: {})
          XCTAssertEqual(try journal.get(id).revision, row.revision)
          do {
            try await EarnFlowHost.advance(journal, row: row, policy: provider, allowExecution: true,
              checkAuthorization: { throw WalletFailure.invalid })
            XCTFail("Rejected authorization advanced a child")
          } catch WalletFailure.invalid {}
          do {
            try await EarnFlowHost.advance(journal, row: row, policy: provider, allowExecution: true,
              checkAuthorization: {})
            XCTFail("Expected interruption after submission")
          } catch is CancellationError {}
          let reopened = EarnFlowJournal(store: store, record: wallet)
          try await EarnFlowHost.advance(reopened, row: reopened.get(id), policy: provider,
            allowExecution: false, checkAuthorization: {})
        }
        XCTAssertEqual(provider.submitted, children.map(\.childId))
        XCTAssertEqual(provider.observed, provider.submitted)
        XCTAssertEqual(try journal.claim(id, revision: journal.get(id).revision, authorize: {}), .complete)
      }
    }
  }
}

extension EarnFlowHostTests {
  @MainActor func testUnderlyingAssetCostAndGasTotalsAreIndependent() throws {
    let slots: [[String: Any]] = [
      ["slot": 0, "recipient": "first", "assetCostAtoms": "10", "maximumFeeAtoms": "2", "withdrawalReserveAtoms": "5"],
      ["slot": 1, "recipient": "second", "assetCostAtoms": "20", "maximumFeeAtoms": "3", "withdrawalReserveAtoms": "8"],
    ]
    var aggregate = ["assetCostAtoms": "30", "maximumFeeAtoms": "5", "withdrawalReserveAtoms": "13"]
    var review: [String: Any] = ["deposits": slots, "deposit": aggregate]
    try EarnFlowHost.validateReview(review, recipients: ["first", "second"])
    review["version"] = 2
    XCTAssertThrowsError(try EarnFlowHost.validateReview(review, recipients: ["first", "second"]))
    review["combinedSourceId"] = "combined"
    review["fundingSources"] = [["kind": "public"]]
    try EarnFlowHost.validateReview(review, recipients: ["first", "second"])
    aggregate["assetCostAtoms"] = "18"
    review["deposit"] = aggregate
    XCTAssertThrowsError(try EarnFlowHost.validateReview(review, recipients: ["first", "second"]))
  }
}

extension EarnFlowHostTests {
  func testAdmissionSurvivesRestartAndRejectsChangedIdentity() throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.save(wallet)
    let first = EarnFlowJournal(store: store, record: wallet)
    let admission = EarnFlowJournal.Admission(id: "draft", registry: "signed", ref: "ref", budget: "100")
    try first.beginAdmission(admission)
    let reopened = EarnFlowJournal(store: store, record: wallet)
    try reopened.beginAdmission(admission)
    XCTAssertEqual(try reopened.pendingAdmission(), admission)
    XCTAssertThrowsError(try reopened.beginAdmission(.init(id: "draft", registry: "signed", ref: "ref", budget: "200")))
    try reopened.discardUnreservedAdmission(admission)
    XCTAssertNil(try first.pendingAdmission())
  }
}

extension EarnFlowHostTests {
  @MainActor func testOnePolicyMatchesTwoRegisteredVaultsButRejectsDifferentTupleAndAsset() throws {
    let compiled = ControlledEarnProvider()
    let fixture = try XCTUnwrap(Bundle.module.url(forResource: "earn-vault-registry", withExtension: "json", subdirectory: "Fixtures"))
    let registry = try EarnValues.object(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)))
    let body = try XCTUnwrap(registry["body"] as? [String: Any])
    let entries = try XCTUnwrap(body["entries"] as? [[String: Any]])
    let policies = try XCTUnwrap(body["executionPolicies"] as? [[String: Any]])
    XCTAssertEqual(entries.count, 2)
    var ids = Set<String>()
    for entry in entries {
      var descriptor = try XCTUnwrap(entry["descriptor"] as? [String: Any])
      let registration = try XCTUnwrap(policies.first)
      let chosen = try EarnFlowHost.policy(descriptor, registration: registration, policies: [compiled])
      XCTAssertTrue(chosen as AnyObject === compiled)
      ids.insert(try XCTUnwrap(descriptor["vaultId"] as? String))
      var wrong = registration
      wrong["actions"] = ["deposit"]
      XCTAssertThrowsError(try EarnFlowHost.policy(descriptor, registration: wrong, policies: [compiled]))
      var asset = try XCTUnwrap(descriptor["asset"] as? [String: Any])
      asset["address"] = "0x" + String(repeating: "55", count: 20)
      descriptor["asset"] = asset
      XCTAssertThrowsError(try EarnFlowHost.policy(descriptor, registration: registration, policies: [compiled]))
    }
    XCTAssertEqual(ids.count, 2)
  }
}

extension EarnFlowHostTests {
  @MainActor func testGuardedWithdrawalFreezesPortionsAndRequiresCanonicalRedeemForReturn() async throws {
    for chain in [1, 143, 4663, 8453, 42161, 43114] {
      let policy = ControlledEarnProvider()
      policy.settleWithdrawal = true
      let store = try storage()
      let wallet = try record(verified: true)
      defer { wallet.close() }
      try store.save(wallet)
      let journal = EarnFlowJournal(store: store, record: wallet)
      let positions: [[String: Any]] = (0..<2).map { slot in
        ["chainId": chain, "recipient": "0x" + String(repeating: slot == 0 ? "22" : "44", count: 20), "privateRecipient": "0x" + String(repeating: "55", count: 20), "vaultAddress": "vault",
          "vault": ["vaultId": "eip155:\(chain):0x" + String(repeating: "11", count: 20), "descriptorHash": "0x" + String(repeating: "99", count: 32), "registryRevision": "1"],
          "originAsset": "nep141:fixture",
          "assetAddress": "token", "investmentSlot": slot, "assetsAtoms": "100", "capacitySharesAtoms": "200"]
      }
      let max = try await EarnFlowWithdrawal.freeze(positions, amount: ["kind": "max"], policy: policy, now: { 1000 })
      XCTAssertEqual(max["amountAtoms"] as? String, "200")
      let fixed = try await EarnFlowWithdrawal.freeze(positions, amount: ["kind": "assets", "atoms": "150"], policy: policy, now: { 1000 })
      let portions = try XCTUnwrap(fixed["portions"] as? [[String: Any]])
      XCTAssertEqual(portions.compactMap { $0["selectedSharesAtoms"] as? String }, ["200", "100"])
      let row = EarnFlowRecord(id: "withdraw", chainId: chain, registry: "fixture", reservation: "{}",
        review: "sealed bounded review", snapshot: try EarnFlowHost.encode(fixed),
        children: EarnFlowWithdrawal.children("withdraw", count: portions.count), withdrawalRequest: "{}")
      try journal.insert(row)
      try journal.approveWithdrawal(row.id, revision: 1, digest: "review")
      for step in 0..<6 {
        let reopened = EarnFlowJournal(store: store, record: wallet)
        var saved = try reopened.get(row.id)
        if step == 1 {
          let renewed = try await EarnFlowWithdrawal.renewRemaining(saved, policy: policy, now: 6000)
          try reopened.storeRenewal(saved, snapshot: renewed.snapshot, review: renewed.review)
          let pending = try reopened.get(row.id)
          XCTAssertNil(pending.approvalDigest)
          XCTAssertEqual(pending.receivedAssets, saved.receivedAssets)
          XCTAssertEqual(pending.children.map(\.childId), saved.children.map(\.childId))
          try reopened.approveWithdrawal(row.id, revision: pending.revision, digest: "renewed")
          saved = try reopened.get(row.id)
        }
        XCTAssertEqual(saved.approvalDigest, step == 0 ? "review" : "renewed")
        if step == 2 { XCTAssertFalse(EarnFlowWithdrawal.needsSpendingAuthority(try saved.next())) }
        try await EarnFlowHost.advance(reopened, row: saved, policy: policy, allowExecution: true, checkAuthorization: {})
      }
      let terminal = try journal.get(row.id)
      XCTAssertEqual(try EarnFlowHost.object(terminal.snapshot)["phase"] as? String, "completed")
      if chain == 1 {
        let other = EarnFlowRecord(id: "sibling", chainId: chain, registry: "s", reservation: "r", review: "r",
          snapshot: try EarnFlowHost.encode(fixed), children: EarnFlowWithdrawal.children("sibling", count: 2), withdrawalRequest: "{}")
        try journal.insert(other)
        for _ in 0..<2 {
          try await EarnFlowHost.advance(journal, row: journal.get(other.id), policy: policy, allowExecution: true, checkAuthorization: {})
        }
        policy.crossedCredit = true
        do {
          try await EarnFlowHost.advance(journal, row: journal.get(other.id), policy: policy, allowExecution: true, checkAuthorization: {})
          XCTFail("A different operation's credit was accepted")
        } catch {}
        if case .reconcile(_, let engine) = try journal.get(other.id).next() { XCTAssertEqual(engine, .verifyCredit) }
        else { XCTFail("Credit validation failure must retain the uncertain child") }
      }
      var bad = portions[0]
      bad["burnedSharesAtoms"] = "100"
      bad["receivedAssetsAtoms"] = "500"
      XCTAssertThrowsError(try EarnFlowWithdrawal.returnBudget(portions[0], receipt: bad))
    }
  }
}

extension EarnFlowHostTests {
  func testMaxPreservesOneSelectionAcrossActionChunks() throws {
    var row = EarnFlowRecord(id: "withdraw", chainId: 1, registry: "s", reservation: "r", review: "r",
      snapshot: "{}", children: (0..<135).map { EarnFlowChild(childId: "child-\($0)", engine: "vault-withdraw") }, withdrawalRequest: "{}")
    for i in 0..<129 { row.children[i].status = .complete }
    guard case .runPrepared(let id, _) = try row.next() else { return XCTFail() }
    XCTAssertEqual(id, "child-129")
    row.children[133].status = .submitted
    XCTAssertThrowsError(try row.next())
  }
}

extension EarnFlowHostTests {
  func testTerminalHistoryDoesNotExhaustExitCapacityOrRepeatLargeRegistry() throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    let registry = String(repeating: "a", count: 20_000)
    for n in 0...256 {
      let row = EarnFlowRecord(id: "deposit-\(n)", chainId: 1, registry: registry, reservation: "r", review: "r",
        snapshot: "{}", children: [EarnFlowChild(childId: "fund-\(n)", engine: "source-funding", status: .complete)])
      try journal.insert(row)
    }
    let exit = EarnFlowRecord(id: "exit", chainId: 1, registry: registry, reservation: "r", review: "r",
      snapshot: "{}", children: [EarnFlowChild(childId: "exit-1", engine: "vault-withdraw")], withdrawalRequest: "{}")
    try journal.insert(exit)
    let restarted = EarnFlowJournal(store: store, record: wallet)
    XCTAssertEqual(try restarted.get("deposit-0").registry, registry)
    XCTAssertEqual(try restarted.get("exit").id, exit.id)
  }
}

extension EarnFlowHostTests {
  @MainActor func testRotatedRegistryLeavesReservedAdmissionRecoverableWhileAnotherDraftStarts() throws {
    let wallet = try record(verified: true)
    defer { wallet.close() }
    let store = try storage()
    try store.save(wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    let original: [String: Any] = ["vaultId": "vaultA", "descriptorHash": "hash", "registryRevision": "1"]
    let newer: [String: Any] = ["vaultId": "vaultA", "descriptorHash": "hash", "registryRevision": "2"]
    let other: [String: Any] = ["vaultId": "vaultB", "descriptorHash": "hashB", "registryRevision": "2"]
    let saved = EarnFlowJournal.Admission(id: "a", registry: "signed revision one", ref: try EarnFlowHost.encode(original), budget: "20")
    try journal.beginAdmission(saved)
    XCTAssertNil(try journal.admissionForRequest(other, draftId: "b", reservedIds: ["a"]))
    try journal.beginAdmission(.init(id: "b", registry: "signed revision two", ref: try EarnFlowHost.encode(other), budget: "10"))
    let reopened = EarnFlowJournal(store: store, record: wallet)
    XCTAssertEqual(try reopened.admissionForRequest(newer, draftId: "a", reservedIds: ["a","b"]), saved)
    XCTAssertEqual(try reopened.reservedAdmissionIds(), ["a","b"])
  }

  @MainActor func testIncompleteDepositOnlyExcludesItsUnverifiedSlots() throws {
    let row = EarnFlowRecord(id: "pending", chainId: 1, registry: "s", reservation: "r", review: "r",
      snapshot: "{}", children: [EarnFlowChild(childId: "pending-slot-1", engine: "verify-shares")])
    let marks: [[String: Any]] = [["slot": 0, "recipient": "first", "status": "invested"], ["slot": 1, "recipient": "second", "status": "pending"]]
    XCTAssertTrue(try EarnFlowWithdrawal.slotCanExit(row, investments: marks, slot: 0, owner: "first"))
    XCTAssertFalse(try EarnFlowWithdrawal.slotCanExit(row, investments: marks, slot: 1, owner: "second"))
    XCTAssertFalse(try EarnFlowWithdrawal.slotCanExit(row, investments: marks, slot: 0, owner: "second"))
  }
}

extension EarnFlowHostTests {
  @MainActor func testFortyThreeSlotsProduceOneMaxSelectionWithCrossAssetCredit() async throws {
    let provider = ControlledEarnProvider()
    let positions: [[String: Any]] = (0..<43).map {
      ["chainId": 8453, "recipient": "slot-\($0)", "privateRecipient": "private", "originAsset": "nep141:asset",
        "assetsAtoms": "100", "capacitySharesAtoms": "200"]
    }
    let frozen = try await EarnFlowWithdrawal.freeze(positions, amount: ["kind": "max"], policy: provider, now: { 1000 })
    XCTAssertEqual(frozen["amountAtoms"] as? String, "4300")
    XCTAssertEqual(frozen["minimumPrivateCreditAtoms"] as? String, "430000")
    let portions = try XCTUnwrap(frozen["portions"] as? [[String: Any]])
    XCTAssertEqual(portions.count, 43)
    let children = EarnFlowWithdrawal.children("one-selection", count: portions.count)
    XCTAssertEqual(children.count, 129)
    let row = EarnFlowRecord(id: "one-selection", chainId: 8453, registry: "", reservation: "{}", review: "r",
      snapshot: try EarnFlowHost.encode(frozen), children: children, withdrawalRequest: "{}")
    guard case .runPrepared(let first, _) = try row.next() else { return XCTFail() }
    XCTAssertEqual(first, children[0].childId)
  }
}

extension EarnFlowHostTests {
  @MainActor func testNativeDelegationKeepsOneJourneyGrantAndBindsEachExactSignedReview() throws {
    let wallet = try record(verified: true)
    defer { wallet.close() }
    let savedStore = try storage()
    try savedStore.save(wallet)
    let journal = EarnFlowJournal(store: savedStore, record: wallet)
    let slot = EarnFlowChild(childId: "deposit-0", engine: "vault-deposit")
    let initial = EarnFlowRecord(id: "guided-deposit", chainId: 8453, registry: "fixture", reservation: #"{"walletGeneration":"test"}"#,
      review: "fixed limits", snapshot: #"{"review":{"expiresAtMs":2000},"sharesAtoms":"0"}"#, children: [slot])
    try journal.insert(initial)
    let row = try journal.get(initial.id)
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(row, now: 1000))
    let digest = try EarnFlowHost.grantDigest(row)
    try journal.approveWithdrawal(row.id, revision: row.revision, digest: digest)
    let approved = try journal.get(row.id)
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(approved, now: 1000))
    try EarnFlowHost.activateGrant(approved, now: 1000)
    XCTAssertEqual(try EarnFlowHost.requireSpendGrant(approved, now: 1000), digest)
    let hash = "0x" + String(repeating: "bb", count: 32)
    let bound = try journal.bindPreparedReview(approved, childId: slot.childId, hash: hash, grant: digest)
    XCTAssertEqual(bound.delegatedReviews?[slot.childId], hash)
    XCTAssertThrowsError(try journal.bindPreparedReview(approved, childId: slot.childId, hash: hash, grant: digest))
    XCTAssertEqual(try EarnFlowHost.requireSpendGrant(bound, now: 2000), digest)
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(bound, now: 901000))
    var changed = bound
    changed.snapshot = #"{"review":{"expiresAtMs":2001},"sharesAtoms":"0"}"#
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(changed, now: 1000))
    changed.snapshot = #"{"review":{"expiresAtMs":2000},"sharesAtoms":"10"}"#
    XCTAssertEqual(try EarnFlowHost.requireSpendGrant(changed, now: 1000), digest)
    EarnFlowHost.revokeGrant()
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(bound, now: 1000))
  }

  @MainActor func testSignedFixtureCallsUseFiveBoundedEOARoutesAndRejectPlainBaseFees() throws {
    guard ProcessInfo.processInfo.environment["GIZU_TEST_FIXTURE_REGISTRY_PIN"] == "1" else { throw XCTSkip("Fixture-pinned core required") }
    func fixture(_ name: String) throws -> Data {
      try Data(contentsOf: XCTUnwrap(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")))
    }
    let manifest = try String(decoding: fixture("portfolio-vault-registry"), as: UTF8.self)
    let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture("portfolio-vault-cycles")) as? [[String: Any]])
    let entropy = Data(repeating: 1, count: 32)
    func hash(_ c: String) -> String { "0x" + String(repeating: c, count: 64) }
    let router = "0x" + String(repeating: "ee", count: 20)
    var chains = Set<UInt64>()
    for row in rows {
      guard let d = row["descriptor"] as? [String: Any], let chain = d["chainId"] as? UInt64,
        let asset = d["asset"] as? [String: Any], let token = asset["address"] as? String else { continue }
      let now = UInt64(Date().timeIntervalSince1970 * 1000)
      let gas = EarnGuardedGasPolicy(approvalGas:50000,vaultGas:100000,zeroReset:chain == 1)
      let allowance = (chain == 1 || chain == 143) ? "250" : "110"
      let limits = try gas.limits(allowance:allowance,required:"110")
      let runtime: [String: Any] = ["executionPolicyId": try rpcText(d, "executionPolicyId"), "chainId": chain,
        "family": "erc4626", "router": router, "tokenCodeHash": hash("a"), "routerCodeHash": hash("b"), "zeroReset": gas.zeroReset]
      let terms: [String: Any] = ["operationId":"child_1","revision":1,"action":"withdraw","assetsAtoms":"100","sharesAtoms":"0",
        "minimumSharesAtoms":"0","minimumAssetsAtoms":"0","maximumSharesAtoms":"110","nonce":7,"gasLimits":limits,
        "maxFeePerGasWei":"2","priorityFeePerGasWei":"1","maximumGasCostWei":"400000","withdrawalReserveWei":"0","expiresAtMs":now + 90000]
      let core = try EarnGuardedVaultOperationV3(registryJson: manifest, savedRowJson: EarnFlowHost.encode(row),
        runtimeJson: EarnFlowHost.encode(runtime), proposalJson: EarnFlowHost.encode(terms), entropy: entropy)
      defer { core.invalidate() }
      let owner = try core.owner()
      let addresses = try deriveEarnDistributionAddresses(entropy: entropy, chainId: chain,
        cycleIndex: XCTUnwrap(row["cycleIndex"] as? UInt32), count: 1)
      XCTAssertEqual(addresses.first?.lowercased(), owner.lowercased())
      let state = EarnGuardedVaultState(chainId: chain, owner: owner, nonce: 7, observedAtMs: now, blockNumber: 100,
        blockHash: hash("1"), parentHash: hash("2"), nativeBalanceWei: "1000000", baseFeeWei: "1",
        assetBalanceAtoms: "500", sharesAtoms: "500", allowanceAtoms: allowance, previewAtoms: "105", depositCapacityAssets: "500",
        withdrawCapacityAssets: "500", redeemCapacityShares: "500", vaultAsset: token, tokenDecimals: try XCTUnwrap(asset["decimals"] as? UInt32),
        shareDecimals: try XCTUnwrap(d["shareDecimals"] as? UInt32), senderCode: "0x", tokenCodeHash: hash("a"),
        vaultCodeHash: hash("c"), routerCodeHash: hash("b"))
      if chain == 8453 {
        XCTAssertThrowsError(try core.prepare(observed: state))
        chains.insert(chain)
        continue
      }
      _ = try core.prepare(observed: state)
      let prepared = try core.preparedCalls()
      XCTAssertEqual(prepared.count,limits.count)
      XCTAssertEqual(prepared.last?.to.lowercased(),router)
      if allowance == "250" {
        let approvals = prepared.dropLast()
        XCTAssertEqual(approvals.count,gas.zeroReset ? 2 : 1)
        XCTAssertEqual(approvals.last?.data.lowercased(),try "0x095ea7b3"+EarnValues.addressWord(router)+earnAmountWord(value:"110"))
        if gas.zeroReset { XCTAssertEqual(approvals.first?.data.lowercased(),try "0x095ea7b3"+EarnValues.addressWord(router)+earnAmountWord(value:"0")) }
      }
      try core.approve(revision: 1, reviewHash: core.reviewHash())
      let reference = NativeGasReference(chainId: chain, reviewedBlockNumber: 100, canonicalReviewedBlockHash: state.blockHash,
        currentBlockNumber: 100, currentBlockHash: state.blockHash, observedAtMs: now)
      let signed = try core.signNextWithCanonicalReference(revision: 1, current: state, reference: reference)
      XCTAssertEqual(try earnContractCodeHash(code: signed.rawTransaction), signed.transactionHash)
      XCTAssertEqual(signed.nonce, 7)
      chains.insert(chain)
    }
    XCTAssertEqual(chains, [1,143,4663,8453,42161,43114])
  }
}

extension EarnFlowHostTests {
  @MainActor func testPrivatePayoutReservationsSurviveRestartAndRejectDifferentNonceOrSignedIntent() throws {
    let store = try storage(), wallet = try record(verified: true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    let child = EarnFlowChild(childId: "group", engine: "private-payout")
    try journal.insert(EarnFlowRecord(id: "payout", chainId: 8453, registry: "fixture", reservation: "{}",
      review: "shared private", snapshot: "{}", children: [child]))
    var leg = EarnFlowPayoutLeg(slot: 0, prepared: "{}", nonce: "nonce", evidence: "{}", proposal: "{}")
    try journal.savePayout(journal.get("payout"), legs: [leg], child: child.childId)
    let reboot = EarnFlowJournal(store: store, record: wallet)
    let saved = try reboot.get("payout")
    XCTAssertEqual(try reboot.payout(saved).first?.nonce, "nonce")
    var changed = leg
    changed.nonce = "other"
    XCTAssertThrowsError(try reboot.savePayout(saved, legs: [changed], child: child.childId))
    leg.signed = "signed intent"
    try reboot.savePayout(saved, legs: [leg], child: child.childId)
    leg.signed = "replacement intent"
    XCTAssertThrowsError(try reboot.savePayout(reboot.get("payout"), legs: [leg], child: child.childId))
  }
}

extension EarnFlowHostTests {
  @MainActor func testOpenPrivatePayoutFencesSwapAndCashoutAndRecognizesSharedV3Sources() throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store,record:wallet)
    let child = EarnFlowChild(childId:"private-group",engine:"private-payout")
    try journal.insert(EarnFlowRecord(id:"private",chainId:143,registry:"fixture",reservation:"{}",review:"private",snapshot:"{}",children:[child]))
    try assertCashoutCanStart(store:store,record:wallet)
    try journal.savePayout(journal.get("private"),legs:[.init(slot:0,prepared:"{}",nonce:"nonce",evidence:"{}",proposal:"{}")],child:child.childId)
    XCTAssertThrowsError(try assertNoReservedEarnPayout(store:store,record:wallet))
    XCTAssertThrowsError(try assertCashoutCanStart(store:store,record:wallet))
    let active = try journal.get("private")
    try journal.observe("private",revision:active.revision,childId:child.childId,status:.complete)
    try assertNoReservedEarnPayout(store:store,record:wallet)
    let file = StoredSwapFile(store:store,record:wallet)
    try file.save(operationId:"swap",state:#"{"step":{"step":"fund"},"data":{"payouts":[]}}"#,fundingAddress:"0x1234")
    XCTAssertThrowsError(try assertSwapInactiveForPrivateSpend(store:store,record:wallet))
    let url = try XCTUnwrap(Bundle.module.url(forResource:"portfolio-vault-cycles",withExtension:"json",subdirectory:"Fixtures"))
    let catalogue = try String(contentsOf:url,encoding:.utf8).replacingOccurrences(of:"fixture-generation",with:wallet.journalId)
    let shared = try WalletRecord(id:wallet.id,credential:wallet.credential,entropy:wallet.entropy,verified:true,
      journalId:wallet.journalId,roleRegistry:wallet.roleRegistry,earnChain:wallet.earnChain,earnRecoveryRequired:false,
      earnCycleIndex:wallet.earnCycleIndex,earnCycles:catalogue)
    defer { shared.close() }
    XCTAssertEqual(try cashoutSources(shared).count,1)
  }
}

extension EarnFlowHostTests {
  func testExpiredReturnKeepsEverySignedCandidateAndRestoresEarlierCanonicalWinner() throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store,record:wallet), id = "return_nonce"
    var children = [EarnFlowChild(childId:"exit",engine:"vault-withdraw"),EarnFlowChild(childId:id,engine:"private-return"),
      EarnFlowChild(childId:"credit",engine:"verify-credit")]
    children[0].status = .complete
    try journal.insert(EarnFlowRecord(id:"withdrawal",chainId:143,registry:"test",reservation:"{}",review:"fixed",snapshot:"{}",
      children:children,withdrawalRequest:"{}"))
    func candidate(_ byte: String, revision: Int) -> EarnGuardedSignedCall {
      let token = "0x" + String(repeating:"a",count:40), owner = "0x" + String(repeating:"b",count:40)
      let hash = "0x" + String(repeating:byte,count:64)
      var step = EarnVaultStep(.init(to:token,data:"0x12",valueWei:"0",nonce:7,gasLimit:30000,maxFeePerGasWei:"2",priorityFeePerGasWei:"1"),index:0)
      step.raw = "0x" + byte; step.transactionHash = hash; step.status = "signed"
      return .init(step:step,action:"private-return",owner:owner,vault:owner,token:token,router:owner,reviewHash:hash,
        operationId:id,planRevision:revision,receiptEnvelope:nil,exact:"100",bound:"90",routerCall:true,expiresAtMs:100,
        returnDestination:token,approvedMinimumTransfer:"100",approvedMaximumAssetFee:"0",approvedMinimumCredit:"90",
        minimumCreditAtoms:"90",baselineEnvelope:"baseline",settlementEnvelope:"settlement",recoveryEnvelope:"sealed")
    }
    let older = candidate("1",revision:1), newer = candidate("2",revision:2)
    try journal.persistGuarded(journal.get("withdrawal"),childId:id,transcript:[older])
    let row = try journal.get("withdrawal")
    XCTAssertThrowsError(try journal.archiveExpiredReturn(row,childId:id,now:99))
    try journal.archiveExpiredReturn(row,childId:id,now:100)
    let reboot = EarnFlowJournal(store:store,record:wallet)
    let expired = try reboot.get("withdrawal")
    XCTAssertEqual(expired.needsReturnRenewal,id)
    XCTAssertEqual(try reboot.priorReturnCalls(expired,childId:id).first?.step.nonce,"7")
    try reboot.storeRenewal(expired,snapshot:"{}",review:"renewed")
    try reboot.persistGuarded(reboot.get("withdrawal"),childId:id,transcript:[newer])
    let won = try reboot.selectReturnWinner(reboot.get("withdrawal"),childId:id,call:older)
    XCTAssertEqual(try reboot.guardedTranscript(won,childId:id).first?.step.transactionHash,older.step.transactionHash)
    XCTAssertEqual(Set(try reboot.priorReturnCalls(won,childId:id).map(\.planRevision)),[1,2])
    XCTAssertThrowsError(try reboot.cancel(won.id,revision:won.revision))
  }
}

extension EarnFlowHostTests {
  @MainActor func testSourceProofSurvivesRestartForAllFourAccountOneRoutesAndRejectsCrossedCredit() throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let policy = ControlledEarnProvider()
    policy.runtime.privatePayoutAsset = EarnPayoutAssetPolicy(assetId:"asset",symbol:"USDC",feeRoute:"payout")
    policy.runtime.privatePayoutFeeBps = 10
    let account = try deriveAccountAddresses(entropy:wallet.entropy)
    let journal = EarnFlowJournal(store:store,record:wallet)
    for chain in [143,8453,42161,43114] {
      let id = "deposit_\(chain)", op = "source_\(chain)", tx = "0x"+String(repeating:"1",count:64)
      let children = [EarnFlowChild(childId:op,engine:"source-funding"),EarnFlowChild(childId:op+"_credit",engine:"private-credit")]
      let saved: [String:Any] = ["cycleIndex":1,"chainId":8453,"intentId":"intent","vaultRef":["vaultId":"saved"],
        "walletGeneration":wallet.journalId,"depositJourneyId":id,"distributionBudgetAtoms":"12000"]
      let funding: [String:Any] = ["kind":"public","sourceChainId":chain,"accountIndex":1,"address":account[1],"operationId":op,
        "budgetAtoms":"11900","amountAtoms":"1800","maximumFeeAtoms":"100","retainedAtoms":"10000","minimumCreditAtoms":"1700","token":try fundingUsdc(chain)]
      let review: [String:Any] = ["version":2,"approvedExistingPrivateAtoms":"100","fundingSources":[funding]]
      let row = try EarnFlowRecord(id:id,chainId:8453,registry:"fixture",reservation:EarnFlowHost.encode(saved),review:"approved",
        snapshot:EarnFlowHost.encode(["review":review]),children:children)
      try journal.insert(row)
      let b = try EarnSourceBinding(row:row,child:children[0],wallet:wallet,policy:policy)
      let req = try EarnValues.object(b.request(revision:1)["quote"] as Any)
      XCTAssertEqual(req["sourceOwner"] as? String,account[1])
      XCTAssertEqual(req["confidentialAccount"] as? String,account[2])
      let q: [String:Any] = ["recipient":account[0],"amountAtoms":"1800","minimumCreditAtoms":"1700","maximumCreditAtoms":"1800",
        "operationId":op,"revision":1,"recoveryEnvelope":"replay-only","settlementQuoteEnvelope":"credit-only"]
      var state = try EarnSourceRecord(operationId:op,chain:chain,revision:1,proposal:"{}",unsigned:"{}",quote:EarnFlowHost.encode(q))
      state.transactionHash = tx
      state.signed = "original"
      state.operationHash = tx
      state.baseline = "baseline"
      state.sourceReceipt = try EarnFlowHost.encode(["transactionHash":tx,"status":"confirmed"])
      let stored = try journal.saveSource(journal.get(id),child:children[0],record:state)
      var altered = state
      altered.signed = "other"
      XCTAssertThrowsError(try journal.saveSource(stored,child:children[0],record:altered))
      altered = state
      altered.sourceReceipt = #"{"status":"confirmed","transactionHash":"different"}"#
      XCTAssertThrowsError(try journal.saveSource(stored,child:children[0],record:altered))
      try journal.observe(id,revision:stored.revision,childId:op,status:.complete)
      let restored = EarnFlowJournal(store:store,record:wallet)
      let source = try XCTUnwrap(restored.source(restored.get(id),operationId:op))
      let expected = try b.settlementExpected(source)
      XCTAssertEqual(expected["quoteEnvelope"] as? String,"credit-only")
      XCTAssertEqual(expected["sourceProof"] != nil,chain == 43114)
      let credited: [String:Any] = ["authenticated":true,"operationScoped":true,"operationId":op,"revision":1,"transactionHash":tx,
        "confidentialAddress":account[2],"depositAddress":account[0],"assetId":ConfidentialBalance.assetId,"creditedAtoms":"1750",
        "status":"credited","timestampMs":Int64(100000),"verification":"operation-history-v1","settlementEnvelope":"exact"]
      XCTAssertTrue(try b.verifySettlement(credited,expected:expected,at:100000))
      for (key,value) in [("operationId","different"),("creditedAtoms","100"),("creditedAtoms","1810"),("verification","minimum-return-v1"),
        ("depositAddress",account[1]),("assetId","other")] {
        var wrong = credited
        wrong[key] = value
        XCTAssertThrowsError(try b.verifySettlement(wrong,expected:expected,at:100000))
      }
    }
  }
}

extension EarnFlowHostTests {
  @MainActor func testPayoutGroupSignsEverySiblingUnderOneGrantBeforeDeliveryAndStatusCannotSpend() async throws {
    try await exercisePayoutGroup(splitGas:false)
  }

  @MainActor func testSplitGasAndUnderlyingSiblingsSignUnderOneGrantBeforeDelivery() async throws {
    try await exercisePayoutGroup(splitGas:true)
  }

  @MainActor private func exercisePayoutGroup(splitGas: Bool) async throws {
    guard ProcessInfo.processInfo.environment["GIZU_TEST_FIXTURE_REGISTRY_PIN"] == "1" else { throw XCTSkip("Fixture-pinned core required") }
    func load(_ name: String) throws -> Data {
      try Data(contentsOf:XCTUnwrap(Bundle.module.url(forResource:name,withExtension:"json",subdirectory:"Fixtures")))
    }
    let wallet = try record(verified:true), store = try storage()
    defer { wallet.close(); EarnFlowHost.revokeGrant() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store,record:wallet)
    let registry = try String(decoding:load("portfolio-vault-registry"),as:UTF8.self)
    var cycle = try XCTUnwrap((JSONSerialization.jsonObject(with:load("portfolio-vault-cycles")) as? [[String:Any]])?.first)
    let dist: [String:Any] = ["version":1,"weightsBps":[5000,5000]]
    cycle["distribution"] = dist
    let d = try EarnValues.object(cycle["descriptor"] as Any), asset = try EarnValues.object(d["asset"] as Any)
    let ref = try EarnValues.object(cycle["vaultRef"] as Any), target = try rpcText(asset,"assetId"), token = try rpcText(asset,"address")
    let journey = try rpcText(cycle,"depositJourneyId"), intent = try rpcText(cycle,"intentId"), generation = try rpcText(cycle,"walletGeneration")
    var runtime = try EarnValues.object(cycle["executionPolicy"] as Any)
    runtime["maximumProviderFeeBps"] = 4
    var pinned = asset
    pinned["chainId"] = 1
    pinned["feeRoute"] = "fixture1"
    runtime["payoutAsset"] = pinned
    let gas: [String:Any] = ["chainId":1,"kind":"native","delivery":"direct-native","address":"0x"+String(repeating:"0",count:40),
      "assetId":"nep141:fixture-eth.near","symbol":"ETH","decimals":18,"feeRoute":"gasReserve1"]
    let budget = try rpcText(cycle,"distributionBudgetAtoms"), count = splitGas ? 4 : 2
    if splitGas { runtime["gasAsset"] = gas; cycle["gasReserve"] = ["slotGasInputUsdcAtoms":"10000","gasAsset":gas] as [String:Any] }
    let owner = try deriveAccountAddresses(entropy:wallet.entropy)[2].lowercased()
    let dest = try deriveEarnDistributionAddresses(entropy:wallet.entropy,chainId:1,cycleIndex:1,count:2)
    let clock = { UInt64(Date().timeIntervalSince1970 * 1000) }
    let child = EarnFlowChild(childId:"payout-group",engine:"private-payout")
    let initial = try EarnFlowRecord(id:journey,chainId:1,registry:registry,reservation:EarnFlowHost.encode(cycle),review:"fixed two recipients",
      snapshot:EarnFlowHost.encode(["review":["expiresAtMs":clock()+60000]]),children:[child,EarnFlowChild(childId:"gas",engine:"gas-bootstrap")])
    try journal.insert(initial)
    var row = try journal.get(journey)
    let grant = try EarnFlowHost.grantDigest(row)
    try journal.approveWithdrawal(journey,revision:row.revision,digest:grant)
    row = try journal.get(journey)
    try EarnFlowHost.activateGrant(row,now:clock())
    var legs = [EarnFlowPayoutLeg](), sent = [String]()
    let gateway = NativeCashoutGateway(authenticate:{ _ in throw WalletFailure.invalid },transport:{ path,body in
      XCTAssertEqual(path,"submit")
      let evidence = try EarnValues.object(body["signedData"] as Any)
      let persisted = try journal.payout(journal.get(journey))
      XCTAssertEqual(try EarnFlowHost.encode(evidence),try EarnFlowHost.encode(EarnFlowHost.object(XCTUnwrap(persisted.last?.signed))))
      sent.append(try rpcText(evidence,"signature"))
      return ["intentHash":"test-"+String(sent.count)]
    })
    func signed(_ index: Int) throws -> String {
      let slot = splitGas ? index/2 : index, isGas = splitGas && index%2 == 0
      let chunks = splitGas ? try EarnPrivatePayoutBinding.split(distribution:dist,budget:budget,gas:"10000",gross:"200000",slot:slot):[]
      let input = splitGas ? chunks[isGas ? 0:1].1 : "100000", minimum = isGas ? "89999999" : "80000"
      let destinationAsset = isGas ? try rpcText(gas,"assetId") : target
      let destinationToken = isGas ? try rpcText(gas,"address") : token
      let route = isGas ? "gasReserve1" : "fixture1"
      let allocation = ["purpose":isGas ? "gas-reserve":"vault-underlying","distributionBudgetAtoms":budget,"slotGasInputUsdcAtoms":"10000"]
      let now = clock(), expires = now + 45000, operation = "private_source", leg = "invest:\(slot)"
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
      let deadline = formatter.string(from:Date(timeIntervalSince1970:Double(expires)/1000))
      let nonce = Data(repeating:UInt8(index+1),count:32).base64EncodedString()
      let req: [String:Any] = ["dry":false,"swapType":"EXACT_INPUT","depositType":"CONFIDENTIAL_INTENTS","recipientType":"DESTINATION_CHAIN",
        "recipient":dest[slot],"refundType":"CONFIDENTIAL_INTENTS","refundTo":owner,"originAsset":ConfidentialBalance.assetId,
        "destinationAsset":destinationAsset,"amount":input,"slippageTolerance":100,"confidentiality":"advanced"]
      let payload = try EarnFlowHost.encode(["signer_id":owner,"verifying_contract":"intents.far","nonce":nonce,"deadline":deadline,
        "intents":[["intent":"transfer","receiver_id":"deposit","tokens":["imt:"+String(repeating:"ab",count:32)+":"+ConfidentialBalance.assetId:input]]]])
      let hash = try earnContractCodeHash(code:"0x"+Data(payload.utf8).map{String(format:"%02x",$0)}.joined())
      var prepared: [String:Any] = ["version":3,"profileChainId":1,"operationId":"\(operation)_\(slot)"+(splitGas ? (isGas ? "_gas":"_underlying") : ""),"confidentialAccount":owner,
        "destinationRecipient":dest[slot],"destinationToken":destinationToken,"destinationChainId":1,"assetId":ConfidentialBalance.assetId,
        "destinationAssetId":destinationAsset,"amountAtoms":input,"minimumDestinationAtoms":minimum,"observedAtMs":now,"expiresAtMs":expires,
        "quoteRequest":req,"quoteResponse":["quoteRequest":req,"signature":"provider","quote":["depositAddress":"deposit","amountIn":input,
          "amountOut":isGas ? "99999999":"95000","minAmountOut":minimum,"deadline":deadline]] as [String:Any],"intent":["standard":"erc191","payload":payload],
        "vaultBinding":ref,"allocation":["cycleIndex":1,"journeyId":journey,"leg":leg,"distribution":dist] as [String:Any],
        "providerFeeBps":0,"feePolicy":["version":"fixture","route":route,"totalBps":0,"appFees":[],"referral":NSNull(),"integratorFeeBps":0,
          "applicationFeeAtoms":"0"] as [String:Any]]
      var p: [String:Any] = ["version":3,"kind":"privateEarnPayout","operationId":operation,"revision":1,"profileChainId":1,"cycleIndex":1,
        "distribution":dist,"leg":leg,"splitOffsetAtoms":"0","creditedAtoms":"200000","amountAtoms":input,"expectedSigner":owner,
        "expectedRecipient":dest[slot],"minimumDestinationAtoms":minimum,"deadlineMs":expires,
        "source":["kind":"swap","profileChainId":0,"cycleIndex":0,"address":owner,"amountAtoms":"200000"] as [String:Any]]
      var j: [String:Any] = ["nonce":nonce,"payloadHash":hash,"reservationId":hash,"reservedAtoms":input,"unresolved":false,"walletGeneration":generation,
        "intentId":intent,"vaultRef":ref,"journeyId":journey,"cycleIndex":1,"investmentSlot":slot,"operationId":operation,"revision":1]
      if splitGas {
        var scope = try EarnValues.object(prepared["allocation"] as Any)
        scope["suballocation"] = allocation
        prepared["allocation"] = scope
        p["suballocation"] = allocation
        j["suballocation"] = allocation
      }
      cycle["investmentSlot"] = slot
      let core = try PrivateEarnPayoutOperation.newV3(registryJson:registry,savedRowJson:EarnFlowHost.encode(cycle),
        runtimeJson:EarnFlowHost.encode(runtime),termsJson:EarnFlowHost.encode(["version":3,"walletGeneration":generation,"intentId":intent,
          "vaultRef":ref,"journeyId":journey,"maximumProviderFeeBps":4,"proposal":p]),entropy:wallet.entropy)
      defer { core.invalidate() }
      let evidence = try EarnFlowHost.encode(j)
      let balance = try EarnFlowHost.encode(["confidentialAddress":owner,"assetId":ConfidentialBalance.assetId,"available":"200000",
        "timestampMs":now,"authenticated":true,"operationScoped":false])
      _ = try core.prepare(preparedJson:EarnFlowHost.encode(prepared),balanceJson:balance,journalEvidence:evidence)
      let review = try core.reviewHash()
      row = try journal.bindPreparedReview(row,childId:child.childId,hash:review,grant:grant)
      try core.approve(reviewHash:review)
      let raw = try core.sign(journalEvidence:evidence)
      legs.append(try EarnFlowPayoutLeg(slot:index,prepared:EarnFlowHost.encode(prepared),nonce:nonce,evidence:evidence,proposal:EarnFlowHost.encode(p),signed:raw))
      try journal.savePayout(row,legs:legs,child:child.childId)
      row = try journal.get(journey)
      return raw
    }
    try await EarnPrivatePayoutGroup.submit(count:count,authorized:true,check:{ _ = try EarnFlowHost.requireSpendGrant(row,now:clock()) },
      completed:{ legs.indices.contains($0) && legs[$0].submitted },signed:{ try signed($0) },gateway:gateway,checkpoint:{ slot,_ in
        legs[slot].submitted = true
        try journal.savePayout(row,legs:legs,child:child.childId)
        row = try journal.get(journey)
      })
    XCTAssertEqual(Set(sent).count,count)
    XCTAssertEqual(try row.next(),.reconcile(childId:child.childId,engine:.privatePayout))
    EarnFlowHost.revokeGrant()
    try await EarnPrivatePayoutGroup.submit(count:count,authorized:false,check:{ XCTFail("observer authorization") },completed:{ _ in false },
      signed:{ _ in XCTFail("observer signed"); throw WalletFailure.invalid },gateway:gateway,checkpoint:{ _,_ in XCTFail("observer submitted") })
    let restarted = EarnFlowJournal(store:store,record:wallet)
    XCTAssertEqual(try restarted.payout(restarted.get(journey)).filter(\.submitted).count,count)
    XCTAssertThrowsError(try EarnFlowHost.requireSpendGrant(restarted.get(journey),now:clock()))
    try restarted.observe(journey,revision:row.revision,childId:child.childId,status:.complete)
    XCTAssertEqual(try restarted.get(journey).next(),.runPrepared(childId:"gas",engine:.gasBootstrap))
  }
}

extension EarnFlowHostTests {
  @MainActor func testForegroundContinuationPollsOnePendingReceiptAdvancesNextChildAndStopsOnBlur() async throws {
    let runner = EarnForegroundContinuation()
    let done = expectation(description:"next prepared child executed")
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close(); EarnFlowHost.revokeGrant() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store,record:wallet), id = "journey"
    let record = try EarnFlowRecord(id:id,chainId:1,registry:"fixture",reservation:EarnFlowHost.encode(["walletGeneration":wallet.journalId]),
      review:"fixed limits",snapshot:EarnFlowHost.encode(["review":["expiresAtMs":100000]]),children:[
        EarnFlowChild(childId:"payout",engine:"private-payout"),EarnFlowChild(childId:"next",engine:"gas-bootstrap")])
    try journal.insert(record)
    let grant = try EarnFlowHost.grantDigest(record)
    try journal.approveWithdrawal(id,revision:1,digest:grant)
    var row = try journal.get(id)
    try EarnFlowHost.activateGrant(row,now:1000)
    _ = try journal.claim(id,revision:row.revision,authorize:{})
    var turns = 0, authorized = true, spends = 0
    runner.start(key:"wallet/journey",delay:1_000_000,authorized:{
      _ = try EarnFlowHost.requireSpendGrant(journal.get(id),now:1001)
    },step:{
      turns += 1
      row = try journal.get(id)
      switch try row.next() {
      case .reconcile("payout",.privatePayout):
        if turns == 2 { try journal.observe(id,revision:row.revision,childId:"payout",status:.complete) }
      case .runPrepared("next",.gasBootstrap):
        _ = try journal.claim(id,revision:row.revision,authorize:{ _ = try EarnFlowHost.requireSpendGrant(row,now:1001) })
        spends += 1; done.fulfill(); return false
      default: XCTFail("Unrecognized checkpoint"); return false
      }
      return true
    })
    runner.start(key:"wallet/journey",delay:1,authorized:{},step:{ XCTFail("duplicate runner"); return false })
    await fulfillment(of:[done],timeout:1)
    XCTAssertEqual(spends,1)
    let wake = expectation(description:"pending receipt observed")
    runner.start(key:"wallet/journey",delay:1_000_000,authorized:{ try require(authorized) },step:{
      wake.fulfill(); authorized = false; return true
    })
    await fulfillment(of:[wake],timeout:1)
    try await Task.sleep(nanoseconds:5_000_000)
    XCTAssertFalse(runner.contains("wallet/journey"))
    XCTAssertEqual(spends,1)
  }
}

extension EarnFlowHostTests {
  @MainActor func testPublicSplitAllocationShowsFrozenInputsAndOnlyUnderlyingOutput() throws {
    let owner = "0x"+String(repeating:"ab",count:20)
    func child(_ purpose:String,_ input:String,_ minimum:String,_ estimate:String,_ fee:Int) -> [String:Any] {
      ["recipient":owner,"inputAtoms":input,"minimumOutputAtoms":minimum,"estimatedOutputAtoms":estimate,"providerFeeBps":fee,
       "suballocation":["purpose":purpose,"distributionBudgetAtoms":"100","slotGasInputUsdcAtoms":"10"]]
    }
    let gas = child("gas-reserve","10","99000","100000",8), underlying = child("vault-underlying","90","80","88",3)
    let pair = try EarnPrivatePayoutBinding.publicAllocation(owner:owner,input:"100",sublegs:[gas,underlying])
    let reserve: [String:Any] = ["slotGasInputUsdcAtoms":"10","gasAsset":["symbol":"ETH","decimals":18] as [String:Any]]
    let review: [String:Any] = ["gasReserve":reserve,"sources":[["allocations":[pair]]]]
    let row = try EarnFlowRecord(id:"journey",chainId:1,registry:"fixture",reservation:"{}",review:"fixture",snapshot:EarnFlowHost.encode(["review":review]),children:[EarnFlowChild(childId:"payout",engine:"private-payout")])
    let publicReview = try EarnValues.object(EarnFlowHost.snapshot(row)["review"] as Any)
    XCTAssertEqual(try EarnFlowHost.encode(publicReview),try EarnFlowHost.encode(review))
    XCTAssertEqual(pair["minimumOutputAtoms"] as? String,"80")
    XCTAssertEqual(pair["estimatedOutputAtoms"] as? String,"88")
    XCTAssertEqual(pair["providerFeeBps"] as? Int,8)
    let onlyGas = try EarnPrivatePayoutBinding.publicAllocation(owner:owner,input:"10",sublegs:[gas])
    XCTAssertEqual(onlyGas["minimumOutputAtoms"] as? String,"0")
    XCTAssertThrowsError(try EarnPrivatePayoutBinding.publicAllocation(owner:owner,input:"99",sublegs:[gas,underlying]))
    XCTAssertThrowsError(try EarnPrivatePayoutBinding.publicAllocation(owner:owner,input:"100",sublegs:[underlying,gas]))
  }
}

extension EarnFlowHostTests {
  @MainActor func testPendingDepositUsesUnchangedActiveRegistrationWithoutRewritingOriginalReference() throws {
    guard ProcessInfo.processInfo.environment["GIZU_TEST_FIXTURE_REGISTRY_PIN"] == "1" else {
      throw XCTSkip("Fixture-pinned core required")
    }
    func fixture(_ name: String) throws -> [String: Any] {
      let url = try XCTUnwrap(Bundle.module.url(forResource:name,withExtension:"json",subdirectory:"Fixtures"))
      return try EarnFlowHost.object(String(contentsOf:url,encoding:.utf8))
    }
    let original = try fixture("earn-vault-registry"), variants = try fixture("review-registry-continuation")
    let originalBody = try EarnValues.object(original["body"] as Any)
    let entries = try XCTUnwrap(originalBody["entries"] as? [[String:Any]])
    let descriptor = try EarnValues.object(entries[0]["descriptor"] as Any)
    let reference: [String:Any] = ["vaultId":try rpcText(descriptor,"vaultId"),"descriptorHash":try rpcText(descriptor,"descriptorHash"),"registryRevision":"13"]
    let savedReference = try EarnFlowHost.encode(reference)
    let pending = EarnFlowRecord(id:"checkpointed-at-revision-one",chainId:8453,registry:try EarnFlowHost.encode(original),
      reservation:try EarnFlowHost.encode(["vaultRef":reference,"walletGeneration":"generation"]),review:"fixed-review",snapshot:"{}",
      children:[EarnFlowChild(childId:"settled-source",engine:"source-funding",status:.complete),EarnFlowChild(childId:"remaining-vault",engine:"vault-deposit")])
    let compiled = ControlledEarnProvider()
    func check(_ name:String,_ refresh:Bool = true, reference proposed:[String:Any]? = nil) throws -> (String,[String:Any],EarnFlowPolicy) {
      let artifact = try EarnValues.object(variants[name] as Any), body = try EarnValues.object(artifact["body"] as Any)
      return try EarnFlowHost.currentRegistration(proposed ?? reference,capabilities:["earnVaultContractVersion":3,"registry":artifact,
        "entries":body["entries"] as Any,"executionPolicies":body["executionPolicies"] as Any],allowNewRevision:refresh,policies:[compiled])
    }
    let (active, actual, policy) = try check("unchanged")
    XCTAssertEqual(try rpcText(EarnValues.object(EarnFlowHost.object(active)["body"] as Any),"revision"),"14")
    XCTAssertEqual(try EarnFlowHost.encode(actual),try EarnFlowHost.encode(descriptor))
    XCTAssertTrue(policy as AnyObject === compiled)
    XCTAssertEqual(try EarnFlowHost.encode(reference),savedReference)
    XCTAssertEqual(try EarnFlowHost.encode(EarnValues.object(EarnFlowHost.object(pending.reservation)["vaultRef"] as Any)),savedReference)
    XCTAssertEqual(pending.registry,try EarnFlowHost.encode(original))
    XCTAssertEqual(pending.id,"checkpointed-at-revision-one")
    XCTAssertEqual(try pending.next(),.runPrepared(childId:"remaining-vault",engine:.vaultDeposit))
    XCTAssertThrowsError(try check("unchanged",false))
    var currentReference = reference
    currentReference["registryRevision"] = "14"
    XCTAssertNoThrow(try check("unchanged",false,reference:currentReference))
    XCTAssertNoThrow(try check("unchanged",true,reference:currentReference))
    var futureReference = reference
    futureReference["registryRevision"] = "15"
    XCTAssertThrowsError(try check("unchanged",true,reference:futureReference),"Signed current revision must not roll back a pending journey")
    for invalid in ["014","14e0","-1","100000000000000000000"] {
      var malformed = reference
      malformed["registryRevision"] = invalid
      XCTAssertThrowsError(try check("unchanged",true,reference:malformed),invalid)
    }
    for variant in ["removed","disabled","changedDescriptor","changedPolicy"] {
      XCTAssertThrowsError(try check(variant),variant)
    }
  }
}

extension EarnFlowHostTests {
  @MainActor func testCanonicalBaseExitCapsReturnAuthorizationAndKeepsHistoricalRegistry() throws {
    guard ProcessInfo.processInfo.environment["GIZU_TEST_FIXTURE_REGISTRY_PIN"] == "1" else { throw XCTSkip("Fixture-pinned core required") }
    func fixture(_ name:String) throws -> String {
      try String(contentsOf:XCTUnwrap(Bundle.module.url(forResource:name,withExtension:"json",subdirectory:"Fixtures")),encoding:.utf8)
    }
    for separateGas in [false,true] {
      let registry = try fixture(separateGas ? "portfolio-vault-registry":"base-usdc-vault-registry")
      var cycle: [String:Any]
      if separateGas {
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with:Data(fixture("portfolio-vault-cycles").utf8)) as? [[String:Any]])
        cycle = try XCTUnwrap(rows.first { $0["chainId"] as? Int == 8453 })
      } else { cycle = try EarnFlowHost.object(fixture("base-usdc-vault-cycle")) }
      let baseWallet = try record(verified:true)
      defer { baseWallet.close() }
      let ref = try EarnValues.object(cycle["vaultRef"] as Any), descriptor = try EarnValues.object(cycle["descriptor"] as Any)
      let index = try XCTUnwrap(cycle["cycleIndex"] as? UInt32), intent = "earn-v3:\(baseWallet.journalId):\(try rpcText(ref,"vaultId")):\(index)"
      cycle["walletGeneration"] = baseWallet.journalId; cycle["intentId"] = intent
      let cycles = String(decoding:try JSONSerialization.data(withJSONObject:[cycle]),as:UTF8.self)
      let wallet = try WalletRecord(id:baseWallet.id,credential:baseWallet.credential,entropy:baseWallet.entropy,verified:true,
        earnChain:8453,earnCycleIndex:Int(index),earnCycles:cycles)
      defer { wallet.close() }
      let store = try storage(); try store.save(wallet)
      let journal = EarnFlowJournal(store:store,record:wallet)
      let depositId = try rpcText(cycle,"depositJourneyId")
      try journal.insert(EarnFlowRecord(id:depositId,chainId:8453,registry:registry,reservation:try EarnFlowHost.encode(cycle),
        review:"original",snapshot:"{}",children:[EarnFlowChild(childId:"original-deposit",engine:"vault-deposit")]))
      let owner = try deriveEarnDistributionAddresses(entropy:wallet.entropy,chainId:8453,cycleIndex:index,count:1)[0]
      let privateAccount = try deriveAccountAddresses(entropy:wallet.entropy)[2]
      let asset = try EarnValues.object(descriptor["asset"] as Any), token = try rpcText(asset,"address")
      let portion: [String:Any] = ["cycleIndex":index,"investmentSlot":0,"returnRevision":1,"vault":ref,"walletGeneration":wallet.journalId,
        "withdrawalAction":"redeem","selectedSharesAtoms":"10","minimumAssetsAtoms":"1000","maximumGasFeeAtoms":"200",
        "maximumReturnGasFeeAtoms":"100","recipient":owner,"privateRecipient":privateAccount,"maximumProviderFeeBps":0,
        "minimumPrivateCreditAtoms":"800","chainId":8453,"vaultAddress":try rpcText(descriptor,"address"),"assetAddress":token]
      var row = try EarnFlowRecord(id:"withdrawal",chainId:8453,registry:registry,reservation:EarnFlowHost.encode(["walletGeneration":wallet.journalId]),
        review:"fixed",snapshot:EarnFlowHost.encode(["portions":[portion],"expiresAtMs":UInt64(4102444800000)]),children:[
          EarnFlowChild(childId:"exit",engine:"vault-withdraw"),EarnFlowChild(childId:"return",engine:"private-return"),EarnFlowChild(childId:"credit",engine:"verify-credit")])
      try journal.insert(row)
      let exitBinding = try EarnGuardedVaultChild(row:row,child:row.children[0],wallet:wallet,flow:journal)
      let request = exitBinding.sponsorRequest(deadline:4102444800000,envelope:"authenticated-exit",maximum:"100")
      XCTAssertEqual(request["sealedRegistryJson"] as? String,registry)
      XCTAssertEqual(request["vaultCallEnvelope"] as? String,"authenticated-exit")
      XCTAssertEqual(request["action"] as? String,"gas-bootstrap")
      XCTAssertNil(request["sharesAtoms"])
      XCTAssertEqual(try EarnFlowHost.encode(EarnValues.object(request["vault"] as Any)),try EarnFlowHost.encode(ref))
      let tx = "0x"+String(repeating:"aa",count:32), op = "0x"+String(repeating:"bb",count:32)
      var step = EarnVaultStep(EarnExecutionCall(to:token,data:"0x12",valueWei:"0",nonce:7,gasLimit:100000,maxFeePerGasWei:"2",priorityFeePerGasWei:"1"),index:0)
      step.status = "finalized"; step.transactionHash = tx
      var call = EarnGuardedSignedCall(step:step,action:"redeem",owner:owner,vault:try rpcText(descriptor,"address"),token:token,router:"router",
        reviewHash:tx,operationId:exitBinding.operationId,planRevision:1,receiptEnvelope:"exit-receipt",exact:"10",bound:"1000",routerCall:true)
      call.sponsor = EarnBaseSignedOperation(userOperationHash:op,maximumFeeAtoms:"100",retainedGasTokenAtoms:"0",sponsorEnvelope:"exit-sponsor")
      try journal.persistGuarded(row,childId:"exit",transcript:[call]); row = try journal.get(row.id)
      var evidence = portion
      evidence["transactionHash"] = tx; evidence["blockHash"] = "0x"+String(repeating:"cc",count:32)
      evidence["userOperationHash"] = op; evidence["gasToken"] = try fundingUsdc(8453); evidence["actualGasFeeTokenAtoms"] = "20"
      evidence["receiptEnvelope"] = "exit-receipt"; evidence["burnedSharesAtoms"] = "10"; evidence["receivedAssetsAtoms"] = "1000"
      try journal.observe(row.id,revision:row.revision,childId:"exit",status:.complete,userOperationHash:op,receivedAssets:"1000",canonicalHash:tx,
        evidence:JSONSerialization.data(withJSONObject:evidence),exitEnvelope:"exit-receipt")
      row = try journal.get(row.id)
      let binding = try EarnGuardedVaultChild(row:row,child:row.children[1],wallet:wallet,flow:journal)
      let policy = EarnBaseSponsorPolicy(tokenHash:"",entryPointHash:"",implementationHash:"",paymasterHash:"",maximumFeeAtoms:"100")
      let saved = try EarnGuardedReturn(binding,row:row,flow:journal,wallet:wallet,basePolicy:policy)
      XCTAssertEqual(saved.remainingGas,"100")
      let terms = try saved.authorization(), transport = try EarnValues.object(terms["returnTransport"] as Any)
      XCTAssertEqual(terms["maxGasCostAtoms"] as? String,"100")
      XCTAssertEqual(transport["maximumFeeTokenAtoms"] as? String,"100")
      XCTAssertEqual(saved.exitSponsorEnvelope,"exit-sponsor")
      XCTAssertEqual(binding.operationId,exitBinding.operationId)
      XCTAssertEqual(binding.reference["registryRevision"] as? String,"13")
    }
  }
}
