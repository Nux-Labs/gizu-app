import Foundation

/// Durable journal state for a single Account 1 funding operation.
internal struct EarnSourceRecord: Codable {
  let operationId: String
  let chain: Int
  let revision: Int
  let proposal, unsigned, quote: String
  var authorization, signed, operationHash, baseline, transactionHash, sourceReceipt, settlement: String?
  var reverted = false
  var handedOff = false
}

@MainActor internal struct EarnSourceBinding {
  let chain, cycle, profile, maximumProviderFee: Int
  let id, parent, generation, intent, owner, account, amount, budget, maximumFee, floor: String
  let vault, catalogue, compiled: [String:Any]

  init(row: EarnFlowRecord, child: EarnFlowChild, wallet: WalletRecord, policy: EarnFlowPolicy) throws {
    let snapshot = try EarnFlowHost.object(row.snapshot), review = try EarnValues.object(snapshot["review"] as Any)
    let saved = try EarnFlowHost.object(row.reservation)
    guard let sourceRows = review["fundingSources"] as? [[String:Any]], (1...4).contains(sourceRows.count),
      review["version"] as? Int == 2, let c = saved["cycleIndex"] as? Int, let v = saved["vaultRef"] as? [String:Any],
      let pin = policy.runtime.privatePayoutAsset, let fee = policy.runtime.privatePayoutFeeBps,
      saved["walletGeneration"] as? String == wallet.journalId, saved["depositJourneyId"] as? String == row.id
    else { throw WalletFailure.invalid }
    let sourceChildren = row.children.filter { $0.engine == child.engine }
    guard let i = sourceChildren.firstIndex(where: { $0.childId == child.childId }), sourceChildren.count == sourceRows.count else { throw WalletFailure.invalid }
    let source = sourceRows[i]
    guard let chain = source["sourceChainId"] as? Int, source["accountIndex"] as? Int == 1,
      source["kind"] as? String != "private", Set(sourceRows.compactMap { $0["sourceChainId"] as? Int }).count == sourceRows.count
    else { throw WalletFailure.invalid }
    let keys = try deriveAccountAddresses(entropy:wallet.entropy)
    (self.chain,cycle,profile,maximumProviderFee) = (chain,c,policy.chainId,fee)
    (id,parent,generation,intent,owner,account) = try (rpcText(source,"operationId"),row.id,wallet.journalId,rpcText(saved,"intentId"),keys[1],keys[2])
    (amount,budget,maximumFee,floor) = try (rpcText(source,"amountAtoms"),rpcText(source,"budgetAtoms"),rpcText(source,"maximumFeeAtoms"),rpcText(source,"minimumCreditAtoms"))
    (vault,catalogue) = (v,saved)
    compiled = ["executionPolicyId":policy.policyId,"chainId":policy.chainId,"family":policy.family,"actions":policy.actions.sorted(),
      "maximumProviderFeeBps":fee,"payoutAsset":["chainId":policy.chainId,"address":policy.runtime.token,"assetId":pin.assetId,
      "symbol":pin.symbol,"decimals":policy.runtime.tokenDecimals,"feeRoute":pin.feeRoute]]
    let total = try earnAmountSum(values:sourceRows.map { try rpcText($0,"budgetAtoms") } + [rpcText(review,"approvedExistingPrivateAtoms")])
    let held = try rpcText(source,"retainedAtoms")
    try require(try total == rpcText(saved,"distributionBudgetAtoms") && rpcText(source,"address").lowercased() == owner.lowercased() &&
      rpcText(source,"token").lowercased() == fundingUsdc(chain) && EarnValues.atLeast(held,"10000") &&
      earnAmountSum(values:[amount,maximumFee,held]) == budget && EarnValues.atLeast(amount,floor) && floor != "0")
  }

