import CryptoKit
import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func advancePrivatePayout(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy, walletId: String,
    userInitiated: Bool) async throws -> Bool {
    let id: String
    switch try row.next() {
    case .runPrepared(let value, .privatePayout), .reconcile(let value, .privatePayout): id = value
    default: return false
    }
    guard let pinned = policy.runtime.privatePayoutAsset, policy.runtime.privatePayoutFeeBps != nil else { return false }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard let binding = try EarnPrivatePayoutBinding(row: row, policy: policy, wallet: wallet) else { return false }
    try binding.requireFunding(row:row,journal:flow,wallet:wallet,policy:policy)
    guard let child = row.children.first(where: { $0.childId == id }) else { throw WalletFailure.invalid }
    let api = ConfidentialBalance()
    var legs = try flow.payout(row)
    var saved = row
    let now = { UInt64(Date().timeIntervalSince1970 * 1000) }
    let auth = { try await self.earnSharedReturnRead(wallet, account: binding.privateAccount, api: api) }
    if userInitiated, legs.count < binding.members.count || legs.contains(where: { !$0.submitted }) {
      let grant = try EarnFlowHost.requireSpendGrant(row, now: now())
      try assertCashoutInactive(store: store, record: wallet)
      try assertSwapInactiveForPrivateSpend(store:store,record:wallet)
      let (_, descriptor, current) = try await currentRegistration(binding.vault, allowNewRevision: true)
      try require(NSDictionary(dictionary: descriptor).isEqual(to: binding.descriptor) && current.policyId == policy.policyId)
      let gateway = NativeCashoutGateway(authenticate: { _ in throw WalletFailure.invalid })
      try await EarnPrivatePayoutGroup.submit(count:binding.members.count,authorized:userInitiated,check:{
        try self.checkAuthorization()
        try require(try EarnFlowHost.requireSpendGrant(saved,now:now()) == grant)
      },completed:{ slot in legs.indices.contains(slot) && legs[slot].submitted },signed:{ slot in
        let stale = try legs.indices.contains(slot) && legs[slot].signed == nil &&
          (EarnFlowHost.object(legs[slot].prepared)["expiresAtMs"] as? UInt64 ?? 0) <= now()
        if !legs.indices.contains(slot) || stale {
          let deadline = min(try EarnFlowHost.liveDeadline(saved, now: now()), now() + 59000)
          let pending = try await api.guardedVaultPlan(binding.preparedRequest(slot: slot, deadline: deadline, auth: auth()))
          let leg = try binding.reserve(pending, slot: slot, deadline: deadline)
          try checkAuthorization()
          if stale { legs[slot] = leg } else { legs.append(leg) }
          try flow.savePayout(saved, legs: legs, child: id, refreshUnsignedSlot: stale ? slot : nil)
          saved = try flow.get(row.id)
        }
        if legs[slot].signed == nil {
          let leg = legs[slot]
          let balance = try await api.read(auth(), address: binding.privateAccount)
          // Reserve the full unsent group against one authenticated private balance.
          let remaining = try earnAmountSum(values: binding.members[slot...].map(\.input))
          try require(try EarnValues.atLeast(rpcText(balance, "available"), remaining))
          var cycle = binding.saved
          cycle["investmentSlot"] = binding.members[slot].slot
          let terms: [String: Any] = ["version":3,"walletGeneration":wallet.journalId,"intentId":try rpcText(binding.saved,"intentId"),"vaultRef":binding.vault,"journeyId":row.id,
            "maximumProviderFeeBps":binding.members[slot].fee,"proposal":try EarnFlowHost.object(leg.proposal)]
          var compiled: [String: Any] = ["executionPolicyId":policy.policyId,"chainId":policy.chainId,"family":policy.family,
            "actions":policy.actions.sorted(),"maximumProviderFeeBps":binding.feeCap,
            "payoutAsset":["chainId":binding.chain,"address":policy.runtime.token,"assetId":pinned.assetId,
              "symbol":pinned.symbol,"decimals":policy.runtime.tokenDecimals,"feeRoute":pinned.feeRoute]]
          compiled["gasAsset"] = policy.runtime.gasPayout?.fields
          let core = try PrivateEarnPayoutOperation.newV3(registryJson: row.registry, savedRowJson: EarnFlowHost.encode(cycle),
            runtimeJson: EarnFlowHost.encode(compiled), termsJson: EarnFlowHost.encode(terms), entropy: wallet.entropy)
          defer { core.invalidate() }
          _ = try core.prepare(preparedJson: leg.prepared, balanceJson: EarnFlowHost.encode(balance), journalEvidence: leg.evidence)
          let hash = try core.reviewHash()
          try checkAuthorization()
          try require(try EarnFlowHost.requireSpendGrant(saved, now: now()) == grant)
          saved = try flow.bindPreparedReview(saved, childId: id, hash: hash, grant: grant)
          try core.approve(reviewHash: hash)
          legs[slot].signed = try core.sign(journalEvidence: leg.evidence)
          try flow.savePayout(saved, legs: legs, child: id)
          saved = try flow.get(row.id)
        }
        guard let signed = legs[slot].signed else { throw WalletFailure.invalid }
        try await flow.checkpointSignedActivity(authority: checkAuthorization)
        return signed
      },gateway:gateway,checkpoint:{ slot,response in
        legs[slot].submitted = true
        legs[slot].intentHash = response["intentHash"] as? String
        try flow.savePayout(saved, legs:legs, child:id)
        saved = try flow.get(row.id)
      })
    }
    guard legs.count == binding.members.count, legs.allSatisfy({ $0.signed != nil }) else { return true }
    if binding.members.contains(where:{$0.split != nil}) {
      return try await settleEarnGasSublegs(row:row,saved:saved,legs:legs,flow:flow,child:child,binding:binding,policy:policy,api:api)
    }
    let network = try EarnVaultRuntimeVerifier.network(binding.chain)
    let scanner = CashoutReceipts(rpc: NativeMainnetPortfolioRPC(network: network), earnAsset: (binding.chain, policy.runtime.token))
    var hashes = [[String]](), children = [[String: Any]](), members = [[String: Any]]()
    for slot in legs.indices {
      let leg = legs[slot], prepared = try EarnFlowHost.object(leg.prepared)
      let oldScan = try leg.scan.map { try JSONDecoder().decode(CashoutScan.self, from: Data($0.utf8)) }
      let scan = try await scanner.scan(quote: prepared, saved: oldScan)
      hashes.append(scan.transactionHashes)
      legs[slot].scan = String(decoding: try JSONEncoder().encode(scan), as: UTF8.self)
      var proof: [String: Any] = ["revision":1,"recoveryEnvelope":try rpcText(prepared, "recoveryEnvelope"),
        "submittedIntent":try EarnFlowHost.object(leg.signed!)]
      proof["intentHash"] = leg.intentHash
      children.append(proof)
      members.append(["operationId":binding.operation,"leg":"invest:\(slot)","kind":"private","recipient":binding.recipients[slot]])
    }
    try checkAuthorization()
    if try saved.next().isPreparedPayout {
      _ = try flow.claim(row.id, revision: saved.revision, authorize: { try self.checkAuthorization() })
      saved = try flow.get(row.id)
    }
    try flow.savePayout(saved, legs: legs, child: id)
    saved = try flow.get(row.id)
    let group: [String: Any] = ["version":1,"journeyId":row.id,"cycleIndex":binding.cycle,"distribution":binding.distribution,
      "recipients":binding.recipients,"members":members]
    let owner = try await auth()
    let groupProof: [String: Any] = ["group":group,"children":children,"owners":[["standard":"erc191","payload":owner.payload,
      "signature":owner.signature]],"destinationTransactionHashes":hashes]
    let result = try await api.guardedSettlement(["earnContractVersion":3,"action":"payout-group","vault":binding.vault,
      "sealedRegistryJson":binding.registry,"proof":groupProof])
    let groupIdentity: [String: Any] = ["version":3,"vault":binding.vault,"group":group]
    let groupData = try JSONSerialization.data(withJSONObject: groupIdentity, options: [.sortedKeys, .withoutEscapingSlashes])
    let expectedHash = "0x" + SHA256.hash(data: groupData).map { String(format:"%02x",$0) }.joined()
    guard result["earnContractVersion"] as? Int == 3, result["chainId"] as? Int == binding.chain,
      let ref = result["vault"] as? [String: Any], NSDictionary(dictionary: ref).isEqual(to: binding.vault),
      result["groupId"] as? String == expectedHash, result["operationScoped"] as? Bool == true,
      result["authenticated"] as? Bool == true, result["verification"] as? String == "signed-route-receipt-group-v1" else { throw WalletFailure.invalid }
    if ["pending","awaitingReceipt"].contains(result["status"] as? String) { return true }
    guard result["status"] as? String == "paid", let slots = result["slots"] as? [[String: Any]], slots.count == legs.count,
      var investments = try EarnFlowHost.object(row.snapshot)["investments"] as? [[String: Any]], investments.count == slots.count
    else { throw WalletFailure.invalid }
    var used = Set<String>()
    for (i, slot) in slots.enumerated() {
      guard slot["slot"] as? Int == i, let proofs = slot["receipts"] as? [[String: Any]], !proofs.isEmpty,
        (slot["destinationRecipient"] as? String)?.lowercased() == binding.recipients[i].lowercased() else { throw WalletFailure.invalid }
      let quote = try EarnFlowHost.object(legs[i].prepared)
      let verified = try await confirmEarnPayoutReceipts(proofs, hashes: hashes[i], quote: quote, scanner: scanner, used: &used)
      try require(try verified == rpcText(slot, "receivedAtoms") && EarnValues.atLeast(verified, rpcText(quote, "minimumDestinationAtoms")) &&
        EarnValues.atLeast(verified, binding.minimums[i]))
      investments[i]["receivedAtoms"] = verified
      if investments[i]["status"] as? String == "pending" { investments[i]["status"] = "received" }
    }
    try checkAuthorization()
    let updates: [String: Any] = ["investments":investments,"phase":"depositing","creditedAtoms":binding.gross,"completedSteps":["funding","credit","payouts"],
      "investReceivedAtoms": try earnAmountSum(values: investments.map { try rpcText($0,"receivedAtoms") })]
    try EarnFlowHost.recordOutcome(flow, saved: saved, child: child, outcome: .init(status:.complete,snapshot:EarnFlowHost.encode(updates)))
    return true
  }

  private func settleEarnGasSublegs(row: EarnFlowRecord, saved original: EarnFlowRecord, legs stored: [EarnFlowPayoutLeg],
    flow: EarnFlowJournal, child: EarnFlowChild, binding: EarnPrivatePayoutBinding, policy: EarnFlowPolicy,
    api: ConfidentialBalance) async throws -> Bool {
    guard let gas = policy.runtime.gasPayout, var investments = try EarnFlowHost.object(row.snapshot)["investments"] as? [[String:Any]],
      investments.count == binding.recipients.count, stored.count == binding.members.count else { throw WalletFailure.invalid }
    let network = try EarnVaultRuntimeVerifier.network(binding.chain)
    let reader = EarnGuardedVaultRPC(rpc:EarnVaultRPC(network:network))
    var legs = stored, saved = original, used = Set<String>(), finished = true
    for (index,member) in binding.members.enumerated() {
      let owner = binding.recipients[member.slot], leg = legs[index]
      guard let split = member.split, let signed = leg.signed else { throw WalletFailure.invalid }
      let quote = try EarnFlowHost.object(leg.prepared)
      let response: [String:Any]
      if let proof = leg.confirmedReceipt { response = try EarnFlowHost.object(proof) } else {
        let request: [String:Any] = ["earnContractVersion":3,"vault":binding.vault,"journeyId":row.id,"cycleIndex":binding.cycle,"distribution":binding.distribution,
          "member":["operationId":binding.operation,"leg":"invest:\(member.slot)","kind":"private","recipient":owner,"suballocation":split] as [String:Any],
          "child":["recoveryEnvelope":try rpcText(quote,"recoveryEnvelope"),"revision":1,"submittedIntent":try EarnFlowHost.object(signed)] as [String:Any],
          "sealedRegistryJson":binding.registry]
        response = try await api.payoutSublegSettlement(request)
      }
      guard response["earnContractVersion"] as? Int == 3, let ref = response["vault"] as? [String:Any], NSDictionary(dictionary:ref).isEqual(to:binding.vault),
        let scoped = response["suballocation"] as? [String:Any], NSDictionary(dictionary:scoped).isEqual(to:split) else { throw WalletFailure.invalid }
      if response["status"] as? String == "pending" { finished = false; continue }
      let isGas = member.purpose == "gas-reserve"
      let asset = isGas ? gas.assetId : policy.runtime.privatePayoutAsset?.assetId
      guard response["status"] as? String == "confirmed", response["chainId"] as? Int == binding.chain,
        (response["recipient"] as? String)?.lowercased() == owner.lowercased(), response["assetId"] as? String == asset,
        let receipt = response["receipt"] as? [String:Any], let amount = response["receivedAtoms"] as? String,
        receipt["receivedAtoms"] as? String == amount else { throw WalletFailure.invalid }
      let minimum = try rpcText(quote,"minimumDestinationAtoms")
      try require(try response["minimumDestinationAtoms"] as? String == minimum && EarnValues.atLeast(minimum,member.minimum) && EarnValues.atLeast(amount,minimum))
      let hash = try EarnValues.hash(rpcText(receipt,"transactionHash"))
      if isGas && gas.kind == "native" {
        try require(receipt["kind"] as? String == "direct-native" && receipt["logIndex"] == nil && used.insert(hash+":native").inserted)
        let received = try await reader.directGasDelivery(chain:binding.chain,owner:owner,hash:hash,minimum:minimum,
          blockHash:rpcText(receipt,"blockHash"),blockNumber:rpcText(receipt,"blockNumber"),quote:quote)
        try require(received == amount)
      } else {
        try require(receipt["kind"] as? String == "erc20-transfer")
        let scanner = CashoutReceipts(rpc:NativeMainnetPortfolioRPC(network:network),earnAsset:(binding.chain,isGas ? gas.address : policy.runtime.token))
        let verified = try await confirmEarnPayoutReceipts([receipt],hashes:[hash],quote:quote,scanner:scanner,used:&used)
        try require(verified == amount)
      }
      investments[member.slot][isGas ? "gasReceivedAtoms" : "receivedAtoms"] = amount
      if !isGas { investments[member.slot]["status"] = "received" }
      if leg.confirmedReceipt == nil {
        try checkAuthorization()
        legs[index].confirmedReceipt = try EarnFlowHost.encode(response)
        try flow.savePayout(saved,legs:legs,child:child.childId)
        saved = try flow.get(row.id)
      }
    }
    guard finished else { return true }
    let result: [String:Any] = ["investments":investments,"phase":"depositing","creditedAtoms":binding.gross,"completedSteps":["funding","credit","payouts"],
      "investReceivedAtoms":try earnAmountSum(values:investments.map{try rpcText($0,"receivedAtoms")})]
    try checkAuthorization()
    try EarnFlowHost.recordOutcome(flow,saved:saved,child:child,outcome:.init(status:.complete,snapshot:EarnFlowHost.encode(result)))
    return true
  }

  private func confirmEarnPayoutReceipts(_ proofs: [[String: Any]], hashes: [String], quote: [String: Any],
    scanner: CashoutReceipts, used: inout Set<String>) async throws -> String {
    var local = [String: CashoutReceipt]()
    for hash in Set(try proofs.map { try EarnValues.hash(rpcText($0, "transactionHash")) }) {
      try require(hashes.contains(hash))
      for item in try await scanner.confirm(quote: quote, transactionHash: hash) {
        local["\(hash):\(item.logIndex)"] = item
      }
    }
    var amounts = [String]()
    for proof in proofs {
      guard let index = proof["logIndex"] as? UInt64 else { throw WalletFailure.invalid }
      let key = "\(try EarnValues.hash(rpcText(proof, "transactionHash"))):\(index)"
      guard let localProof = local[key], used.insert(key).inserted,
        localProof.receivedAtoms == proof["receivedAtoms"] as? String, localProof.blockNumber == proof["blockNumber"] as? String,
        localProof.blockHash == proof["blockHash"] as? String else { throw WalletFailure.invalid }
      amounts.append(localProof.receivedAtoms)
    }
    return try earnAmountSum(values: amounts)
  }
}

