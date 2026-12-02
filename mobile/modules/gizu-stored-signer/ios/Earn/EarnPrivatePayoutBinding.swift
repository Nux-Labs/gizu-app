import Foundation

internal struct EarnFlowPayoutLeg: Codable {
  let slot: Int
  let prepared: String
  var nonce: String
  let evidence, proposal: String
  var signed, intentHash, scan: String?
  var confirmedReceipt: String?
  var submitted = false
}

internal struct EarnPayoutMember {
  let slot: Int
  let purpose: String?
  let input, minimum: String
  let fee: Int
  let split: [String:Any]?
  func id(_ operation: String) -> String {
    let suffix = purpose.map { $0 == "gas-reserve" ? "_gas" : "_underlying" } ?? ""
    return "\(operation)_\(slot)" + suffix
  }
}

@MainActor internal struct EarnPrivatePayoutBinding {
  let operation, privateAccount, gross, registry: String
  let cycle, chain, feeCap: Int
  let expires: UInt64
  let source, review, saved, vault, descriptor, distribution: [String: Any]
  let recipients, amounts, minimums: [String]
  let members: [EarnPayoutMember]

  init?(row: EarnFlowRecord, policy: EarnFlowPolicy, wallet: WalletRecord) throws {
    guard let fee = policy.runtime.privatePayoutFeeBps, let pinned = policy.runtime.privatePayoutAsset else { return nil }
    let snapshot = try EarnFlowHost.object(row.snapshot)
    review = try EarnValues.object(snapshot["review"] as Any)
    guard let sources = review["sources"] as? [[String: Any]], sources.count == 1, sources[0]["kind"] as? String == "private",
      (review["version"] == nil || review["version"] as? Int == 2) else { return nil }
    source = sources[0]
    saved = try EarnFlowHost.object(row.reservation)
    guard let distribution = saved["distribution"] as? [String: Any], let weights = distribution["weightsBps"] as? [Int],
      let cycle = saved["cycleIndex"] as? Int, let chain = saved["chainId"] as? Int, chain == policy.chainId,
      saved["walletGeneration"] as? String == wallet.journalId, saved["depositJourneyId"] as? String == row.id,
      let vault = saved["vaultRef"] as? [String: Any], let descriptor = saved["descriptor"] as? [String: Any],
      let expires = review["expiresAtMs"] as? UInt64, let legs = source["allocations"] as? [[String: Any]],
      (1...5).contains(legs.count), weights.count == legs.count, (0...100).contains(fee),
      source["maximumFeeAtoms"] as? String == "0", source["retainedAtoms"] as? String == "0"
    else { throw WalletFailure.invalid }
    guard let asset = descriptor["asset"] as? [String: Any], asset["assetId"] as? String == pinned.assetId,
      asset["symbol"] as? String == pinned.symbol, asset["decimals"] as? Int == policy.runtime.tokenDecimals,
      (asset["address"] as? String)?.lowercased() == policy.runtime.token else { throw WalletFailure.invalid }
    self.distribution = distribution
    (self.cycle,self.chain,self.vault,self.descriptor,self.expires,feeCap,registry) = (cycle,chain,vault,descriptor,expires,fee,row.registry)
    privateAccount = try deriveAccountAddresses(entropy: wallet.entropy)[2]
    gross = try EarnFlowWithdrawal.positive(rpcText(source, "amountAtoms"))
    try require(try rpcText(review,"sourceBudgetAtoms") == rpcText(saved,"distributionBudgetAtoms") &&
      gross == rpcText(source,"minimumCreditAtoms") && gross == rpcText(source,"budgetAtoms"))
    if review["version"] as? Int == 2 {
      guard let funding = review["fundingSources"] as? [[String:Any]], (1...4).contains(funding.count),
        review["combinedSourceId"] as? String == source["operationId"] as? String else { throw WalletFailure.invalid }
      let existing = try rpcText(review,"approvedExistingPrivateAtoms")
      try require(try gross == rpcText(review,"fundedBudgetMinimumAtoms") &&
        gross == earnAmountSum(values:[existing] + funding.map { try rpcText($0,"minimumCreditAtoms") }) &&
        rpcText(review,"sourceBudgetAtoms") == earnAmountSum(values:[existing] + funding.map { try rpcText($0,"budgetAtoms") }))
    } else { try require(try gross == rpcText(saved,"distributionBudgetAtoms")) }
    operation = try rpcText(source, "operationId")
    recipients = try deriveEarnDistributionAddresses(entropy: wallet.entropy, chainId: UInt64(chain), cycleIndex: UInt32(cycle), count: UInt32(legs.count))
    amounts = try earnDistributionAllocations(distribution: EarnFlowHost.encode(distribution), creditedAtoms: gross, splitOffsetAtoms: "0")
    minimums = try legs.map { try EarnFlowWithdrawal.positive(rpcText($0, "minimumOutputAtoms")) }
    for (i, leg) in legs.enumerated() {
      try require(try rpcText(leg, "recipient").lowercased() == recipients[i].lowercased() && rpcText(leg, "inputAtoms") == amounts[i] &&
        amounts[i] != "0" && (0...fee).contains(leg["providerFeeBps"] as? Int ?? -1))
    }
    var frozen = [EarnPayoutMember]()
    if let reserve = saved["gasReserve"] as? [String:Any] {
      guard let gas = policy.runtime.gasPayout, try NSDictionary(dictionary:reserve).isEqual(to:gas.reserve()) else { throw WalletFailure.invalid }
      let rows: [[String:Any]]
      if let publicReserve = review["gasReserve"] as? [String:Any] {
        try require(NSDictionary(dictionary:reserve).isEqual(to:publicReserve))
        var verified = [[String:Any]]()
        for (slot,parent) in legs.enumerated() {
          guard let sublegs = parent["sublegs"] as? [[String:Any]] else { throw WalletFailure.invalid }
          let expected = try Self.publicAllocation(owner:recipients[slot],input:amounts[slot],sublegs:sublegs)
          try require(NSDictionary(dictionary:expected).isEqual(to:parent))
          for var subleg in sublegs {
            let allocation = try EarnValues.object(subleg["suballocation"] as Any)
            try require(try rpcText(allocation,"distributionBudgetAtoms") == rpcText(saved,"distributionBudgetAtoms") &&
              rpcText(allocation,"slotGasInputUsdcAtoms") == gas.slotGasInputUsdcAtoms)
            subleg["slot"] = slot
            subleg["purpose"] = allocation["purpose"]
            verified.append(subleg)
          }
        }
        rows = verified
      } else {
        // Previously sealed Swift reviews saved the same frozen amounts in a separate member array.
        guard let legacy = review["payoutMembers"] as? [[String:Any]] else { throw WalletFailure.invalid }
        rows = legacy
      }
      for slot in amounts.indices {
        let chunks = try Self.split(distribution:distribution,budget:rpcText(saved,"distributionBudgetAtoms"),gas:gas.slotGasInputUsdcAtoms,gross:gross,slot:slot)
        for (purpose,input) in chunks where input != "0" {
          guard rows.indices.contains(frozen.count) else { throw WalletFailure.invalid }
          let member = rows[frozen.count]
          guard member["slot"] as? Int == slot, member["purpose"] as? String == purpose, member["inputAtoms"] as? String == input,
            let feeBps = member["providerFeeBps"] as? Int, (0...fee).contains(feeBps) else { throw WalletFailure.invalid }
          let allocation = ["purpose":purpose,"distributionBudgetAtoms":try rpcText(saved,"distributionBudgetAtoms"),"slotGasInputUsdcAtoms":gas.slotGasInputUsdcAtoms]
          frozen.append(try EarnPayoutMember(slot:slot,purpose:purpose,input:input,minimum:EarnFlowWithdrawal.positive(rpcText(member,"minimumOutputAtoms")),fee:feeBps,split:allocation))
        }
      }
      try require(frozen.count == rows.count)
    } else {
      try require(review["payoutMembers"] == nil && review["gasReserve"] == nil && legs.allSatisfy{$0["sublegs"] == nil})
      for i in amounts.indices {
        frozen.append(EarnPayoutMember(slot:i,purpose:nil,input:amounts[i],minimum:minimums[i],fee:legs[i]["providerFeeBps"] as? Int ?? fee,split:nil))
      }
    }
    members = frozen
  }

