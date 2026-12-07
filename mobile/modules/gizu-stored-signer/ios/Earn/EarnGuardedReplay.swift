import Foundation

/// Exact-byte recovery never grants authority for a remaining unsigned router call.
@MainActor internal enum EarnGuardedReplay {
  static func admit(_ row: EarnFlowRecord, flow: EarnFlowJournal, now: UInt64,
    currentAdmission: () async throws -> Void) async throws {
    if try pendingDeposit(row, flow: flow, now: now) != nil { return }
    try await currentAdmission()
  }

  static func pendingDeposit(_ row: EarnFlowRecord, flow: EarnFlowJournal, now: UInt64) throws -> EarnGuardedSignedCall? {
    guard case .reconcile(let child, .vaultDeposit) = try row.next(),
      try flow.get(row.id).revision == row.revision,
      let call = try flow.guardedTranscript(row, childId: child).last,
      call.action == "deposit", call.step.status == "signed", let raw = call.step.raw, !raw.isEmpty,
      let expires = call.expiresAtMs, expires > now, row.delegatedReviews?[child] == call.reviewHash,
      (try? EarnFlowHost.requireSpendGrant(row, now: now)) != nil else { return nil }
    if let sponsor = call.sponsor {
      _ = try EarnValues.hash(sponsor.userOperationHash)
      _ = try EarnFlowHost.object(raw)
    } else {
      guard let hash = call.step.transactionHash, try earnContractCodeHash(code: raw) == EarnValues.hash(hash) else { return nil }
    }
    return call
  }

  static func submitDeposit(_ row: EarnFlowRecord, flow: EarnFlowJournal, call: EarnGuardedSignedCall,
    receiptStatus: String, now: () -> UInt64, authorize: () throws -> Void,
    verifyRuntime: () async throws -> Void, transport: (String) async throws -> String) async throws {
    func checked() throws -> String {
      guard receiptStatus == "signed", let saved = try pendingDeposit(row, flow: flow, now: now()),
        saved.step.raw == call.step.raw, saved.reviewHash == call.reviewHash,
        saved.operationId == call.operationId, saved.planRevision == call.planRevision,
        saved.step.nonce == call.step.nonce, saved.owner == call.owner,
        saved.sponsor == call.sponsor, let raw = saved.step.raw else { throw WalletFailure.invalid }
      return raw
    }
    _ = try checked()
    try await flow.checkpointSignedActivity(authority: authorize)
    try await verifyRuntime()
    try authorize()
    let raw = try checked()
    let expected = try EarnValues.hash(call.sponsor?.userOperationHash ?? call.step.transactionHash ?? "")
    try require(try await transport(raw).lowercased() == expected)
  }
}
