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
