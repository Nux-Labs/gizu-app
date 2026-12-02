import CryptoKit
import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func flowWallet(_ walletId: String) throws -> WalletRecord {
    let record = try store.load()
    guard record.verified && record.id == walletId else {
      record.close()
      throw WalletFailure.invalid
    }
    return record
  }

  func verifyEarnExecutor(_ policy: EarnFlowPolicy, descriptor: [String: Any]) async throws {
    guard let chain = descriptor["chainId"] as? Int, let vault = descriptor["address"] as? String,
      policy.policyId == descriptor["executionPolicyId"] as? String else { throw WalletFailure.invalid }
    let network = try EarnVaultRuntimeVerifier.network(chain)
    try await EarnVaultRuntimeVerifier(rpc: EarnVaultRPC(network: network))
      .verify(chain: chain, vault: vault, policy: policy.runtime, descriptor: descriptor)
    try await policy.verifyReadiness(descriptor: descriptor)
  }

  func findEarnDepositV3(_ walletId: String, vaultId: String) throws -> Any {
    let record = try flowWallet(walletId)
    defer { record.close() }
    let rows = try EarnFlowJournal(store: store, record: record).activeRows()
    for row in rows.reversed() where !row.cancelled && row.withdrawalRequest == nil {
      let value = try EarnFlowHost.snapshot(row)
      if (value["vault"] as? [String: Any])?["vaultId"] as? String == vaultId,
        value["phase"] as? String != "invested" { return value }
    }
    return NSNull()
  }

  func currentRegistration(_ ref: [String: Any], allowNewRevision: Bool) async throws ->
    (String, [String: Any], EarnFlowPolicy) {
    try EarnFlowHost.currentRegistration(ref, capabilities: await ConfidentialBalance().vaultCapabilities(),
      allowNewRevision: allowNewRevision, policies: EarnFlowHost.qualifiedPolicies)
  }

  func prepareEarnDepositV3(_ walletId: String, ref: [String: Any], budget: String,
    draftId: String?) async throws -> [String: Any] {
    guard !EarnFlowHost.qualifiedPolicies.isEmpty else { throw EarnFlowFailure.unsupportedExecutor }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try assertCashoutInactive(store: store, record: wallet)
    let journal = EarnFlowJournal(store: store, record: wallet)
    guard let history = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]],
      let vaultId = ref["vaultId"] as? String else { throw WalletFailure.invalid }
    var admission = try journal.admissionForRequest(ref, draftId: draftId, reservedIds: Set(history.compactMap { $0["depositJourneyId"] as? String }))
    let reserved = admission.flatMap { saved in history.first { $0["depositJourneyId"] as? String == saved.id } }
    if let prior = admission, reserved == nil {
      try journal.discardUnreservedAdmission(prior)
      admission = nil
    }
    let refJSON: String
    let registry: String
    let descriptor: [String: Any]
    let policy: EarnFlowPolicy
    if let prior = admission, let reserved {
      let reference = try EarnFlowHost.object(prior.ref)
      try require(reference["vaultId"] as? String == vaultId && reference["descriptorHash"] as? String == ref["descriptorHash"] as? String &&
        prior.budget == budget && (draftId == nil || draftId == prior.id))
      try validateSavedEarnVault(rowJson: EarnFlowHost.encode(reserved))
      let sealed = try EarnFlowHost.object(resolveSealedEarnVault(registryJson: prior.registry, refJson: prior.ref))
      guard let desc = sealed["descriptor"] as? [String: Any], let registration = sealed["policy"] as? [String: Any],
        sealed["bodyHash"] as? String == reserved["registryBodyHash"] as? String,
        let saved = reserved["vaultRef"] as? [String: Any], NSDictionary(dictionary: saved).isEqual(to: reference)
      else { throw WalletFailure.invalid }
      (refJSON, registry, descriptor) = (prior.ref, prior.registry, desc)
      policy = try EarnFlowHost.policy(desc, registration: registration, policies: EarnFlowHost.qualifiedPolicies)
    } else {
      refJSON = try EarnFlowHost.encode(ref)
      (registry, descriptor, policy) = try await currentRegistration(ref, allowNewRevision: false)
    }
    try await verifyEarnExecutor(policy, descriptor: descriptor)
    try checkAuthorization()
    if let pending = try findEarnDepositV3(walletId, vaultId: vaultId) as? [String: Any] {
      guard let saved = pending["vault"] as? [String: Any],
        try EarnFlowHost.encode(saved) == refJSON, pending["budgetAtoms"] as? String == budget,
        draftId == nil || pending["journeyId"] as? String == draftId else { throw WalletFailure.invalid }
      return pending
    }
    let savedIds = try journal.identifiers().union(journal.reservedAdmissionIds())
    // A restored catalogue without its execution journal cannot prove that a child never signed.
    for cycle in history where cycle["earnContractVersion"] as? Int == 3 {
      guard let previousId = cycle["depositJourneyId"] as? String, savedIds.contains(previousId) || admission?.id == previousId
      else { throw WalletFailure.unavailable }
    }
    let id = draftId ?? admission?.id ?? "deposit_" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    do { try checkPrivateRead(wallet) } catch {
      try checkAuthorization()
      let screen = try await presentWalletUI()
      try await screen.confirm("Check available deposit funding",
        "Allow a read-only balance check for your confidential account. You will review the vault deposit before approving spending.")
      _ = try await authorize(wallet.credential, walletId: wallet.id,
        purpose: "earn-flow-read:v3:\(wallet.journalId):\(id)")
      let current = try flowWallet(wallet.id)
      defer { current.close() }
      try require(current.journalId == wallet.journalId)
      try grantPrivateReads(current)
    }
    try checkPrivateRead(wallet)
    let pending = EarnFlowJournal.Admission(id: id, registry: registry, ref: refJSON, budget: budget)
    try journal.beginAdmission(pending)
    var reservation: String
    do {
      if let reserved { reservation = try EarnFlowHost.encode(reserved) }
      else { reservation = try store.reserveEarnVaultCycle(wallet, registry: registry, vaultRef: refJSON,
        draftId: id, grossAtoms: budget) }
    } catch {
      try journal.discardUnreservedAdmission(pending)
      throw error
    }
    if let gas = policy.runtime.gasPayout {
      let reserved = try EarnFlowHost.object(reservation)
      reservation = try store.freezeEarnGasReserve(wallet,intentId:rpcText(reserved,"intentId"),gasReserveJson:EarnFlowHost.encode(gas.reserve()))
    }
    let currentWallet = try flowWallet(walletId)
    defer { currentWallet.close() }
    let saved = try EarnFlowHost.object(reservation)
    guard let chain = saved["chainId"] as? Int, let cycle = saved["cycleIndex"] as? Int else { throw WalletFailure.invalid }
    let selectedWallet = try WalletRecord(id: currentWallet.id, credential: currentWallet.credential, entropy: Data(currentWallet.entropy),
      verified: currentWallet.verified, journalId: currentWallet.journalId, roleRegistry: currentWallet.roleRegistry,
      earnChain: chain, earnRecoveryRequired: currentWallet.earnRecoveryRequired, earnCycleIndex: cycle,
      earnCycles: currentWallet.earnCycles, discoveryHighWater: currentWallet.discoveryHighWater,
      discoveryRecoveryRequired: currentWallet.discoveryRecoveryRequired, catalogueRevision: currentWallet.catalogueRevision)
    defer { selectedWallet.close() }
    let plan = try await policy.prepare(record: selectedWallet, reservation: reservation)
    try checkAuthorization()
    let current = try flowWallet(walletId)
    defer { current.close() }
    try require(current.journalId == selectedWallet.journalId && current.earnCycles == selectedWallet.earnCycles)
    let row = EarnFlowRecord(id: id, chainId: selectedWallet.earnChain, registry: registry,
      reservation: reservation, review: plan.review, snapshot: try EarnFlowHost.bindDepositPlan(plan, wallet: selectedWallet, reservation: reservation, policy: policy), children: plan.children)
    let snapshot = try EarnFlowHost.snapshot(row)
    try require(snapshot["walletId"] as? String == walletId && snapshot["budgetAtoms"] as? String == budget)
    try journal.insert(row)
    return snapshot
  }

  func storedEarnDeposit(_ walletId: String, id: String, revision: Int?, command: String, withdrawal: Bool = false) async throws -> [String: Any] {
    let key = walletId + "/" + id
    let runner = EarnForegroundContinuation.shared
    if runner.contains(key) {
      if command == "cancel" { EarnFlowHost.revokeGrant() }
      else {
        let wallet = try flowWallet(walletId)
        defer { wallet.close() }
        let row = try EarnFlowJournal(store:store,record:wallet).get(id)
        try require((row.withdrawalRequest != nil) == withdrawal)
        return try EarnFlowHost.snapshot(row)
      }
    }
    let snapshot = try await advanceStoredEarnDeposit(walletId,id:id,revision:revision,command:command,withdrawal:withdrawal)
    guard command == "confirm" || command == "resume" else { return snapshot }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let row = try EarnFlowJournal(store:store,record:wallet).get(id)
    guard let digest = try? EarnFlowHost.requireSpendGrant(row,now:UInt64(Date().timeIntervalSince1970*1000)) else { return snapshot }
    switch try row.next() { case .complete,.recoveryRequired: return snapshot; default: break }
    // A continuation has no passkey UI path and never survives a process or foreground grant.
    let scope = try WalletCeremony(presenter:presenter,diagnostics:diagnostics,window:.swap)
    func current() throws -> EarnFlowRecord {
      try scope.checkAuthorization()
      let w = try scope.flowWallet(walletId)
      defer { w.close() }
      return try EarnFlowJournal(store:scope.store,record:w).get(id)
    }
    runner.start(key:key,authorized:{
      let latest = try current()
      try require(try EarnFlowHost.requireSpendGrant(latest,now:UInt64(Date().timeIntervalSince1970*1000)) == digest)
    },step:{
      let before = try current()
      _ = try await scope.advanceStoredEarnDeposit(walletId,id:id,revision:before.revision,command:"guided",withdrawal:withdrawal)
      let after = try current()
      if after.cancelled || after.needsReturnRenewal != nil { return false }
      switch try after.next() { case .complete,.recoveryRequired: return false; default: return true }
    },finish:{ scope.close() })
    return snapshot
  }

  private func advanceStoredEarnDeposit(_ walletId: String, id: String, revision: Int?, command: String, withdrawal: Bool) async throws -> [String:Any] {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let journal = EarnFlowJournal(store: store, record: wallet)
    var row = try journal.get(id)
    try require((row.withdrawalRequest != nil) == withdrawal)
    if let revision { try require(revision == row.revision) }
    if command == "cancel" {
      try journal.cancel(id, revision: row.revision)
    } else if !row.cancelled {
      var action = try row.next()
      let guided = command == "guided"
      let execute = command == "confirm" || command == "resume" || guided
      if guided { _ = try EarnFlowHost.requireSpendGrant(row,now:UInt64(Date().timeIntervalSince1970*1000)) }
      func readOnlyAction() -> Bool {
        switch action {
        case .runPrepared(_, .privateCredit), .reconcile(_, .privateCredit), .runPrepared(_, .verifyShares), .reconcile(_, .verifyShares): return true
        default: return withdrawal && !EarnFlowWithdrawal.needsSpendingAuthority(action)
        }
      }
      var observeCredit = readOnlyAction()
      if !execute && !observeCredit, case .runPrepared = action { return try EarnFlowHost.snapshot(row) }
      switch action {
      case .complete, .recoveryRequired: return try EarnFlowHost.snapshot(row)
      default: break
      }
      try validateSavedEarnVault(rowJson: row.reservation)
      let reservation = try EarnFlowHost.object(row.reservation)
      guard let catalogue = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]],
        let cycle = reservation["cycleIndex"] as? Int, let match = catalogue.first(where: { $0["cycleIndex"] as? Int == cycle }),
        reservation["walletGeneration"] as? String == wallet.journalId,
        match["depositJourneyId"] as? String == reservation["depositJourneyId"] as? String,
        let storedRef = match["vaultRef"] as? [String: Any] else { throw WalletFailure.invalid }
      if reservation["gasReserve"] != nil || match["gasReserve"] != nil {
        try require(try EarnFlowHost.encode(EarnValues.object(reservation["gasReserve"] as Any)) ==
          EarnFlowHost.encode(EarnValues.object(match["gasReserve"] as Any)))
      }
      guard let ref = reservation["vaultRef"] as? [String: Any] else { throw WalletFailure.invalid }
      let refJSON = try EarnFlowHost.encode(ref)
      try require(try EarnFlowHost.encode(storedRef) == refJSON)
      let sealed = try EarnFlowHost.object(resolveSealedEarnVault(registryJson: row.registry, refJson: refJSON))
      try require(sealed["bodyHash"] as? String == reservation["registryBodyHash"] as? String)
      guard let savedPolicy = reservation["executionPolicy"] as? [String: Any],
        let sealedPolicy = sealed["policy"] as? [String: Any],
        let savedDescriptor = reservation["descriptor"] as? [String: Any],
        let sealedDescriptor = sealed["descriptor"] as? [String: Any] else { throw WalletFailure.invalid }
      try require(try EarnFlowHost.encode(savedPolicy) == EarnFlowHost.encode(sealedPolicy) &&
        EarnFlowHost.encode(savedDescriptor) == EarnFlowHost.encode(sealedDescriptor))
      let policy = try EarnFlowHost.policy(sealedDescriptor, registration: sealedPolicy, policies: EarnFlowHost.qualifiedPolicies)
      if execute, case .reconcile = action {
        let prior = row.revision
        let sourceHandled = try await advanceEarnSource(row,flow:journal,policy:policy,walletId:walletId,userInitiated:false)
        let reconciled = sourceHandled ? true : try await advanceGuardedVault(row, flow: journal, policy: policy, walletId: walletId, userInitiated: false)
        if reconciled {
          row = try journal.get(id)
          if row.revision != prior {
            action = try row.next()
            guard case .runPrepared = action else { return try EarnFlowHost.snapshot(row) }
            observeCredit = readOnlyAction()
          }
        }
      }
      let maySpend: Bool
      switch action {
      case .runPrepared: maySpend = !observeCredit
      case .reconcile(_, .sourceFunding), .reconcile(_, .privatePayout), .reconcile(_, .vaultDeposit), .reconcile(_, .vaultWithdraw), .reconcile(_, .privateReturn):
        maySpend = execute
      default: maySpend = false
      }
      if maySpend {
        try require(execute && !wallet.discoveryRecoveryRequired && !wallet.earnRecoveryRequired)
        try assertCashoutInactive(store: store, record: wallet)
        if !withdrawal {
          try await EarnGuardedReplay.admit(row, flow: journal, now: UInt64(Date().timeIntervalSince1970*1000)) {
            let (_, descriptor, activePolicy) = try await currentRegistration(ref, allowNewRevision: true)
            try require(NSDictionary(dictionary: descriptor).isEqual(to: sealedDescriptor) && activePolicy.actions == policy.actions)
          }
        }
        switch action {
        case .runPrepared(_, .privateReturn), .reconcile(_, .privateReturn):
          if policy.runtime.guardedGas == nil { try await verifyEarnExecutor(policy, descriptor: sealedDescriptor) }
        default: try await verifyEarnExecutor(policy, descriptor: sealedDescriptor)
        }
        if withdrawal {
          let snapshot = try EarnFlowHost.object(row.snapshot)
          let now = Int64(Date().timeIntervalSince1970 * 1000)
          if (snapshot["expiresAtMs"] as? Int64 ?? 0) <= now || row.needsReturnRenewal != nil {
            guard !guided, let provider = policy as? EarnWithdrawalPolicy else { throw EarnFlowFailure.unsupportedExecutor }
            let terms = try await EarnFlowWithdrawal.renewRemaining(row, policy: provider, now: now)
            try checkAuthorization()
            try journal.storeRenewal(row, snapshot: terms.snapshot, review: terms.review)
            row = try journal.get(id)
          }
        }
        if !withdrawal, (try? EarnFlowHost.requireSpendGrant(row, now: UInt64(Date().timeIntervalSince1970 * 1000))) == nil {
          let snapshot = try EarnFlowHost.object(row.snapshot), review = try EarnValues.object(snapshot["review"] as Any)
          if (review["expiresAtMs"] as? UInt64 ?? 0) <= UInt64(Date().timeIntervalSince1970 * 1000) {
            guard !guided, let adapter = policy as? EarnGuardedPrivatePolicy else { throw WalletFailure.unavailable }
            let fresh = try await adapter.refreshRemaining(row, wallet: wallet, flow: journal)
            try checkAuthorization()
            try journal.storeRenewal(row, snapshot: fresh.snapshot, review: fresh.review)
            row = try journal.get(id)
          }
        }
        let digest = try EarnFlowHost.grantDigest(row)
        if (try? EarnFlowHost.requireSpendGrant(row, now: UInt64(Date().timeIntervalSince1970 * 1000))) != digest {
          let snapshot = try EarnFlowHost.object(row.snapshot)
          let terms = withdrawal ? snapshot : try EarnValues.object(snapshot["review"] as Any)
          guard let expires = terms["expiresAtMs"] as? UInt64, expires > UInt64(Date().timeIntervalSince1970 * 1000)
          else { throw WalletFailure.unavailable }
          try require(!guided)
          let screen = try await presentWalletUI()
          try await screen.confirm("Review vault operation", row.review + "\nApproval covers these limits for up to 15 minutes while this wallet remains in the foreground.", action: "Approve and unlock passkey")
          _ = try await authorize(wallet.credential, walletId: wallet.id,
            purpose: "earn-flow:v3:\(wallet.journalId):\(id):\(row.revision):\(digest)")
          try checkAuthorization()
          try journal.approveWithdrawal(id, revision: row.revision, digest: digest)
          row = try journal.get(id)
          try EarnFlowHost.activateGrant(row, now: UInt64(Date().timeIntervalSince1970 * 1000))
        }
      }
      // A reconciliation-only invocation may observe one child. Only a ceremony that
      // reviewed and unlocked this exact row can continue with subsequent prepared children.
      let approved: Bool
      if case .runPrepared = action { approved = execute && !observeCredit } else { approved = false }
      var current = row
      repeat {
        let previousRevision = current.revision
        let concrete: Bool
        if try await observeExistingEarnGas(current, flow: journal, policy: policy) { concrete = true }
        else if try await advanceEarnSource(current, flow:journal, policy:policy, walletId:walletId, userInitiated:execute,autoPoll:guided) { concrete = true }
        else if try await advancePrivatePayout(current, flow: journal, policy: policy, walletId: walletId, userInitiated: execute) { concrete = true }
        else if try await advanceGuardedVault(current, flow: journal, policy: policy, walletId: walletId, userInitiated: execute, autoPoll:guided) { concrete = true }
        else { concrete = try await advanceEthereumDeposit(current, flow: journal, policy: policy, walletId: walletId, userInitiated: execute) }
        if concrete {
          current = try journal.get(id)
          guard current.revision != previousRevision, approved, case .runPrepared = try current.next() else { break }
          continue
        }
        try await EarnFlowHost.advance(journal, row: current, policy: policy,
          allowExecution: approved || observeCredit, checkAuthorization: {
            try self.checkAuthorization()
            if approved { _ = try EarnFlowHost.requireSpendGrant(current, now: UInt64(Date().timeIntervalSince1970 * 1000)) }
            if withdrawal, approved, EarnFlowWithdrawal.needsSpendingAuthority(try current.next()) {
              let snapshot = try EarnFlowHost.object(current.snapshot)
              try require((snapshot["expiresAtMs"] as? Int64 ?? 0) > Int64(Date().timeIntervalSince1970 * 1000))
            }
          })
        current = try journal.get(id)
        guard approved, case .runPrepared = try current.next() else { break }
      } while true
    }
    return try EarnFlowHost.snapshot(journal.get(id))
  }
}