  func request(revision: Int, envelope: String? = nil) -> [String:Any] {
    var quote: [String:Any] = ["operationId":id,"revision":revision,"sourceChainId":chain,"sourceOwner":owner,
      "confidentialAccount":account,"amountAtoms":amount,"settlementMode":"balance-delta-v1"]
    quote["recoveryEnvelope"] = envelope
    return ["earnContractVersion":3,"vault":vault,"walletGeneration":generation,"intentId":intent,"journeyId":parent,"cycleIndex":cycle,
      "sourceAccountIndex":1,"quote":quote]
  }
  func checkedQuote(_ result: [String:Any], revision: Int) throws -> [String:Any] {
    guard result["earnContractVersion"] as? Int == 3, result["walletGeneration"] as? String == generation,
      result["intentId"] as? String == intent, result["journeyId"] as? String == parent, result["cycleIndex"] as? Int == cycle,
      result["sourceAccountIndex"] as? Int == 1, result["profileChainId"] as? Int == profile,
      let ref = result["vault"] as? [String:Any], NSDictionary(dictionary:ref).isEqual(to:vault), let q = result["quote"] as? [String:Any],
      q["operationId"] as? String == id, q["revision"] as? Int == revision, q["chainId"] as? Int == chain,
      q["amountAtoms"] as? String == amount, (q["refundOwner"] as? String)?.lowercased() == owner.lowercased(),
      (q["confidentialAccount"] as? String)?.lowercased() == account.lowercased(), let fee = q["providerFeeBps"] as? Int,
      (0...maximumProviderFee).contains(fee), let expires = q["expiresAt"] as? UInt64,
      expires > UInt64(Date().timeIntervalSince1970), expires <= UInt64(Date().timeIntervalSince1970)+600,
      let proof = q["feePolicy"] as? [String:Any], proof["route"] as? String == "source", proof["totalBps"] as? Int == fee,
      proof["integratorFeeBps"] as? Int == 0, proof["applicationFeeAtoms"] as? String == "0"
    else { throw WalletFailure.invalid }
    try require(try rpcText(q,"token").lowercased() == fundingUsdc(chain) && rpcText(q,"originAsset") == fundingOriginAsset(chain) &&
      EarnValues.atLeast(rpcText(q,"minimumCreditAtoms"),floor) && EarnValues.atLeast(rpcText(q,"maximumCreditAtoms"),rpcText(q,"minimumCreditAtoms")))
    _ = try EarnValues.addressWord(rpcText(q,"recipient"))
    _ = try EarnValues.hash(rpcText(q,"quoteId"))
    for key in ["recoveryEnvelope","settlementQuoteEnvelope"] { try require(try (1...180000).contains(rpcText(q,key).utf8.count)) }
    return q
  }
  func nativeQuote(_ quote: [String:Any]) throws -> NativeEarnQuoteBinding {
    return try NativeEarnQuoteBinding(operationId:id,revision:UInt64(quote["revision"] as? Int ?? 0),quoteId:rpcText(quote,"quoteId"),
      chainId:UInt64(chain),token:fundingUsdc(chain),recipient:rpcText(quote,"recipient"),amountAtoms:amount,confidentialAccount:account,
      refundOwner:owner,expiresAt:quote["expiresAt"] as? UInt64 ?? 0,authenticatedBodyHash:EarnValues.hash(rpcText(quote,"authenticatedBodyHash")),feePolicy:EarnFlowHost.encode(EarnValues.object(quote["feePolicy"] as Any)))
  }
  func proposal(quote: [String:Any], nonce: String, revision: Int, deadline: UInt64) throws -> [String:Any] {
    ["kind":"sourceFundingV3","operationId":id,"revision":revision,"chainId":chain,"profileChainId":profile,"cycleIndex":cycle,
     "sourceAccountIndex":1,"expectedFrom":owner,"refundOwner":owner,"confidentialAccount":account,"token":try fundingUsdc(chain),
     "recipient":try rpcText(quote,"recipient"),"nonce":nonce,"budgetAtoms":budget,"amountAtoms":amount,"maximumTokenFeeAtoms":maximumFee,
     "withdrawalReserveAtoms":"10000","slippageBps":0,"deadline":deadline,"quoteId":try rpcText(quote,"quoteId")]
  }
  func terms(_ proposal: [String:Any]) -> [String:Any] {
    ["version":3,"walletGeneration":generation,"intentId":intent,"vaultRef":vault,"journeyId":parent,
     "maximumProviderFeeBps":maximumProviderFee,"proposal":proposal]
  }
}