  static func publicAllocation(owner: String, input: String, sublegs: [[String:Any]]) throws -> [String:Any] {
    try require((1...2).contains(sublegs.count))
    var minimum = "0", estimate = "0", maximumFeeBps = 0, order = [String](), inputs = [String]()
    for row in sublegs {
      guard row["recipient"] as? String == owner, let fee = row["providerFeeBps"] as? Int, (0...100).contains(fee),
        let allocation = row["suballocation"] as? [String:Any], let purpose = allocation["purpose"] as? String else { throw WalletFailure.invalid }
      let low = try EarnFlowWithdrawal.positive(rpcText(row,"minimumOutputAtoms"))
      let high = try EarnFlowWithdrawal.positive(rpcText(row,"estimatedOutputAtoms"))
      try require(try EarnValues.atLeast(high,low))
      inputs.append(try EarnFlowWithdrawal.positive(rpcText(row,"inputAtoms")))
      order.append(purpose)
      maximumFeeBps = max(fee,maximumFeeBps)
      if purpose == "vault-underlying" { minimum = low; estimate = high }
    }
    try require(try [["gas-reserve"],["vault-underlying"],["gas-reserve","vault-underlying"]].contains(order) &&
      earnAmountSum(values:inputs) == input)
    return ["recipient":owner,"inputAtoms":input,"minimumOutputAtoms":minimum,"estimatedOutputAtoms":estimate,"providerFeeBps":maximumFeeBps,"sublegs":sublegs]
  }