private extension EarnNextAction {
  var isPreparedPayout: Bool {
    if case .runPrepared(_, .privatePayout) = self { return true }
    return false
  }
}

internal struct LegacyPrivateFunding: Codable, Equatable {
  struct Leg: Codable, Equatable {
    var quote: String?
    var signed: String?
    var submitted = false
    var scan: CashoutScan?
    var receipt: CashoutReceipt?
    var received: String? { receipt?.receivedAtoms }
    var status: String {
      if received != nil { return "confirmed" }
      if submitted { return "pending" }
      return signed == nil ? "unsigned" : "submissionUnknown"
    }
  }
  let id: String
  let budget: String
  let cycle: Int
  struct Deposit: Codable, Equatable {
    var authorization: String?
    var signed: String?
    var hash: String?
    var proposal: String?
    var tx: String?
    var shares: String?
    var reverted: Bool?
  }
  var deposits: [Deposit]?
  var depositSlot: Int { deposits?.firstIndex { $0.shares == nil } ?? deposits?.count ?? 0 }
  var distribution: [Int]?
  var gas: EarnGasFunding?
  var reserved: Bool { !complete || gas?.pending == true }
  var legs = [Leg(), Leg()]
  var complete: Bool { legs.allSatisfy { $0.received != nil } }
  var slot: Int { legs.firstIndex { $0.received == nil } ?? legs.count }
  func snapshot() -> [String: Any] {
    if distribution != nil {
      var result: [String:Any] = ["id":id,"budget":budget,"slot":slot,"statuses":legs.map(\.status),"depositSlot":depositSlot]
      if let deposits, depositSlot < deposits.count {
        result["depositPending"] = deposits[depositSlot].signed != nil
        result["depositFailed"] = deposits[depositSlot].reverted == true
      }
      return result
    }
    return ["id":id, "budget":budget, "slot":slot, "hold":legs[0].status, "invest":legs[1].status]
  }