extension EarnSourceBinding {
  func settlementExpected(_ record: EarnSourceRecord) throws -> [String:Any] {
    guard let receipt = record.sourceReceipt, let tx = record.transactionHash, let baseline = record.baseline,
      !record.reverted, record.operationId == id, record.chain == chain else { throw WalletFailure.invalid }
    let proof = try EarnFlowHost.object(receipt), quote = try EarnFlowHost.object(record.quote)
    try require(try proof["status"] as? String == "confirmed" && rpcText(proof,"transactionHash") == tx &&
      rpcText(quote,"operationId") == id && quote["revision"] as? Int == record.revision)
    var expected: [String:Any] = ["operationId":id,"revision":record.revision,"sourceOwner":owner,"confidentialAccount":account,
      "depositAddress":try rpcText(quote,"recipient"),"originAsset":try fundingOriginAsset(chain),"amountAtoms":amount,
      "transactionHash":tx,"baselineEnvelope":baseline,"quoteEnvelope":try rpcText(quote,"settlementQuoteEnvelope"),
      "minimumCreditAtoms":try rpcText(quote,"minimumCreditAtoms"),"maximumCreditAtoms":try rpcText(quote,"maximumCreditAtoms")]
    if chain == 43114 {
      guard let hash = record.operationHash else { throw WalletFailure.invalid }
      expected["sourceProof"] = ["prepared":try EarnFlowHost.object(record.unsigned),"quoteHash":hash] as [String:Any]
    }
    return expected
  }
  func verifySettlement(_ response: [String:Any], expected: [String:Any], at now: Int64) throws -> Bool {
    guard response["authenticated"] as? Bool == true, response["operationScoped"] as? Bool == true,
      response["operationId"] as? String == id, let rev = expected["revision"] as? Int, response["revision"] as? Int == rev,
      response["assetId"] as? String == ConfidentialBalance.assetId,
      (response["confidentialAddress"] as? String)?.lowercased() == account.lowercased(),
      ["balance-delta-v1","operation-history-v1"].contains(response["verification"] as? String ?? ""),
      let timestamp = response["timestampMs"] as? Int64, timestamp >= now - 60000, timestamp <= now + 5000,
      response["minimumReturnEnvelope"] == nil, response["verifiedMinimumAtoms"] == nil,
      try rpcText(response,"depositAddress").lowercased() == rpcText(expected,"depositAddress").lowercased(),
      try EarnValues.hash(rpcText(response,"transactionHash")) == rpcText(expected,"transactionHash") else { throw WalletFailure.invalid }
    let credited = try FundingAtoms.validate(rpcText(response,"creditedAtoms"))
    if response["status"] as? String == "awaitingSettlement" { try require(credited == "0"); return false }
    guard response["status"] as? String == "credited", let envelope = response["settlementEnvelope"] as? String,
      (1...180000).contains(envelope.utf8.count), try EarnValues.atLeast(credited,rpcText(expected,"minimumCreditAtoms")),
      try EarnValues.atLeast(rpcText(expected,"maximumCreditAtoms"),credited) else { throw WalletFailure.invalid }
    return true
  }
}

