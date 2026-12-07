import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func advanceGuardedVault(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy,
    walletId: String, userInitiated: Bool, autoPoll: Bool = false) async throws -> Bool {
    guard let gas = policy.runtime.guardedGas, (policy.chainId != 8453 || policy.runtime.baseSponsor != nil), ["erc4626","morpho-v1","morpho-v2"].contains(policy.family) else { return false }
    if try await verifyGuardedShares(row, flow: flow, policy: policy) { return true }
    if try await advanceGuardedSettlement(row, flow: flow, walletId: walletId) { return true }
    let id: String
    switch try row.next() {
    case .runPrepared(let value, .vaultDeposit), .runPrepared(let value, .vaultWithdraw),
      .reconcile(let value, .vaultDeposit), .reconcile(let value, .vaultWithdraw),
      .runPrepared(let value, .privateReturn), .reconcile(let value, .privateReturn): id = value
    default: return false
    }
    guard let child = row.children.first(where: { $0.childId == id }) else { throw WalletFailure.invalid }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let binding = try EarnGuardedVaultChild(row: row, child: child, wallet: wallet, flow: flow)
    let runtime = policy.runtime
    try require(binding.chain == policy.chainId && binding.descriptor["executionPolicyId"] as? String == policy.policyId)
    let rpc = try EarnVaultRPC(network: EarnVaultRuntimeVerifier.network(binding.chain))
    let reader = EarnGuardedVaultRPC(rpc: rpc)
    var row = row
    var transcript = try flow.guardedTranscript(row, childId: id)
    let prior = try flow.priorReturnCalls(row, childId:id)
    let api = ConfidentialBalance()
    func receipt(_ call: EarnGuardedSignedCall) async throws -> (status:String,evidence:[String:Any]?) {
      if call.sponsor != nil { return try await reader.baseReceipt(call,api:api) }
      return try await reader.receipt(call,chainId:binding.chain)
    }
    for candidate in prior where (candidate.sponsor?.userOperationHash ?? candidate.step.transactionHash) !=
      (transcript.last?.sponsor?.userOperationHash ?? transcript.last?.step.transactionHash) {
      let proof = try await receipt(candidate)
      if proof.status == "finalized" || proof.status == "reverted" {
        try checkAuthorization()
        row = try flow.selectReturnWinner(row, childId:id, call:candidate)
        transcript = [candidate]
        break
      }
      // A pending prior candidate owns this nonce until its canonical outcome is known.
      if proof.status == "pending" { return true }
    }
    if let last = transcript.last, last.routerCall || last.step.status != "finalized" {
      let proof = try await receipt(last)
      try checkAuthorization()
      if proof.status == "finalized" || proof.status == "reverted" {
        transcript[transcript.count - 1].step.status = proof.status
        if last.sponsor != nil { transcript[transcript.count - 1].step.transactionHash = try EarnValues.hash(rpcText(proof.evidence ?? [:],"transactionHash")) }
        try flow.persistGuarded(row, childId: id, transcript: transcript)
        let saved = try flow.get(row.id)
        if proof.status == "reverted" {
          try EarnFlowHost.recordOutcome(flow, saved: saved, child: child, outcome: .init(status: .failed, snapshot: "{}"))
        } else if last.routerCall {
          guard let evidence = proof.evidence else { throw WalletFailure.invalid }
          var changes: [String: Any] = [:]
          if binding.action == "deposit" {
            let snapshot = try EarnFlowHost.object(row.snapshot)
            guard var slots = snapshot["investments"] as? [[String: Any]], slots.indices.contains(binding.slot) else { throw WalletFailure.invalid }
            for key in ["sharesAtoms", "depositedAtoms", "transactionHash"] { slots[binding.slot][key] = try rpcText(evidence, key) }
            slots[binding.slot]["status"] = "invested"
            changes["investments"] = slots
            for key in ["depositedAtoms", "sharesAtoms"] { changes[key] = try earnAmountSum(values: slots.map { try rpcText($0, key) }) }
          }
          try EarnFlowHost.recordOutcome(flow, saved: saved, child: child, outcome: .init(status: .complete,
            snapshot: EarnFlowHost.encode(changes), verifiedReceipt: evidence))
        }
      } else if proof.status == "signed", last.action == "private-return", let expiry = last.expiresAtMs, expiry <= reader.now() {
        // The quote expired unused at the original nonce. Retain the signed bytes and candidate scope before refreshing.
        try flow.archiveExpiredReturn(row, childId:id, now:reader.now())
      } else if proof.status == "signed", userInitiated, !autoPoll, let raw = last.step.raw {
        if binding.action == "deposit" {
          try await EarnGuardedReplay.submitDeposit(row, flow: flow, call: last, receiptStatus: proof.status, now: reader.now,
            authorize: { try self.checkAuthorization() },
            verifyRuntime: { try await self.verifyEarnExecutor(policy, descriptor: binding.descriptor) }, transport: { bytes in
              if let sponsor = last.sponsor {
                guard let base = runtime.baseSponsor, try EarnValues.atLeast(base.maximumFeeAtoms,sponsor.maximumFeeAtoms),
                  let hash = try await api.sourceRelay(chain:8453,method:"eth_sendUserOperation",params:[EarnFlowHost.object(bytes),EarnSourceRPC.entryPoint]) as? String
                else { throw WalletFailure.invalid }
                return hash
              }
              return try await rpc.text("eth_sendRawTransaction", [bytes])
            })
          return true
        }
        try await flow.checkpointSignedActivity(authority: checkAuthorization)
        // Only the exact durably signed bytes may be replayed. An expired router deadline fails closed.
        _ = try EarnFlowHost.requireSpendGrant(row, now: reader.now())
        guard row.delegatedReviews?[id] == last.reviewHash, let expires = last.expiresAtMs, expires > reader.now()
        else { throw WalletFailure.invalid }
        if last.action != "private-return" { try await verifyEarnExecutor(policy, descriptor: binding.descriptor) }
        try await checkGuardedAdmission(binding, policy: policy)
        try checkAuthorization()
        try require(try flow.get(row.id).revision == row.revision)
        _ = try EarnFlowHost.requireSpendGrant(row, now:reader.now())
        if let sponsor = last.sponsor {
          guard let base = runtime.baseSponsor else { throw WalletFailure.invalid }
          var limit = base.maximumFeeAtoms
          if last.action == "private-return" {
            limit = try EarnGuardedReturn(binding,row:row,flow:flow,wallet:wallet,basePolicy:base).remainingGas
          }
          try require(try EarnValues.atLeast(limit,sponsor.maximumFeeAtoms))
          guard let hash = try await api.sourceRelay(chain:8453,method:"eth_sendUserOperation",params:[EarnFlowHost.object(raw),EarnSourceRPC.entryPoint]) as? String,
            try EarnValues.hash(hash) == sponsor.userOperationHash else { throw WalletFailure.invalid }
        } else { try require(try await rpc.text("eth_sendRawTransaction", [raw]).lowercased() == last.step.transactionHash?.lowercased()) }
      }
      return true
    }
    guard userInitiated else { return true }
    try assertCashoutInactive(store: store, record: wallet)
    let grant = try EarnFlowHost.requireSpendGrant(row, now: reader.now())
    try await checkGuardedAdmission(binding, policy: policy)
    let liveExpiry = try EarnFlowHost.liveDeadline(row, now: reader.now())
    var deadline = min(liveExpiry, reader.now() + 590_000) / 1000 * 1000
    var actualBound = binding.bound, exact = binding.exact
    var verifiedRow = row
    let makeGuard: () throws -> EarnGuardedVaultOperationV3
    let observed: EarnGuardedVaultState
    let proposed: [[String: Any]]
    var minimumTransfer: String?, maximumAssetFee: String?, approvedCredit: String?
    var sponsorOperation: [String:Any]?, sponsorEnvelope: String?, sponsorMaximum: String?
    var baseline: String?, exitEnvelope: String?, settlement: String?, recovery: String?, destination: String?, minimum: String?
    guard let tokenHash = runtime.contractHashes[runtime.token], let routerHash = runtime.contractHashes[runtime.router]
    else { throw WalletFailure.invalid }
    let compiled: [String: Any] = ["executionPolicyId": policy.policyId, "chainId": policy.chainId, "family": policy.family,
      "router": runtime.router, "tokenCodeHash": tokenHash, "routerCodeHash": routerHash, "zeroReset": gas.zeroReset]
    func state() async throws -> EarnGuardedVaultState {
      if let destination {
        return try await reader.returnState(chain: binding.chain, owner: binding.owner, destination: destination, runtime: runtime)
      }
      return try await reader.state(descriptor: binding.descriptor, owner: binding.owner, runtime: runtime,
        action: binding.action, amountAtoms: binding.exact)
    }
    if binding.action == "private-return" {
      let saved = try EarnGuardedReturn(binding, row: row, flow: flow, wallet: wallet, basePolicy:runtime.baseSponsor)
      guard let height = UInt64(try rpcText(saved.exit, "blockNumber")) else { throw WalletFailure.invalid }
      try await reader.canonical(height, hash: EarnValues.hash(rpcText(saved.exit, "blockHash")))
      var request = try saved.authorization()
      let auth = try EarnVaultReturnAuthorizationV3(registryJson: binding.registry, savedRowJson: EarnFlowHost.encode(binding.catalogue),
        requestJson: EarnFlowHost.encode(request), entropy: wallet.entropy)
      defer { auth.invalidate() }
      let authHash = try auth.reviewHash()
      try checkAuthorization()
      try require(try EarnFlowHost.requireSpendGrant(row, now:reader.now()) == grant)
      verifiedRow = try flow.bindPreparedReview(row, childId: id, hash: authHash, grant: grant)
      try auth.approve(reviewHash: authHash)
      let signed = try EarnFlowHost.object(auth.sign())
      request["ownerSignature"] = try rpcText(signed, "signature")
      request["action"] = "private-return"
      request["earnContractVersion"] = 3
      request["receiptEnvelope"] = saved.envelope
      request["exitSponsorEnvelope"] = saved.exitSponsorEnvelope
      request["sealedRegistryJson"] = binding.registry
      let plan = try await saved.proposal(ConfidentialBalance().guardedVaultPlan(request))
      if let previous = prior.first {
        try require(try rpcText(plan.scope, "originalNonce") == previous.step.nonce &&
          previous.operationId == binding.operationId && binding.revision > previous.planRevision)
      }
      minimumTransfer = try rpcText(saved.portion,"conversionInputAtoms")
      maximumAssetFee = try rpcText(saved.portion,"maximumAssetFeeAtoms")
      approvedCredit = binding.bound
      destination = plan.quote.recipient
      exact = plan.quote.amountAtoms
      minimum = plan.minimum
      settlement = plan.settlement
      recovery = plan.recovery
      guard let planDeadline = plan.terms["expiresAtMs"] as? UInt64 else { throw WalletFailure.invalid }
      deadline = planDeadline
      let api = ConfidentialBalance()
      let fresh = try await earnSharedReturnRead(wallet, account: saved.privateAccount, api: api)
      baseline = try await api.returnBaseline(fresh, address: saved.privateAccount)
      proposed = [plan.transfer]
      if saved.exitUserOperationHash != nil {
        sponsorOperation = try EarnValues.object(plan.transfer["operation"] as Any)
        sponsorMaximum = saved.remainingGas
      }
      observed = try await state()
      makeGuard = { try EarnGuardedVaultOperationV3.newReturn(registryJson: binding.registry, savedRowJson: EarnFlowHost.encode(binding.catalogue),
        runtimeJson: EarnFlowHost.encode(compiled), proposalJson: EarnFlowHost.encode(plan.terms),
        authenticatedScopeJson: EarnFlowHost.encode(plan.scope), authenticatedQuote: plan.quote, entropy: wallet.entropy) }
    } else {
      let plan = try await ConfidentialBalance().guardedVaultPlan(binding.request(deadline: deadline))
      actualBound = try binding.validatePlan(plan, deadline: deadline)
      exitEnvelope = plan["receiptEnvelope"] as? String
      guard let calls = plan["calls"] as? [[String: Any]] else { throw WalletFailure.invalid }
      proposed = calls
      observed = try await state()
      let tip = try earnQuantityValue(value: await rpc.text("eth_maxPriorityFeePerGas", []))
      let suggested = try earnQuantityValue(value: await rpc.text("eth_gasPrice", []))
      let base = try earnAmountSum(values: [observed.baseFeeWei, tip])
      let maxFee = try EarnValues.atLeast(suggested, base) ? suggested : base
      let terms = try binding.terms(observed: observed, gas: gas, settled: transcript, maxFee: maxFee, tip: tip,
        actualBound: actualBound, deadline: deadline, sponsored:runtime.baseSponsor != nil)
      if let base = runtime.baseSponsor {
        let fee = binding.action == "deposit" ? binding.feeCap : base.maximumFeeAtoms
        try require(try EarnValues.atLeast(binding.feeCap,fee))
        let query = try binding.sponsorRequest(deadline: deadline, envelope: rpcText(plan,"vaultCallEnvelope"), maximum: fee)
        let response = try await api.guardedVaultPlan(query), p = try EarnValues.object(response["proposal"] as Any)
        guard response["operationId"] as? String == binding.operationId, response["revision"] as? Int == binding.revision,
          let v = response["vault"] as? [String:Any], NSDictionary(dictionary:v).isEqual(to:binding.reference),
          p["kind"] as? String == "base-usdc-sponsored-vault", p["vaultAction"] as? String == binding.action,
          p["maxFeeUsdcAtoms"] as? String == fee, p["paymasterDataStatus"] as? String == "stub",
          (p["owner"] as? String)?.lowercased() == binding.owner.lowercased(), p["gasToken"] as? String == (try base.gasToken),
          let delivered = p["guardedCalls"] as? [[String:Any]], NSArray(array:delivered).isEqual(to:calls)
        else { throw WalletFailure.invalid }
        try base.checkPins(p["pins"])
        sponsorEnvelope = try rpcText(response,"recoveryEnvelope")
        sponsorOperation = try EarnValues.object(p["operation"] as Any)
        sponsorMaximum = fee
      }
      makeGuard = { try EarnGuardedVaultOperationV3(registryJson: binding.registry, savedRowJson: EarnFlowHost.encode(binding.catalogue),
        runtimeJson: EarnFlowHost.encode(compiled), proposalJson: EarnFlowHost.encode(terms), entropy: wallet.entropy) }
    }
    let core = try makeGuard()
    defer { core.invalidate() }
    try require(try core.owner().lowercased() == binding.owner.lowercased())
    if let base = runtime.baseSponsor {
      guard let stub = sponsorOperation, let maximum = sponsorMaximum else { throw WalletFailure.invalid }
      let retained = binding.action == "deposit" ? binding.reserve : "0"
      func witness(_ hash: String) throws {
        try checkAuthorization()
        try require(try EarnFlowHost.requireSpendGrant(verifiedRow,now:reader.now()) == grant)
        verifiedRow = try flow.bindPreparedReview(verifiedRow,childId:id,hash:hash,grant:grant)
      }
      let (signed,economic) = try await EarnBaseSponsored.sign(guarded:core,makeGuard:makeGuard,binding:binding,policy:base,maximum:maximum,retained:retained,bound:actualBound,
        stub:stub,initial:observed,proposed:proposed,reader:reader,api:api,wallet:wallet,current:state,
        restore:verifiedRow.baseDelegations?[id+"_"+String(binding.revision)],witness:witness,saveDelegation:{ raw in
          verifiedRow = try flow.saveBaseDelegation(verifiedRow,child:id,revision:binding.revision,authorization:raw)
        })
      var step = EarnVaultStep(economic,index:0)
      step.status = "signed"
      step.raw = signed.rpcUserOperation
      let hash = try EarnValues.hash(signed.userOperationHash)
      let item = try EarnGuardedSignedCall(step:step,action:binding.action,owner:binding.owner,vault:rpcText(binding.descriptor,"address"),
        token:runtime.token,router:runtime.router,reviewHash:signed.reviewHash,operationId:binding.operationId,planRevision:binding.revision,
        receiptEnvelope:exitEnvelope,exact:exact,bound:actualBound,routerCall:true,expiresAtMs:deadline,returnDestination:destination,
        approvedMinimumTransfer:minimumTransfer,approvedMaximumAssetFee:maximumAssetFee,approvedMinimumCredit:approvedCredit,
        minimumCreditAtoms:minimum,baselineEnvelope:baseline,settlementEnvelope:settlement,recoveryEnvelope:recovery,
        sponsor:EarnBaseSignedOperation(userOperationHash:hash,maximumFeeAtoms:maximum,retainedGasTokenAtoms:retained,sponsorEnvelope:sponsorEnvelope))
      try flow.persistGuarded(verifiedRow,childId:id,transcript:[item])
      try await flow.checkpointSignedActivity(authority: checkAuthorization)
      try require(deadline > reader.now())
      try await checkGuardedAdmission(binding,policy:policy)
      try checkAuthorization()
      let authorized = try flow.get(row.id)
      try require(try EarnFlowHost.requireSpendGrant(authorized,now:reader.now()) == grant && authorized.delegatedReviews?[id] == signed.reviewHash)
      guard let ack = try await api.sourceRelay(chain:8453,method:"eth_sendUserOperation",params:[EarnFlowHost.object(signed.rpcUserOperation),EarnSourceRPC.entryPoint]) as? String,
        try EarnValues.hash(ack) == hash else { throw WalletFailure.invalid }
      return true
    }
    _ = try core.prepare(observed: observed)
    let calls = try core.preparedCalls(), hash = try core.reviewHash()
    guard let first = calls.first, proposed.count == calls.count else { throw WalletFailure.invalid }
    for (call, supplied) in zip(calls, proposed) {
      try require(try call.to.lowercased() == rpcText(supplied, "to").lowercased() &&
        call.data.lowercased() == rpcText(supplied, "data").lowercased() && rpcText(supplied, "value") == "0" && call.valueWei == "0")
    }
    let estimate = try EarnValues.uint(await rpc.text("eth_estimateGas", [["from": binding.owner, "to": first.to, "data": first.data, "value": "0x0"]]))
    try require(estimate > 0 && estimate <= first.gasLimit)
    let current = try await state()
    try await reader.simulateMorpho(descriptor:binding.descriptor,calls:calls,owner:binding.owner,action:binding.action,bound:actualBound,state:current)
    let reference = try await reader.reference(reviewed: observed, current: current)
    try await checkGuardedAdmission(binding, policy: policy)
    try checkAuthorization()
    try require(try EarnFlowHost.requireSpendGrant(flow.get(row.id), now: reader.now()) == grant)
    let saved = try flow.bindPreparedReview(verifiedRow, childId: id, hash: hash, grant: grant)
    let revision = UInt64(binding.revision)
    try core.approve(revision: revision, reviewHash: hash)
    let signed = try core.signNextWithCanonicalReference(revision: revision, current: current, reference: reference)
    try require(try signed.operationId == binding.operationId && signed.revision == revision && signed.reviewHash == hash &&
      signed.from.lowercased() == binding.owner.lowercased() && signed.nonce == first.nonce && signed.step == 0 &&
      earnContractCodeHash(code: signed.rawTransaction) == signed.transactionHash)
    var step = EarnVaultStep(first, index: transcript.count)
    step.status = "signed"
    step.raw = signed.rawTransaction
    step.transactionHash = signed.transactionHash
    transcript.append(try EarnGuardedSignedCall(step: step, action: binding.action, owner: binding.owner,
      vault: rpcText(binding.descriptor, "address"), token: runtime.token, router: runtime.router, reviewHash: hash,
      operationId: binding.operationId, planRevision: binding.revision, receiptEnvelope: exitEnvelope,
      exact: exact, bound: actualBound, routerCall: binding.action == "private-return" || first.to.lowercased() == runtime.router.lowercased(),
      expiresAtMs: deadline, returnDestination: destination, approvedMinimumTransfer: minimumTransfer, approvedMaximumAssetFee: maximumAssetFee,
      approvedMinimumCredit: approvedCredit, minimumCreditAtoms: minimum, baselineEnvelope: baseline, settlementEnvelope: settlement, recoveryEnvelope: recovery))
    try flow.persistGuarded(saved, childId: id, transcript: transcript)
    try await flow.checkpointSignedActivity(authority: checkAuthorization)
    try require(deadline > reader.now() && EarnFlowHost.requireSpendGrant(saved, now: reader.now()) == grant)
    try checkAuthorization()
    try require(try await rpc.text("eth_sendRawTransaction", [signed.rawTransaction]).lowercased() == signed.transactionHash.lowercased())
    return true
  }

  private func verifyGuardedShares(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy) async throws -> Bool {
    let id: String
    switch try row.next() {
    case .runPrepared(let value, .verifyShares), .reconcile(let value, .verifyShares): id = value
    default: return false
    }
    let checks = row.children.filter { $0.engine == "verify-shares" }, deposits = row.children.filter { $0.engine == "vault-deposit" }
    guard !deposits.isEmpty, let i = checks.firstIndex(where: { $0.childId == id }),
      checks.count == 1 || checks.count == deposits.count,
      let slots = try EarnFlowHost.object(row.snapshot)["investments"] as? [[String: Any]], slots.count == deposits.count
    else { throw WalletFailure.invalid }
    let rpc = try EarnGuardedVaultRPC(rpc: EarnVaultRPC(network: EarnVaultRuntimeVerifier.network(policy.chainId)))
    let indices = checks.count == 1 ? Array(deposits.indices) : [i]
    for index in indices {
      let deposit = deposits[index]
      guard deposit.status == .complete, let last = try flow.guardedTranscript(row, childId: deposit.childId).last,
        last.action == "deposit", last.routerCall, last.step.status == "finalized", slots[index]["slot"] as? Int == index,
        (slots[index]["recipient"] as? String)?.lowercased() == last.owner.lowercased() else { throw WalletFailure.invalid }
      let proof = last.sponsor != nil ? try await rpc.baseReceipt(last,api:ConfidentialBalance()) : try await rpc.receipt(last, chainId: policy.chainId)
      guard proof.status == "finalized", let receipt = proof.evidence else { throw WalletFailure.invalid }
      for key in ["sharesAtoms", "depositedAtoms", "transactionHash"] {
        try require(try rpcText(slots[index], key) == rpcText(receipt, key))
      }
    }
    try checkAuthorization()
    let child = checks[i]
    if child.status == .prepared { _ = try flow.claim(row.id, revision: row.revision, authorize: { try self.checkAuthorization() }) }
    try EarnFlowHost.recordOutcome(flow, saved: flow.get(row.id), child: child, outcome: .init(status: .complete, snapshot: "{}"))
    return true
  }

  func earnSharedReturnRead(_ wallet: WalletRecord, account: String, api: ConfidentialBalance) async throws -> EarnReadAuthentication {
    try require(try deriveAccountAddresses(entropy: wallet.entropy)[2].lowercased() == account.lowercased())
    let salt = try await api.salt()
    try checkAuthorization()
    let started = UInt64(Date().timeIntervalSince1970 * 1000)
    return try authenticateSwapRead(entropy: wallet.entropy, salt: salt, random: randomBytes(7),
      startedMs: started, nowMs: UInt64(Date().timeIntervalSince1970 * 1000))
  }

  private func advanceGuardedSettlement(_ row: EarnFlowRecord, flow: EarnFlowJournal, walletId: String) async throws -> Bool {
    let id: String
    switch try row.next() {
    case .runPrepared(let value, .verifyCredit), .reconcile(let value, .verifyCredit): id = value
    default: return false
    }
    guard let index = row.children.firstIndex(where: { $0.childId == id }), index % 3 == 2 else { throw WalletFailure.invalid }
    let completed = row.children[index - 1]
    guard let signed = try flow.guardedTranscript(row, childId: completed.childId).last,
      signed.action == "private-return", signed.step.status == "finalized", let baseline = signed.baselineEnvelope,
      let settlement = signed.settlementEnvelope else { return false }
    guard completed.status == .complete, let tx = row.canonicalHashes?[completed.childId],
      tx == signed.step.transactionHash, let portions = try EarnFlowHost.object(row.snapshot)["portions"] as? [[String: Any]],
      portions.indices.contains(index / 3) else { throw WalletFailure.invalid }
    let scope = try EarnFlowWithdrawal.expectedScope(row, index: index / 3, portion: portions[index / 3])
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let api = ConfidentialBalance()
    let auth = try await earnSharedReturnRead(wallet, account: rpcText(scope, "confidentialAccount"), api: api)
    var request: [String: Any] = ["earnContractVersion":3, "vault": scope["vault"] as Any, "operationId": signed.operationId,
      "revision":signed.planRevision, "owner":signed.owner, "transactionHash":tx, "baselineEnvelope":baseline,
      "settlementEnvelope":settlement, "signedData":["standard":"erc191","payload":auth.payload,"signature":auth.signature]]
    request["userOperationHash"] = signed.sponsor?.userOperationHash
    let result = try await api.guardedSettlement(request)
    try checkAuthorization()
    guard result["earnContractVersion"] as? Int == 3, result["revision"] as? Int == signed.planRevision,
      result["operationId"] as? String == signed.operationId,
      let evidence = result["evidence"] as? [String: Any] else { throw WalletFailure.invalid }
    if evidence["status"] as? String == "awaitingSettlement" { return true }
    _ = try validateEarnVaultReturnScope(expectedScopeJson: EarnFlowHost.encode(scope), authenticatedEvidenceJson: EarnFlowHost.encode(evidence))
    if row.children[index].status == .prepared { _ = try flow.claim(row.id, revision: row.revision, authorize: { try self.checkAuthorization() }) }
    try EarnFlowHost.recordOutcome(flow, saved: flow.get(row.id), child: row.children[index],
      outcome: .init(status: .complete, snapshot: "{}", verifiedPrivateCredit: evidence))
    return true
  }

  private func checkGuardedAdmission(_ binding: EarnGuardedVaultChild, policy: EarnFlowPolicy) async throws {
    if binding.action == "deposit" {
      let (_, descriptor, current) = try await currentRegistration(binding.reference, allowNewRevision: true)
      try require(NSDictionary(dictionary: descriptor).isEqual(to: binding.descriptor) && current.policyId == policy.policyId)
    }
  }
}
