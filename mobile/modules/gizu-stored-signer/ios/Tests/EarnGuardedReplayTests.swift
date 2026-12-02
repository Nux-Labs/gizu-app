import XCTest
@testable import GizuStoredSignerNative

final class EarnGuardedReplayTests: WalletTestCase {
  @MainActor private func signedDeposit(expiry: UInt64 = 5000, persist: Bool = true) throws -> (EarnFlowJournal, EarnFlowRecord, EarnGuardedSignedCall) {
    let store = try storage(), wallet = try record(verified: true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    let child = EarnFlowChild(childId: "deposit", engine: "vault-deposit")
    let initial = try EarnFlowRecord(id: "saved", chainId: 143, registry: "sealed historical registry",
      reservation: EarnFlowHost.encode(["walletGeneration":wallet.journalId]), review: "fixed deposit",
      snapshot: EarnFlowHost.encode(["review":["expiresAtMs":UInt64(10000)]]), children: [child])
    try journal.insert(initial)
    let digest = try EarnFlowHost.grantDigest(initial)
    try journal.approveWithdrawal(initial.id, revision: initial.revision, digest: digest)
    var row = try journal.get(initial.id)
    try EarnFlowHost.activateGrant(row, now: 1000)
    let raw = "0x123456", hash = try earnContractCodeHash(code: raw), review = "0x"+String(repeating:"aa",count:32)
    row = try journal.bindPreparedReview(row, childId: child.childId, hash: review, grant: digest)
    var step = EarnVaultStep(EarnExecutionCall(to: "router", data: "0x12", valueWei: "0", nonce: 7,
      gasLimit: 100000, maxFeePerGasWei: "2", priorityFeePerGasWei: "1"), index: 0)
    step.status = "signed"; step.raw = raw; step.transactionHash = hash
    let call = EarnGuardedSignedCall(step: step, action: "deposit", owner: "owner", vault: "vault", token: "token", router: "router",
      reviewHash: review, operationId: "original-operation", planRevision: 1, receiptEnvelope: nil, exact: "100", bound: "90",
      routerCall: false, expiresAtMs: expiry)
    if persist { try journal.persistGuarded(row, childId: child.childId, transcript: [call]) }
    return (journal, try journal.get(row.id), call)
  }

  @MainActor func testSignedDepositReplaysOnlyStoredBytesWhenCurrentAdmissionIsUnavailable() async throws {
    defer { EarnFlowHost.revokeGrant() }
    let (journal, row, call) = try signedDeposit()
    var admissions = 0, runtimes = 0, sent = [String]()
    try await EarnGuardedReplay.admit(row, flow: journal, now: 1001, currentAdmission: {
      admissions += 1
      throw EarnFlowFailure.unsupportedExecutor
    })
    try await EarnGuardedReplay.submitDeposit(row, flow: journal, call: call, receiptStatus: "signed", now: {1001}, authorize: {},
      verifyRuntime: { runtimes += 1 }, transport: { raw in sent.append(raw); return call.step.transactionHash! })
    XCTAssertEqual(admissions, 0)
    XCTAssertEqual(runtimes, 1)
    XCTAssertEqual(sent, [call.step.raw!])
    XCTAssertEqual(try journal.get(row.id).revision, row.revision)
  }

  @MainActor func testPreparedFinalizedPrefixExpiredGrantAndMismatchedReviewRequireCurrentAdmission() async throws {
    defer { EarnFlowHost.revokeGrant() }
    for variant in ["prepared", "finalized-prefix", "expired-grant", "mismatched-review", "expired-call", "revoked-grant"] {
      let (journal, original, call) = try signedDeposit(expiry: variant == "expired-call" ? 1001 : 5000, persist: variant != "prepared")
      var row = original
      if variant == "finalized-prefix" {
        var settled = call; settled.step.status = "finalized"
        try journal.persistGuarded(row, childId: "deposit", transcript: [settled]); row = try journal.get(row.id)
      } else if variant == "mismatched-review" {
        let digest = try EarnFlowHost.requireSpendGrant(row, now: 1001)
        row = try journal.bindPreparedReview(row, childId: "deposit", hash: "0x"+String(repeating:"bb",count:32), grant: digest)
      } else if variant == "revoked-grant" { EarnFlowHost.revokeGrant() }
      let now: UInt64 = variant == "expired-grant" ? 1000000 : 1001
      var admissions = 0, sent = 0
      do {
        try await EarnGuardedReplay.admit(row, flow: journal, now: now, currentAdmission: {
          admissions += 1; throw EarnFlowFailure.unsupportedExecutor
        })
        XCTFail(variant)
      } catch {}
      XCTAssertEqual(admissions, 1, variant)
      do {
        try await EarnGuardedReplay.submitDeposit(row, flow: journal, call: call, receiptStatus: "signed", now: {now}, authorize: {},
          verifyRuntime: {}, transport: { _ in sent += 1; return call.step.transactionHash! })
        XCTFail(variant)
      } catch {}
      XCTAssertEqual(sent, 0, variant)
    }
  }

  @MainActor func testReplayRechecksJournalAfterRuntimeAndCannotSubmitPendingOrChangedBytes() async throws {
    defer { EarnFlowHost.revokeGrant() }
    for variant in ["pending", "changed-bytes", "stale-row"] {
      let (journal, row, call) = try signedDeposit()
      var candidate = call, sent = 0
      if variant == "changed-bytes" { candidate.step.raw = "0x9876" }
      do {
        try await EarnGuardedReplay.submitDeposit(row, flow: journal, call: candidate, receiptStatus: variant == "pending" ? "pending" : "signed",
          now: {1001}, authorize: {}, verifyRuntime: {
            if variant == "stale-row" {
              _ = try journal.bindPreparedReview(row, childId: "deposit", hash: call.reviewHash,
                grant: EarnFlowHost.requireSpendGrant(row, now: 1001))
            }
          }, transport: { _ in sent += 1; return call.step.transactionHash! })
        XCTFail(variant)
      } catch {}
      XCTAssertEqual(sent, 0, variant)
    }
  }
}