extension EarnSourceBinding {
  func sign(_ record: EarnSourceRecord, row: EarnFlowRecord, wallet: WalletRecord, rpc: EarnSourceRPC,
    api: ConfidentialBalance, approve: (String) throws -> Void,
    saveDelegation: (String) throws -> Void) async throws -> NativeSignedEarnUserOperation {
    let proposal = try EarnFlowHost.object(record.proposal), savedQuote = try EarnFlowHost.object(record.quote)
    let replay = try await api.sourceQuote(request(revision:record.revision,envelope:rpcText(savedQuote,"recoveryEnvelope")))
    let verified = try checkedQuote(replay,revision:record.revision)
    for key in ["operationId","revision","quoteId","chainId","token","recipient","amountAtoms","minimumCreditAtoms","maximumCreditAtoms",
      "confidentialAccount","refundOwner","expiresAt","feePolicy","originAsset","providerFeeBps","authenticatedBodyHash"] {
      guard let old = savedQuote[key] as? NSObject, let fresh = verified[key] as? NSObject, old.isEqual(fresh) else { throw WalletFailure.invalid }
    }
    let q = try nativeQuote(savedQuote), rev = UInt64(record.revision)
    let recipient = try rpcText(savedQuote,"recipient")
    guard let deadline = proposal["deadline"] as? UInt64, deadline > rpc.now(),
      let nonce = proposal["nonce"] as? String,
      try EarnFlowHost.encode(proposal) == EarnFlowHost.encode(self.proposal(quote:savedQuote,nonce:nonce,revision:record.revision,deadline:deadline)) else { throw WalletFailure.invalid }
    func signer() throws -> SponsoredEarnOperation {
      try SponsoredEarnOperation.newV3(registryJson:row.registry,savedRowJson:row.reservation,runtimeJson:EarnFlowHost.encode(compiled),
        termsJson:EarnFlowHost.encode(terms(proposal)),entropy:wallet.entropy)
    }
    if chain == 43114 {
      let core = try signer(), prepared = try EarnFlowHost.object(record.unsigned)
      defer { core.invalidate() }
      _ = try await core.preparePermit(revision:rev,preparedJson:record.unsigned,
        currentJson:EarnFlowHost.encode(rpc.permitState(owner:owner,prepared:prepared)),quote:q)
      let hash = try core.reviewHash()
      let fresh = try await rpc.permitState(owner:owner,prepared:prepared)
      try approve(hash)
      try core.approve(revision:rev,reviewHash:hash)
      return try core.signPermit(revision:rev,currentJson:EarnFlowHost.encode(fresh))
    }
    let initial = try await rpc.state(owner:owner,recipient:recipient)
    guard let entries = try await api.sourceRelay(chain:chain,method:"eth_supportedEntryPoints",params:[]) as? [String],
      entries.contains(where:{ $0.lowercased() == EarnSourceRPC.entryPoint }) else { throw WalletFailure.invalid }
    var auth: NativeSignedEarnAuthorization?
    if let blob = record.authorization {
      let a = try EarnFlowHost.object(blob)
      guard let c = a["chainId"] as? UInt64, let n = a["nonce"] as? UInt64, let y = a["yParity"] as? UInt32,
        c == UInt64(chain), n == initial.transactionNonce, initial.senderCode == "0x" else { throw WalletFailure.invalid }
      auth = try NativeSignedEarnAuthorization(chainId:c,address:rpcText(a,"address"),nonce:n,from:rpcText(a,"from"),
        r:rpcText(a,"r"),s:rpcText(a,"s"),yParity:y,signatureHash:rpcText(a,"signatureHash"))
    } else if initial.senderCode == "0x" {
      let dp: [String:Any] = ["kind":"authorizeSource7702","operationId":id,"revision":rev,"chainId":chain,"expectedFrom":owner,
        "nonce":initial.transactionNonce,"deadline":deadline,"cycleIndex":cycle,"sourceAccountIndex":1]
      let d = try EarnDelegationOperation(proposal:EarnFlowHost.encode(dp),entropy:wallet.entropy)
      defer { d.invalidate() }
      _ = try d.prepare(revision:rev,current:initial)
      let hash = try d.reviewHash(), fresh = try await rpc.state(owner:owner,recipient:recipient)
      try approve(hash)
      try d.approve(revision:rev,reviewHash:hash)
      let a = try d.sign(revision:rev,current:fresh)
      try saveDelegation(EarnFlowHost.encode(["chainId":a.chainId,"address":a.address,"nonce":a.nonce,"from":a.from,"r":a.r,"s":a.s,
        "yParity":a.yParity,"signatureHash":a.signatureHash]))
      auth = a
    }
    var op = try EarnFlowHost.object(record.unsigned)
    let stub = try signer()
    defer { stub.invalidate() }
    let preparation = try await rpc.preparationState(initial:initial,owner:owner,recipient:recipient)
    _ = try stub.prepare(revision:rev,userOperation:record.unsigned,current:preparation,quote:q,authorization:auth)
    if let a = auth {
      op["eip7702Auth"] = ["chainId":"0x"+String(a.chainId,radix:16),"nonce":"0x"+String(a.nonce,radix:16),
        "address":a.address,"r":a.r,"s":a.s,"yParity":String(format:"0x%02x",a.yParity)]
    }
    let pm = try EarnValues.object(await api.sourceRelay(chain:chain,method:"pm_getPaymasterData",params:[op,EarnSourceRPC.entryPoint,
      "0x"+String(chain,radix:16),["token":try fundingUsdc(chain)]]))
    let fields = ["paymaster","paymasterData","paymasterPostOpGasLimit","paymasterVerificationGasLimit"]
    try require(try Set(pm.keys).isSubset(of:Set(fields + ["isFinal"])) && (pm["isFinal"] == nil || pm["isFinal"] as? Bool == true) &&
      rpcText(pm,"paymaster").lowercased() == EarnSourceRPC.paymaster)
    op.removeValue(forKey:"eip7702Auth")
    for k in fields { op[k] = try rpcText(pm,k) }
    let core = try signer()
    defer { core.invalidate() }
    _ = try await core.prepare(revision:rev,userOperation:EarnFlowHost.encode(op),current:rpc.state(owner:owner,recipient:recipient),quote:q,authorization:auth)
    let hash = try core.reviewHash(), fresh = try await rpc.state(owner:owner,recipient:recipient)
    try approve(hash)
    try core.approve(revision:rev,reviewHash:hash)
    return try core.sign(revision:rev,current:fresh)
  }
}