  static func split(distribution: [String:Any], budget: String, gas: String, gross: String, slot: Int) throws -> [(String,String)] {
    let result = try EarnFlowHost.object(earnVaultGasAllocation(distributionJson:EarnFlowHost.encode(distribution),leg:"invest:\(slot)",
      distributionBudgetAtoms:budget,slotGasInputUsdcAtoms:gas,offsetAtoms:"0",creditAtoms:gross))
    return try [("gas-reserve",rpcText(result,"gasAtoms")),("vault-underlying",rpcText(result,"underlyingAtoms"))]
  }

  func requireFunding(row: EarnFlowRecord, journal: EarnFlowJournal, wallet: WalletRecord, policy: EarnFlowPolicy) throws {
    guard review["version"] as? Int == 2 else { return }
    let children = row.children.filter { $0.engine == "private-credit" }
    guard let sources = review["fundingSources"] as? [[String:Any]], children.count == sources.count else { throw WalletFailure.invalid }
    var credits = [[String:String]]()
    for child in children {
      let b = try EarnSourceBinding(row:row,child:child,wallet:wallet,policy:policy)
      guard child.status == .complete, let record = try journal.source(row,operationId:b.id), let evidence = record.settlement else { throw WalletFailure.invalid }
      let proof = try EarnFlowHost.object(evidence)
      guard let observed = proof["timestampMs"] as? Int64, try b.verifySettlement(proof,expected:b.settlementExpected(record),at:observed) else { throw WalletFailure.invalid }
      credits.append(["sourceId":b.id,"operationId":b.id,"creditedAtoms":try rpcText(proof,"creditedAtoms")])
    }
    let sum = try fundedPrivateAmount(approvedExistingPrivateAtoms:rpcText(review,"approvedExistingPrivateAtoms"),
      creditsJson:String(decoding:JSONSerialization.data(withJSONObject:credits),as:UTF8.self))
    try require(try EarnValues.atLeast(sum,gross))
  }