  func fundedSnapshot(intent: [String: Any]) throws -> [String: Any] {
    guard distribution == nil, complete, let received = legs[1].receipt?.receivedAtoms, received != "0",
      let quote = legs[1].quote, intent["cycleIndex"] as? Int == cycle,
      intent["status"] as? String == "prepared", intent["profileId"] as? String == "ethereum-usdc",
      let destinations = intent["destinations"] as? [[String: Any]], destinations.count == 2,
      destinations[1]["role"] as? String == "invest", let owner = destinations[1]["address"] as? String,
      try rpcText(CashoutJSON.object(quote), "destinationRecipient").lowercased() == owner.lowercased()
    else { throw WalletFailure.invalid }
    var result = snapshot()
    result["fundedIntent"] = intent
    result["investmentReceivedAtoms"] = try FundingAtoms.validate(received)
    return result
  }
}

extension EarnFlowJournal {
  // The provider can see only bytes read back from the durable encrypted record.
  // An interrupted response leaves those exact bytes available for the next attempt.
  @MainActor func submitPrivateFunding(_ expected: LegacyPrivateFunding, slot: Int,
    authorize: () throws -> Void, submit: (String) async throws -> Void) async throws -> LegacyPrivateFunding {
    guard var current = try privateFunding(), current == expected, current.slot == slot,
      current.legs.indices.contains(slot), let signed = current.legs[slot].signed else { throw WalletFailure.invalid }
    if current.legs[slot].submitted { return current }
    try authorize()
    try await checkpointSignedActivity(authority: authorize)
    try authorize()
    try await submit(signed)
    try authorize()
    current.legs[slot].submitted = true
    try savePrivateFunding(current, replacing:expected)
    return current
  }
}

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  private func fundingSnapshot(_ row: LegacyPrivateFunding, wallet: WalletRecord) throws -> [String: Any] {
    guard row.distribution == nil, row.complete, row.cycle == wallet.earnCycleIndex, wallet.earnChain == 1,
      !wallet.selectedVaultCycle, !wallet.earnRecoveryRequired, !wallet.discoveryRecoveryRequired
    else { return row.snapshot() }
    return try row.fundedSnapshot(intent: earnIntent(walletId: wallet.id))
  }

  func savedPrivateFunding(_ walletId: String) throws -> Any {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard wallet.id == wallet.journalId else { return NSNull() }
    guard let row = try EarnFlowJournal(store:store,record:wallet).privateFunding(forCycle:wallet.earnCycleIndex) else { return NSNull() }
    guard row.distribution == nil else { return NSNull() }
    return try fundingSnapshot(row,wallet:wallet)
  }

  func advancePrivateFunding(_ walletId: String, budget: String, expectedId: String, slot: Int) async throws -> [String:Any] {
    return try await advancePayout(walletId, budget: budget, expectedId: expectedId, slot: slot, plan: nil)
  }

  func advanceRobinhoodFunding(_ walletId: String, planId: String, slot: Int) async throws -> [String:Any] {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard let plan = try RobinhoodAllocation.saved(wallet), plan.id == planId else { throw WalletFailure.invalid }
    return try await advancePayout(walletId, budget:plan.budget, expectedId:plan.id, slot:slot, plan:plan)
  }

  private func advancePayout(_ walletId: String, budget: String, expectedId: String, slot: Int,
    plan: RobinhoodAllocation?) async throws -> [String:Any] {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try require(wallet.id == wallet.journalId && !wallet.discoveryRecoveryRequired && !wallet.earnRecoveryRequired)
    if let plan { try require(try RobinhoodAllocation.saved(wallet) == plan) }
    else {
      guard !wallet.selectedVaultCycle, [0,1].contains(wallet.earnChain),
        let history = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String:Any]],
        !history.contains(where: { $0["cycleIndex"] as? Int == wallet.earnCycleIndex && $0["distribution"] != nil })
      else { throw WalletFailure.invalid }
    }
    let cycle = plan?.cycle ?? wallet.earnCycleIndex
    let chain = plan == nil ? 1 : 4663
    let journal = EarnFlowJournal(store:store,record:wallet)
    let previous = try journal.privateFunding(forCycle:cycle)
    if let previous {
      try require(previous.cycle == cycle && previous.distribution == plan?.weights)
      if previous.id != expectedId || previous.slot != slot || previous.complete {
        return try fundingSnapshot(previous,wallet:wallet)
      }
    }
    try require(try FundingAtoms.validate(budget) == budget && budget.count > 1)
    if previous == nil {
      try require((plan != nil || expectedId.isEmpty) && slot == 0)
      try assertCashoutCanStart(store:store,record:wallet)
    }
    try require(try CashoutJournal(store:store,record:wallet).active() == nil &&
      journal.reservedAdmissionIds().isEmpty && journal.activeRows().isEmpty)
    try assertSwapInactiveForPrivateSpend(store:store,record:wallet)
    try require(try EarnVaultJournal(store:store,record:wallet).all().allSatisfy { !$0.blocked })
    var row = previous ?? LegacyPrivateFunding(id:plan?.id ?? ("private_" + UUID().uuidString), budget:budget, cycle:cycle,
      distribution:plan?.weights, legs:Array(repeating:.init(),count:plan?.weights.count ?? 2))
    try require(row.budget == budget && row.slot == slot && row.legs.indices.contains(slot))
    var persisted = previous
    func current() throws {
      try checkAuthorization()
      let latest = try flowWallet(walletId)
      defer { latest.close() }
      try require(latest.journalId == wallet.journalId && !latest.earnRecoveryRequired && !latest.discoveryRecoveryRequired)
      if let plan { try require(try RobinhoodAllocation.saved(latest) == plan) }
      else { try require(latest.earnCycleIndex == cycle && [0,1].contains(latest.earnChain)) }
    }
    func save() throws {
      try current()
      try journal.savePrivateFunding(row, replacing:persisted)
      persisted = row
    }
    let api = ConfidentialBalance()
    let account = try deriveAccountAddresses(entropy:wallet.entropy)[2]
    let owners: [String], amounts: [String], role: String
    if let plan {
      owners = try deriveEarnDistributionAddresses(entropy:wallet.entropy,chainId:4663,cycleIndex:UInt32(cycle),count:UInt32(plan.weights.count))
      amounts = try earnDistributionAllocations(distribution:EarnFlowHost.encode(["version":1,"weightsBps":plan.weights]),
        creditedAtoms:budget,splitOffsetAtoms:"0")
      role = "invest:\(slot)"
    } else {
      owners = try deriveEarnCycleAddresses(entropy:wallet.entropy, chainId:1, cycleIndex:UInt32(cycle))
      let hold = String(budget.dropLast())
      amounts = [hold,FundingAtoms.subtract(budget,hold)]
      role = slot == 0 ? "hold" : "invest"
    }
    let amount = amounts[slot], owner = owners[slot]
    let op = row.id + "_" + String(slot)
    func auth() async throws -> [String:Any] {
      try checkPrivateRead(wallet)
      let proof = try await earnSharedReturnRead(wallet, account:account, api:api)
      try checkPrivateRead(wallet)
      return ["standard":"erc191","payload":proof.payload,"signature":proof.signature]
    }
    do { try checkPrivateRead(wallet) } catch {
      let screen = try await presentWalletUI()
      try await screen.confirm("Check private funding", "Allow a private balance and payout status check.")
      _ = try await authorize(wallet.credential,walletId:walletId,purpose:"earn-private-funding-read")
      try grantPrivateReads(wallet)
    }

    let submitter = NativeCashoutGateway(authenticate:{ _ in throw WalletFailure.invalid })
    if row.legs[slot].signed == nil {
      let quote = try await api.privateFundingQuote(["version":2,"profileChainId":chain,"operationId":op,
        "signedData":try await auth(),"recipient":owner,"amountAtoms":amount])
      let balance = try await SwapFundingServices.readPrivateBalance(wallet) { try self.checkPrivateRead(wallet) }
      try require(try !FundingAtoms.less(rpcText(balance,"available"), earnAmountSum(values:Array(amounts[slot...]))))
      let source: [String:Any] = ["kind":"swap","profileChainId":0,"cycleIndex":0,"address":account,"amountAtoms":budget]
      var proposal: [String:Any] = ["version":2,"kind":"privateEarnPayout","operationId":row.id,"revision":1,
        "profileChainId":chain,"cycleIndex":row.cycle,"leg":role,"splitOffsetAtoms":"0","creditedAtoms":budget,
        "amountAtoms":amount,"expectedSigner":account,"expectedRecipient":owner,"minimumDestinationAtoms":try rpcText(quote,"minimumDestinationAtoms"),
        "deadlineMs":try CashoutJSON.uint(quote,"expiresAtMs"),"source":source]
      if let plan { proposal["distribution"] = ["version":1,"weightsBps":plan.weights] as [String:Any] }
      let core = try PrivateEarnPayoutOperation(proposal:CashoutJSON.text(proposal), entropy:wallet.entropy)
      defer { core.invalidate() }
      let intent = try EarnValues.object(quote["intent"] as Any)
      let payload = try rpcText(intent,"payload")
      let nonce = try rpcText(CashoutJSON.object(payload),"nonce")
      for saved in row.legs.compactMap(\.signed) {
        let message = try rpcText(CashoutJSON.object(saved),"payload")
        try require(try rpcText(CashoutJSON.object(message),"nonce") != nonce)
      }
      try CashoutJournal(store:store,record:wallet).assertFreshNonce(source:account,nonce:nonce,operationId:op,index:slot)
      let evidence = try CashoutJSON.text(["nonce":nonce,
        "payloadHash":cashoutHash(payload),"reservationId":"0x" + randomBytes().map { String(format:"%02x",$0) }.joined(),
        "reservedAtoms":amount,"unresolved":false])
      let prepared = try CashoutJSON.text(quote)
      _ = try core.prepare(preparedJson:prepared,balanceJson:CashoutJSON.text(balance),journalEvidence:evidence)
      let hash = try core.reviewHash()
      let screen = try await presentWalletUI()
      let minimum = try rpcText(quote,"minimumDestinationAtoms")
      let quoteBody = try EarnValues.object(quote["quoteResponse"] as Any)
      let terms = try EarnValues.object(quoteBody["quote"] as Any)
      let estimated = try FundingAtoms.validate(rpcText(terms,"amountOut"))
      let fee = try CashoutJSON.uint(quote,"providerFeeBps")
      let message = """
        Total private USDC budget: \(cashoutUSDC(budget)).
        Send \(cashoutUSDC(amount)) USDC from your shared private balance.
        \(plan == nil ? "Ethereum" : "Robinhood") \(role) wallet: \(owner)
        Updated estimate: \(cashoutUSDC(estimated)) \(plan == nil ? "USDC" : "USDG"). Guaranteed minimum: \(cashoutUSDC(minimum)) \(plan == nil ? "USDC" : "USDG").
        Provider fee: \(fee) bps.\(plan == nil ? " Maximum total deduction: " + cashoutUSDC(FundingAtoms.subtract(amount, minimum)) + " USDC." : "")
        This approval covers only this payout. Depositing into the vault requires a separate approval.
        """
      try await screen.confirm("Approve the " + role + " payout", message + (plan == nil ? "" : "\nThis development build delivers real USDG. Investing it requires separate approval. Withdrawing through this iOS flow is not yet available."))
      _ = try await authorize(wallet.credential,walletId:walletId,purpose:"earn-private-payout:" + hash)
      try current()
      if plan == nil { try store.bindEarnChain(wallet,chain:1) }
      try core.approve(reviewHash:hash)
      row.legs[slot].quote = prepared
      row.legs[slot].signed = try core.sign(journalEvidence:evidence)
      try save()
    }
    guard let signed = row.legs[slot].signed, let prepared = row.legs[slot].quote else { throw WalletFailure.invalid }
    do {
      row = try await journal.submitPrivateFunding(row,slot:slot,authorize:current) {
        let acknowledgement = try await submitter.submit($0)
        // A hashless response can still settle. Keep exact replay available until a receipt proves delivery.
        guard let hash = acknowledgement["intentHash"] as? String, !hash.isEmpty, hash.utf8.count <= 256
        else { throw WalletFailure.unavailable }
      }
      persisted = row
    } catch { try checkAuthorization() }
    let quote = try CashoutJSON.object(prepared)
    func status(_ hash: String? = nil) async throws -> [String:Any] {
      var body: [String:Any] = ["signedData":try await auth(),"recoveryEnvelope":try rpcText(quote,"recoveryEnvelope"),
        "submittedIntent":try CashoutJSON.object(signed)]
      body["destinationTransactionHash"] = hash
      let proof = try await api.privateFundingStatus(body)
      try require(proof["authenticated"] as? Bool == true && proof["operationScoped"] as? Bool == true &&
        proof["verification"] as? String == "signed-route-receipt-v1" && proof["operationId"] as? String == op)
      for key in ["destinationRecipient","confidentialAccount","destinationToken","assetId","destinationAssetId",
        "amountAtoms","minimumDestinationAtoms"] {
        try require(try rpcText(proof,key).lowercased() == rpcText(quote,key).lowercased())
      }
      let observed = try CashoutJSON.uint(proof,"observedAtMs")
      let age = Date().timeIntervalSince1970 * 1000 - Double(observed)
      try require(proof["destinationChainId"] as? Int == chain && (-5000...60000).contains(age))
      return proof
    }
    let progress = try await status()
    guard progress["status"] as? String == "awaitingReceipt" else {
      try require(progress["status"] as? String == "pending")
      return try fundingSnapshot(row,wallet:wallet)
    }
    let scanner = CashoutReceipts(rpc:NativeMainnetPortfolioRPC(network:plan == nil ? .ethereum : .robinhood), earnAsset:(chain,plan == nil ? EarnValues.usdc.lowercased() : SwapChain.robinhood.payoutToken))
    let scan = try await scanner.scan(quote:quote,saved:row.legs[slot].scan)
    row.legs[slot].scan = scan
    try save()
    for hash in scan.transactionHashes {
      // Unrelated ERC-20 transfers can appear in the same recipient scan.
      guard let proof = try? await status(hash), proof["status"] as? String == "paid",
        let receipt = proof["receipt"] as? [String:Any] else { try checkAuthorization(); continue }
      var used = Set(row.legs.compactMap { $0.receipt.map { "\($0.transactionHash.lowercased()):\($0.logIndex)" } })
      let received = try await confirmEarnPayoutReceipts([receipt],hashes:[hash],quote:quote,scanner:scanner,used:&used)
      try require(try received == rpcText(proof,"receivedAtoms") && !FundingAtoms.less(received,rpcText(quote,"minimumDestinationAtoms")))
      row.legs[slot].receipt = try JSONDecoder().decode(CashoutReceipt.self, from:JSONSerialization.data(withJSONObject:receipt))
      try save()
      break
    }
    return try fundingSnapshot(row,wallet:wallet)
  }
}