extension EarnSourceBinding {
  func prepare(api: ConfidentialBalance, rpc: EarnSourceRPC, revision: Int, grantEnd: UInt64) async throws -> EarnSourceRecord {
    let q = try checkedQuote(await api.sourceQuote(request(revision:revision)),revision:revision), recipient = try rpcText(q,"recipient")
    let plan = try await api.sourcePlan(chain:chain,body:["owner":owner,"recipient":recipient,"amount":amount,"budget":budget])
    guard plan["chainId"] as? Int == chain, (plan["owner"] as? String)?.lowercased() == owner.lowercased(),
      plan["budget"] as? String == budget, plan["amount"] as? String == amount,
      (plan["token"] as? String)?.lowercased() == (try fundingUsdc(chain)), plan["executionAvailable"] as? Bool == false,
      let expires = plan["expiresAtMs"] as? UInt64, let quoteEnd = q["expiresAt"] as? UInt64,
      let fee = plan["feeCap"] as? String, try EarnValues.atLeast(maximumFee,fee),
      try earnAmountSum(values:[amount,fee,rpcText(plan,"remainingBudget")]) == budget else { throw WalletFailure.invalid }
    let deadline = min(expires/1000,grantEnd/1000,quoteEnd,rpc.now()+180)
    try require(deadline > rpc.now())
    let unsigned: [String:Any], nonce: String
    if chain == 43114 {
      guard plan["version"] as? Int == 3, plan["transport"] as? String == "biconomy-permit", let p = plan["preparedFunding"] as? [String:Any],
        p["principalAtoms"] as? String == amount, p["budgetAtoms"] as? String == budget, p["maximumFeeAtoms"] as? String == fee,
        (p["depositAddress"] as? String)?.lowercased() == recipient.lowercased() else { throw WalletFailure.invalid }
      unsigned = p
      nonce = try EarnSourceRPC.quantity(rpcText(p,"permitNonce"))
    } else {
      guard plan["version"] as? String == (chain == 143 ? "gizu-monad-funding-v1" : "gizu-source-funding-v2"),
        (plan["entryPoint"] as? String)?.lowercased() == EarnSourceRPC.entryPoint,
        (plan["delegation"] as? String)?.lowercased() == EarnSourceRPC.implementation,
        (plan["recipient"] as? String)?.lowercased() == recipient.lowercased(), let raw = plan["operation"] as? [String:Any] else { throw WalletFailure.invalid }
      let height = try EarnSourceRPC.quantity(rpcText(plan,"referenceBlock"))
      try await rpc.checkBlock(["number":height,"hash":rpcText(plan,"referenceHash")])
      var op: [String:Any] = ["signature":"0x"]
      for field in ["sender","nonce","callData","callGasLimit","verificationGasLimit","preVerificationGas","paymasterVerificationGasLimit",
        "paymasterPostOpGasLimit","maxFeePerGas","maxPriorityFeePerGas","paymaster","paymasterData"] { op[field] = try rpcText(raw,field) }
      for field in ["factory","factoryData"] { op[field] = raw[field] }
      try require(try earnErc20FeeCap(userOperation:EarnFlowHost.encode(op),expectedToken:fundingUsdc(chain),nowSecs:rpc.now()) == fee)
      unsigned = op
      nonce = try rpcText(op,"nonce")
    }
    return try EarnSourceRecord(operationId:id,chain:chain,revision:revision,proposal:EarnFlowHost.encode(proposal(quote:q,nonce:nonce,
      revision:revision,deadline:deadline)),unsigned:EarnFlowHost.encode(unsigned),quote:EarnFlowHost.encode(q))
  }
}