  func preparedRequest(slot: Int, deadline: UInt64, auth: EarnReadAuthentication) throws -> [String: Any] {
    guard members.indices.contains(slot) else { throw WalletFailure.invalid }
    let member = members[slot], slot = member.slot
    let fees = member.fee
    var result: [String:Any] = ["earnContractVersion":3,"vault":vault,"operationId":member.id(operation),"revision":1,"action":"private-payout",
      "owner":recipients[slot],"grossUsdcAtoms":gross,"minAssetsAtoms":member.minimum,"maxProviderFeeBps":fees,
      "deadline":String(deadline / 1000),"funding":["kind":"private-balance","cycleIndex":cycle,"journeyId":try rpcText(saved, "depositJourneyId"),
      "sourceOperationId":operation,"distribution":distribution,"leg":"invest:\(slot)","splitOffsetAtoms":"0",
      "signedData":["standard":"erc191","payload":auth.payload,"signature":auth.signature]]]
    if let split = member.split { result["suballocation"] = split }
    return result
  }

  func reserve(_ response: [String: Any], slot: Int, deadline: UInt64) throws -> EarnFlowPayoutLeg {
    guard members.indices.contains(slot) else { throw WalletFailure.invalid }
    let index = slot, member = members[slot], slot = member.slot
    guard let ref = response["vault"] as? [String: Any], NSDictionary(dictionary: ref).isEqual(to: vault),
      let d = response["descriptor"] as? [String: Any], NSDictionary(dictionary: d).isEqual(to: descriptor),
      response["earnContractVersion"] as? Int == 3, response["revision"] as? Int == 1,
      response["operationId"] as? String == member.id(operation), response["action"] as? String == "private-payout",
      (response["owner"] as? String)?.lowercased() == recipients[slot].lowercased(), let p = response["proposal"] as? [String: Any],
      let ttl = p["expiresAtMs"] as? UInt64, let intent = p["intent"] as? [String: Any], let payload = intent["payload"] as? String,
      let nonce = try EarnFlowHost.object(payload)["nonce"] as? String else { throw WalletFailure.invalid }
    let payloadHash = try earnContractCodeHash(code: "0x" + Data(payload.utf8).map { String(format:"%02x",$0) }.joined())
    let journey = try rpcText(saved, "depositJourneyId")
    var evidence: [String: Any] = ["nonce":nonce,"payloadHash":payloadHash,"reservedAtoms":member.input,"reservationId":payloadHash,
      "unresolved":false,"walletGeneration":try rpcText(saved,"walletGeneration"),"intentId":try rpcText(saved,"intentId"),"vaultRef":vault,"journeyId":journey,"cycleIndex":cycle,"investmentSlot":slot,"operationId":operation,"revision":1]
    var proposal: [String: Any] = ["version":3,"kind":"privateEarnPayout","operationId":operation,"revision":1,"profileChainId":chain,
      "cycleIndex":cycle,"distribution":distribution,"leg":"invest:\(slot)","splitOffsetAtoms":"0","creditedAtoms":gross,
      "amountAtoms":member.input,"expectedSigner":privateAccount,"expectedRecipient":recipients[slot],"minimumDestinationAtoms":member.minimum,
      "source":["kind":"swap","profileChainId":0,"cycleIndex":0,"address":privateAccount,"amountAtoms":gross],"deadlineMs":min(ttl,deadline)]
    if let split = member.split { proposal["suballocation"] = split; evidence["suballocation"] = split }
    return try EarnFlowPayoutLeg(slot: index, prepared: EarnFlowHost.encode(p), nonce: nonce, evidence: EarnFlowHost.encode(evidence),
      proposal: EarnFlowHost.encode(proposal))
  }
}

@MainActor internal enum EarnPrivatePayoutGroup {
  /// The outer Rust action represents the entire group. Advance each frozen member before checking delivery.
  static func submit(count: Int, authorized: Bool, check: () throws -> Void, completed: (Int) -> Bool,
    signed: (Int) async throws -> String, gateway: CashoutGateway,
    checkpoint: (Int,[String:Any]) throws -> Void) async throws {
    guard authorized else { return }
    try require((1...10).contains(count))
    for slot in 0..<count where !completed(slot) {
      try check()
      let payload = try await signed(slot)
      try check()
      let ack = try await gateway.submit(payload)
      try checkpoint(slot,ack)
    }
  }
}
