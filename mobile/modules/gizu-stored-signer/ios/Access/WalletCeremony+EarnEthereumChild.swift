import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  /// Return true only when this exact native child belongs to the compiled Ethereum adapter.
  /// Freshly prepared call bounds and hashes delegate from the saved native passkey grant.
  func advanceEthereumDeposit(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy,
    walletId: String, userInitiated: Bool) async throws -> Bool {
    guard policy.policyId == "ethereum-morpho-v2-deposit-v1", policy.chainId == 1, row.withdrawalRequest == nil else { return false }
    let id: String
    switch try row.next() {
    case .runPrepared(let selected, .vaultDeposit), .reconcile(let selected, .vaultDeposit): id = selected
    default: return false
    }
    guard let child = row.children.first(where: { $0.childId == id }) else { throw WalletFailure.invalid }
    let binding = try EarnEthereumDepositBinding(row: row, child: child, runtime: policy.runtime)
    let identity = try flowWallet(walletId)
    defer { identity.close() }
    try binding.checkWallet(identity, walletId: walletId)
    let journal = EarnVaultJournal(store: store, record: identity, childId: binding.operationId)
    let rpc = EarnVaultRPC()
    try await reconcileEarnVault(journal, rpc: rpc)
    try checkAuthorization()

    func recordProgress(_ op: EarnVaultRecord) throws {
      if op.cancelled || op.steps.contains(where: { $0.status == "reverted" }) {
        try flow.observe(row.id, revision: flow.get(row.id).revision, childId: id, status: .failed)
      } else if op.complete {
        guard let settled = op.steps.last?.settledShares, let tx = op.steps.last?.transactionHash,
          try EarnValues.atLeast(settled, binding.minimumShares) else { throw WalletFailure.invalid }
        var snapshot = try EarnFlowHost.object(row.snapshot)
        guard var investments = snapshot["investments"] as? [[String: Any]], investments.indices.contains(binding.slot)
        else { throw WalletFailure.invalid }
        investments[binding.slot]["status"] = "invested"
        investments[binding.slot]["depositedAtoms"] = op.proposal.amountAtoms
        investments[binding.slot]["sharesAtoms"] = settled
        investments[binding.slot]["transactionHash"] = tx
        snapshot["investments"] = investments
        snapshot["depositedAtoms"] = try earnAmountSum(values: investments.map { try rpcText($0, "depositedAtoms") })
        snapshot["sharesAtoms"] = try earnAmountSum(values: investments.map { try rpcText($0, "sharesAtoms") })
        try flow.observe(row.id, revision: flow.get(row.id).revision, childId: id, status: .complete,
          snapshot: EarnFlowHost.encode(snapshot), canonicalHash: tx)
      }
    }

    if let existing = try journal.all().first {
      try require(existing.operationId == binding.operationId)
      if existing.complete || existing.cancelled {
        try recordProgress(existing)
        return true
      }
      if !existing.canResume || !userInitiated { return true }
    } else if !userInitiated { return true }
    try assertCashoutInactive(store: store, record: identity)
    try await checkEthereumChildAdmission(row: row, policy: policy)
    try checkAuthorization()
    if try journal.all().isEmpty {
      let plan = try await ConfidentialBalance().ethereumDepositPlan(owner: binding.recipient, operationId: binding.operationId)
      let proposal = try binding.proposal(plan, now: UInt64(Date().timeIntervalSince1970 * 1000))
      try checkAuthorization()
      _ = try journal.create(proposal)
    }
    var slotRow = try EarnFlowHost.object(binding.catalogueRow)
    slotRow["investmentSlot"] = binding.slot
    let signerRow = try EarnFlowHost.encode(slotRow)
    let engine = EarnVaultEngine(store: store, journal: journal, rpc: rpc, makeSigner: { proposal, entropy in
      let core = try EarnVaultOperationV3(registryJson: binding.registry, savedRowJson: signerRow,
        walletGeneration: binding.generation, slot: UInt32(binding.slot), proposalJson: proposal, entropy: entropy)
      let revision = try JSONDecoder().decode(EarnVaultProposal.self, from: Data(proposal.utf8)).revision
      return EarnEthereumDepositSigner(core, binding: binding, revision: revision)
    }, descriptorBinding: binding)
    defer { engine.close() }
    let lower = try journal.get(binding.operationId)
    let review = try await engine.prepare(lower.operationId, revision: lower.revision)
    try checkAuthorization()
    let grant = try EarnFlowHost.requireSpendGrant(row, now: UInt64(Date().timeIntervalSince1970 * 1000))
    let delegation = try flow.bindPreparedReview(row, childId: id, hash: review.hash, grant: grant)
    if child.status == .prepared {
      try require(try flow.claim(row.id, revision: delegation.revision, authorize: { try self.checkAuthorization() }) == .execute(id))
    }
    do {
      try await engine.execute(review, authority: {
        try self.checkAuthorization()
        let active = try flow.get(row.id)
        try require(try EarnFlowHost.requireSpendGrant(active, now: UInt64(Date().timeIntervalSince1970 * 1000)) == grant &&
          active.delegatedReviews?[id] == review.hash)
      })
    } catch {
      try checkAuthorization()
      if try journal.get(binding.operationId).unresolved.isEmpty { throw error }
    }
    try recordProgress(journal.get(binding.operationId))
    return true
  }

  private func checkEthereumChildAdmission(row: EarnFlowRecord, policy: EarnFlowPolicy) async throws {
    let saved = try EarnFlowHost.object(row.reservation)
    let ref = try EarnValues.object(saved["vaultRef"] as Any)
    let (_, descriptor, current) = try await currentRegistration(ref, allowNewRevision: true)
    let historical = try EarnValues.object(saved["descriptor"] as Any)
    try require(current.policyId == policy.policyId && current.actions == policy.actions &&
      NSDictionary(dictionary: historical).isEqual(to: descriptor))
    try await verifyEarnExecutor(policy, descriptor: descriptor)
  }
}