@MainActor internal enum EarnSourceReview {
  static func preview(api: ConfidentialBalance, vault: [String:Any], saved: [String:Any], wallet: WalletRecord,
    account: String, source: [String:Any], maximumFeeBps: Int) async throws -> (minimum:String,expires:UInt64) {
    guard let chain = source["sourceChainId"] as? Int, let cycle = saved["cycleIndex"] as? Int,
      let profile = saved["chainId"] as? Int else { throw WalletFailure.invalid }
    let owner = try rpcText(source,"address"), amount = try rpcText(source,"amountAtoms"), id = try rpcText(source,"operationId")
    let body: [String:Any] = ["earnContractVersion":3,"vault":vault,"walletGeneration":wallet.journalId,"intentId":try rpcText(saved,"intentId"),
      "journeyId":try rpcText(saved,"depositJourneyId"),"cycleIndex":cycle,"sourceAccountIndex":1,
      "quote":["operationId":id,"revision":1,"sourceChainId":chain,"sourceOwner":owner,"confidentialAccount":account,"amountAtoms":amount,
        "settlementMode":"balance-delta-v1"] as [String:Any]]
    let response = try await api.sourceQuote(body,preview:true)
    for key in ["earnContractVersion","vault","walletGeneration","intentId","journeyId","cycleIndex","sourceAccountIndex"] {
      guard let expected = body[key] as? NSObject, let got = response[key] as? NSObject, expected.isEqual(got) else { throw WalletFailure.invalid }
    }
    guard response["profileChainId"] as? Int == profile, let q = response["quote"] as? [String:Any],
      q["version"] as? String == "gizu-source-preview-v1", q["quoteAvailable"] as? Bool == true, q["executionAvailable"] as? Bool == false,
      q["blockers"] as? [String] == [], q["amountAtoms"] as? String == amount,
      (q["sourceOwner"] as? String)?.lowercased() == owner.lowercased(), (q["confidentialAccount"] as? String)?.lowercased() == account.lowercased(),
      let fee = q["providerFeeBps"] as? Int, (0...maximumFeeBps).contains(fee), let end = q["expiresAtMs"] as? UInt64,
      let start = q["quotedAtMs"] as? UInt64, start < end, end - start <= 60000, end > UInt64(Date().timeIntervalSince1970*1000)
    else { throw WalletFailure.invalid }
    let minimum = try EarnFlowWithdrawal.positive(rpcText(q,"minimumCreditAtoms"))
    try require(try EarnValues.atLeast(amount,minimum))
    return (minimum,end)
  }

  static func publicSources(total: String, existing: String, saved: [String:Any], vault: [String:Any], wallet: WalletRecord,
    account: String, feeLimit: Int, api: ConfidentialBalance) async throws -> (sources:[[String:Any]], gross:String,expires:UInt64) {
    guard try !EarnValues.atLeast(existing,total) else { return ([],total,UInt64.max) }
    let storage = try WalletStorage(files:ProtectedFiles()), ledger = FundingReservations(store:storage,record:wallet)
    let services = SwapFundingServices.native(gateway:"https://api.gizu.io")
    let owner = try deriveAccountAddresses(entropy:wallet.entropy)[1], gap = FundingAtoms.subtract(total,existing)
    var candidates = [[String:Any]]()
    for row in try await services.sources(storage) where row["accountIndex"] as? Int == 1 {
      guard let chain = row["sourceChainId"] as? Int, let held = row["balanceAtoms"] as? String,
        (row["owner"] as? String)?.lowercased() == owner.lowercased(), (row["token"] as? String)?.lowercased() == (try fundingUsdc(chain)),
        row["decimals"] as? Int == 6 else { throw WalletFailure.invalid }
      let heldBack = try ledger.reservedAtoms(chainId:chain,owner:owner), free = FundingAtoms.subtract(held,heldBack)
      guard FundingAtoms.less("10000",free) else { continue }
      let budget = FundingAtoms.less(free,gap) ? free : gap
      let fee = try await services.fee(chain,owner,account,budget)
      guard try FundingAtoms.less(FundingAtoms.add(fee,"10000"),budget) else { continue }
      candidates.append(["sourceIndex":1,"sourceChainId":chain,"token":try fundingUsdc(chain),"decimals":6,"address":owner,
        "balanceAtoms":held,"reservedAtoms":heldBack,"fundingFeeAtoms":fee,"executionReserveAtoms":"10000"])
    }
    let allocation = try EarnFlowHost.object(planPublicSourceAllocation(registry:wallet.roleRegistry,requestedBudgetAtoms:gap,
      sourcesJson:String(decoding:JSONSerialization.data(withJSONObject:candidates),as:UTF8.self)))
    guard let legs = allocation["legs"] as? [[String:Any]], (1...4).contains(legs.count) else { throw WalletFailure.invalid }
    var rows = [[String:Any]](), expires = UInt64.max
    let parent = try rpcText(saved,"depositJourneyId")
    for leg in legs {
      guard let chain = leg["sourceChainId"] as? Int else { throw WalletFailure.invalid }
      var row: [String:Any] = ["operationId":"fund_" + String(try earnContractCodeHash(code:"0x"+Data((parent+"_"+String(chain)).utf8).map{String(format:"%02x",$0)}.joined()).dropFirst(2)),
        "kind":"public","sourceChainId":chain,"accountIndex":1,"address":owner,"token":try fundingUsdc(chain),"budgetAtoms":try rpcText(leg,"budgetAtoms"),
        "amountAtoms":try rpcText(leg,"amountAtoms"),"maximumFeeAtoms":try rpcText(leg,"feeAtoms"),"retainedAtoms":try rpcText(leg,"reserveAtoms")]
      let q = try await preview(api:api,vault:vault,saved:saved,wallet:wallet,account:account,source:row,maximumFeeBps:feeLimit)
      row["minimumCreditAtoms"] = q.minimum
      expires = min(expires,q.expires)
      rows.append(row)
    }
    let gross = try earnAmountSum(values:[existing] + rows.map { try rpcText($0,"minimumCreditAtoms") })
    return (rows,gross,expires)
  }
}
