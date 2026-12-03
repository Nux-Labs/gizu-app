import CryptoKit
import Foundation

/// Native review builder for shared private balance and investment EOAs that already hold gas.
/// A release registers an instance only with independently qualified runtime, fees and an exit quote provider.
@MainActor internal final class EarnGuardedPrivatePolicy: EarnWithdrawalPolicy {
  let policyId, family: String
  let chainId: Int
  let actions: Set<String>
  let runtime: EarnVaultRuntimePolicy
  typealias ExitQuote = ([String: Any], String, String?, Int?, String?, String?) async throws -> EarnWithdrawalQuote
  private let exitQuote: ExitQuote?
  private let reserveAtoms: String

  init(policyId: String, chain: Int, actions: Set<String>, runtime: EarnVaultRuntimePolicy, withdrawalReserveAtoms: String,
    family: String = "erc4626", exitQuote: ExitQuote? = nil) throws {
    self.policyId = policyId
    try require(["erc4626","morpho-v1","morpho-v2"].contains(family))
    self.family = family
    chainId = chain
    self.actions = actions
    self.runtime = runtime
    self.exitQuote = exitQuote
    reserveAtoms = try EarnFlowWithdrawal.positive(withdrawalReserveAtoms)
    if let base = runtime.baseSponsor {
      try require(chain == 8453 && runtime.gasSymbol == "USDC" && runtime.gasDecimals == 6 && !runtime.existingNativeGasOnly)
      _ = try base.runtime()
      if try runtime.token != base.gasToken {
        guard let g = runtime.gasPayout else { throw WalletFailure.invalid }
        try require(try g.chain == chain && g.kind == "erc20" && g.address == base.gasToken && g.symbol == "USDC" && g.decimals == 6)
        _ = try g.reserve()
      } else { try require(runtime.gasPayout == nil && runtime.tokenDecimals == 6) }
    } else {
      try require(chain != 8453 && (runtime.existingNativeGasOnly || runtime.gasPayout != nil))
      if let gas = runtime.gasPayout {
        try require(gas.chain == chain && gas.kind == "native" && gas.decimals == runtime.gasDecimals && gas.symbol == runtime.gasSymbol)
        _ = try gas.reserve()
      }
    }
    try require(runtime.guardedGas != nil && runtime.privatePayoutAsset != nil && runtime.privatePayoutFeeBps != nil)
  }

  func verifyReadiness(descriptor: [String: Any]) async throws {
    guard descriptor["family"] as? String == family, descriptor["chainId"] as? Int == chainId,
      descriptor["executionPolicyId"] as? String == policyId, let asset = descriptor["asset"] as? [String: Any],
      let pin = runtime.privatePayoutAsset, asset["assetId"] as? String == pin.assetId, asset["symbol"] as? String == pin.symbol,
      asset["decimals"] as? Int == runtime.tokenDecimals, (asset["address"] as? String)?.lowercased() == runtime.token
    else { throw EarnFlowFailure.unsupportedExecutor }
  }

  func quoteWithdrawal(position: [String: Any], amount: String) async throws -> EarnWithdrawalQuote {
    if let exitQuote { return try await exitQuote(position, amount, nil, nil, nil, nil) }
    return try await nativeExitQuote(position:position,amount:amount,prior:0,proceeds:nil)
  }

  func renewWithdrawal(position: [String: Any], childId: String, priorRevision: Int, canonicalProceeds: String?,
    exitHash: String?) async throws -> EarnWithdrawalQuote {
    if let exitQuote { return try await exitQuote(position, rpcText(position,"amountAtoms"), childId, priorRevision, canonicalProceeds, exitHash) }
    return try await nativeExitQuote(position:position,amount:rpcText(position,"amountAtoms"),prior:priorRevision,proceeds:canonicalProceeds,returnChild:childId,exitHash:exitHash)
  }

  private func nativeExitQuote(position p: [String:Any], amount: String, prior: Int, proceeds: String?, returnChild: String? = nil, exitHash: String? = nil) async throws -> EarnWithdrawalQuote {
    guard let gas = runtime.guardedGas, let feeLimit = runtime.privatePayoutFeeBps, let route = runtime.privateReturnFeeRoute,
      let cycle = p["cycleIndex"] as? Int, let slot = p["investmentSlot"] as? Int, let ref = p["vault"] as? [String:Any],
      ["withdraw","redeem"].contains(p["withdrawalAction"] as? String ?? "") else { throw WalletFailure.invalid }
    let storage = try WalletStorage(files:ProtectedFiles()), wallet = try storage.load()
    defer { wallet.close() }
    let intent = try rpcText(p,"intentId"), owner = try rpcText(p,"recipient"), privateC = try rpcText(p,"privateRecipient")
    guard wallet.journalId == p["walletGeneration"] as? String,
      let rows = try JSONSerialization.jsonObject(with:Data(wallet.earnCycles.utf8)) as? [[String:Any]],
      let historical = rows.first(where:{ $0["intentId"] as? String == intent && $0["cycleIndex"] as? Int == cycle }),
      let d = historical["descriptor"] as? [String:Any], let original = historical["vaultRef"] as? [String:Any],
      NSDictionary(dictionary:original).isEqual(to:ref) else { throw WalletFailure.invalid }
    let journal = EarnFlowJournal(store:storage,record:wallet)
    let deposit = try journal.get(rpcText(historical,"depositJourneyId"))
    let journey: String
    if let id = p["withdrawalJourneyId"] as? String { journey = id }
    else if let returnChild, proceeds != nil {
      let matches = try journal.activeRows().filter { $0.withdrawalRequest != nil && $0.children.contains(where:{$0.childId == returnChild}) }
      guard matches.count == 1, let withdrawal = matches.first else { throw WalletFailure.invalid }
      journey = withdrawal.id
    } else { journey = deposit.id }
    let shares, minimum, cap: String
    if proceeds != nil {
      shares = try rpcText(p,"selectedSharesAtoms")
      minimum = try rpcText(p,"minimumAssetsAtoms")
      cap = try rpcText(p,"maximumGasFeeAtoms")
    } else {
      let reader = try EarnGuardedVaultRPC(rpc:EarnVaultRPC(network:EarnVaultRuntimeVerifier.network(chainId)))
      let redeem = p["withdrawalAction"] as? String == "redeem"
      let fixed = p["selectedSharesAtoms"] as? String
      let units = redeem ? try fixed ?? rpcText(p,"capacitySharesAtoms") : amount
      let state = try await reader.state(descriptor:d,owner:owner,runtime:runtime,action:redeem ? "redeem" : "withdraw",amountAtoms:units)
      if redeem {
        shares = units
        minimum = amount
        try require(try EarnValues.atLeast(state.previewAtoms,minimum))
      } else {
        let full = try amount == rpcText(p,"assetsAtoms")
        shares = try fixed ?? (full ? rpcText(p,"capacitySharesAtoms") : state.previewAtoms)
        try require(try EarnValues.atLeast(shares,state.previewAtoms))
        minimum = amount
      }
      let tip = try earnQuantityValue(value:await reader.rpc.text("eth_maxPriorityFeePerGas",[]))
      let fee = try earnQuantityValue(value:await reader.rpc.text("eth_gasPrice",[]))
      let minimumRate = try earnAmountSum(values:[state.baseFeeWei,tip])
      let rate = FundingAtoms.less(fee,minimumRate) ? minimumRate : fee
      let limits = try earnAmountSum(values:[String(gas.vaultGas),String(gas.approvalGas),gas.zeroReset ? String(gas.approvalGas) : "0","100000"])
      if let base = runtime.baseSponsor {
        cap = try earnAmountSum(values:[base.maximumFeeAtoms,base.maximumFeeAtoms])
        let balance = try await EarnSourceRPC(chain:8453,rpc:reader.rpc).state(owner:owner,recipient:owner,reviewed:state)
        try require(try EarnValues.atLeast(balance.tokenBalanceAtoms,runtime.token == base.gasToken ? base.maximumFeeAtoms : cap))
      } else {
        cap = try EarnGuardedFees.reviewedBudget(gasUnits:limits,rate:rate)
        try require(try EarnValues.atLeast(state.nativeBalanceWei,cap))
      }
    }
    var gasFromProceeds = "0", returnGasFee: String?
    if let base = runtime.baseSponsor {
      var spent = "0"
      if proceeds != nil {
        let withdrawal = try journal.get(journey)
        guard let returnChild, let exitHash, let index = withdrawal.children.firstIndex(where:{$0.childId == returnChild}),
          index % 3 == 1 else { throw WalletFailure.invalid }
        let exit = withdrawal.children[index-1].childId
        let evidence = try journal.verifiedEvidence(withdrawal,childId:exit)
        try require(try rpcText(evidence,"transactionHash") == exitHash && withdrawal.canonicalHashes?[exit] == exitHash &&
          rpcText(evidence,"gasToken") == base.gasToken && rpcText(evidence,"userOperationHash") == withdrawal.userOperationHashes?[exit])
        spent = try rpcText(evidence,"actualGasFeeTokenAtoms")
      }
      let returnLimit = try base.returnLimit(total:cap,exitFee:spent,reviewed:p["maximumReturnGasFeeAtoms"] as? String)
      returnGasFee = returnLimit
      if try runtime.token.lowercased() == base.gasToken { gasFromProceeds = returnLimit }
    }
    let input = try EarnFlowWithdrawal.positive(FundingAtoms.subtract(proceeds ?? minimum,gasFromProceeds)), rev = prior + 1
    let operation = "preview_" + SHA256.hash(data:Data("\(journey):\(cycle):\(slot)".utf8)).map { String(format:"%02x",$0) }.joined()
    var request: [String:Any] = ["earnContractVersion":3,"vault":ref,"operationId":operation,"revision":rev,"walletGeneration":wallet.journalId,
      "intentId":intent,"journeyId":journey,"cycleIndex":cycle,"investmentSlot":slot,"owner":owner,"confidentialAccount":privateC,
      "maxProviderFeeBps":feeLimit,"assetsAtoms":input]
    request["sealedRegistryJson"] = deposit.registry
    let q = try await ConfidentialBalance().vaultReturnPreview(request)
    for (key,value) in request where key != "sealedRegistryJson" {
      guard let a = value as? NSObject, let b = q[key] as? NSObject, a.isEqual(b) else { throw WalletFailure.invalid }
    }
    guard q["kind"] as? String == "preview", q["executionAvailable"] as? Bool == false, q["readOnly"] as? Bool == true,
      q["profileChainId"] as? Int == chainId, q["inputAssetId"] as? String == p["originAsset"] as? String,
      q["inputDecimals"] as? Int == runtime.tokenDecimals, q["outputAssetId"] as? String == ConfidentialBalance.assetId,
      q["outputDecimals"] as? Int == 6, q["amountAtoms"] as? String == input, let proof = q["feePolicy"] as? [String:Any],
      proof["route"] as? String == route, proof["integratorFeeBps"] as? Int == 0, proof["applicationFeeAtoms"] as? String == "0",
      let feeBps = proof["totalBps"] as? Int, (0...feeLimit).contains(feeBps), let expiry = q["expiresAtMs"] as? Int64,
      let started = q["quotedAtMs"] as? Int64, started < expiry, expiry-started <= 60000, expiry > Int64(Date().timeIntervalSince1970*1000)
    else { throw WalletFailure.invalid }
    _ = try EarnValues.hash(rpcText(q,"referenceHash"))
    let credit = try EarnFlowWithdrawal.positive(rpcText(q,"minimumOutputAtoms"))
    try require(try EarnValues.atLeast(rpcText(q,"estimatedOutputAtoms"),credit))
    return try EarnWithdrawalQuote(shares:shares,minimumAssets:minimum,maximumAssetFee:"0",maximumGasFee:cap,minimumPrivateCredit:credit,
      expiresAtMs:expiry,conversion:EarnReturnConversion(originAsset:rpcText(p,"originAsset"),inputAtoms:input,outputAsset:ConfidentialBalance.assetId,
        minimumOutputAtoms:credit,privateRecipient:privateC,revision:rev,maximumProviderFeeBps:feeBps),maximumGasFromProceedsAtoms:gasFromProceeds,maximumReturnGasFeeAtoms:returnGasFee)
  }

  private func payoutPreview(api: ConfidentialBalance, vault: [String:Any], generation: String, intent: String, id: String,
    cycle: Int, slot: Int, owner: String, account: String, feeLimit: Int, distribution: [String:Any], gross: String,
    sourceId: String, input: String, split: [String:Any]? = nil) async throws -> (minimum:String, estimate:String, fee:Int, expires:UInt64) {
    let leg = "invest:\(slot)", gas = split?["purpose"] as? String == "gas-reserve"
    let payoutId = "\(sourceId)_\(slot)" + (split == nil ? "" : gas ? "_gas" : "_underlying")
    var request: [String:Any] = ["earnContractVersion":3,"vault":vault,"operationId":payoutId,"revision":1,
        "walletGeneration":generation,"intentId":intent,"journeyId":id,"cycleIndex":cycle,
        "investmentSlot":slot,"owner":owner,"confidentialAccount":account,"maxProviderFeeBps":feeLimit,
        "distribution":distribution,"leg":leg,"grossUsdcAtoms":gross,"splitOffsetAtoms":"0"]
      request["suballocation"] = split
      let quote = try await api.vaultPayoutPreview(request)
      for (key,value) in request {
        guard let expected = value as? NSObject, let actual = quote[key] as? NSObject, expected.isEqual(actual) else { throw WalletFailure.invalid }
      }
      guard quote["profileChainId"] as? Int == chainId, quote["readOnly"] as? Bool == true, quote["executionAvailable"] as? Bool == false,
        quote["kind"] as? String == "preview", quote["inputAssetId"] as? String == ConfidentialBalance.assetId, quote["inputDecimals"] as? Int == 6,
        quote["outputAssetId"] as? String == (gas ? runtime.gasPayout?.assetId : runtime.privatePayoutAsset?.assetId), quote["outputDecimals"] as? Int == (gas ? runtime.gasPayout?.decimals : runtime.tokenDecimals),
        quote["amountAtoms"] as? String == input, let feeProof = quote["feePolicy"] as? [String:Any],
        feeProof["route"] as? String == (gas ? runtime.gasPayout?.feeRoute : runtime.privatePayoutAsset?.feeRoute), let fee = feeProof["totalBps"] as? Int,
        (0...feeLimit).contains(fee), feeProof["integratorFeeBps"] as? Int == 0, feeProof["applicationFeeAtoms"] as? String == "0",
        let limit = quote["expiresAtMs"] as? UInt64, let start = quote["quotedAtMs"] as? UInt64, limit > start, limit - start <= 60000
      else { throw WalletFailure.invalid }
      _ = try EarnValues.hash(rpcText(quote,"referenceHash"))
      let minimum = try EarnFlowWithdrawal.positive(rpcText(quote,"minimumOutputAtoms"))
      let estimate = try EarnFlowWithdrawal.positive(rpcText(quote,"estimatedOutputAtoms"))
      try require(try EarnValues.atLeast(estimate, minimum))
    return (minimum,estimate,fee,limit)
  }

  func prepare(record: WalletRecord, reservation: String) async throws -> EarnFlowPlan {
    let saved = try EarnFlowHost.object(reservation)
    guard let cycle = saved["cycleIndex"] as? Int, saved["chainId"] as? Int == chainId,
      saved["walletGeneration"] as? String == record.journalId,
      let vault = saved["vaultRef"] as? [String: Any], let descriptor = saved["descriptor"] as? [String: Any],
      let distribution = saved["distribution"] as? [String: Any], let weights = distribution["weightsBps"] as? [Int],
      let decimals = descriptor["shareDecimals"] as? Int, let feeLimit = runtime.privatePayoutFeeBps, let gas = runtime.guardedGas
    else { throw WalletFailure.invalid }
    try await verifyReadiness(descriptor: descriptor)
    let budget = try EarnFlowWithdrawal.positive(rpcText(saved,"distributionBudgetAtoms"))
    let id = try rpcText(saved,"depositJourneyId")
    let sourceId = "private_" + SHA256.hash(data: Data(id.utf8)).map { String(format:"%02x",$0) }.joined()

    let owners = try deriveEarnDistributionAddresses(entropy: record.entropy, chainId: UInt64(chainId), cycleIndex: UInt32(cycle), count: UInt32(weights.count))
    let account = try deriveAccountAddresses(entropy: record.entropy)[2]
    let api = ConfidentialBalance()
    let reader = try EarnGuardedVaultRPC(rpc: EarnVaultRPC(network: EarnVaultRuntimeVerifier.network(chainId)))
    let quoted = reader.now()
    func authenticate() async throws -> EarnReadAuthentication {
      let salt = try await api.salt()
      let started = reader.now()
      return try authenticateSwapRead(entropy: record.entropy, salt: salt, random: randomBytes(7), startedMs: started, nowMs: reader.now())
    }
    let balance = try await api.read(authenticate(), address: account)
    let available = try FundingAtoms.validate(rpcText(balance,"available"))
    let existing = FundingAtoms.less(available,budget) ? available : budget
    let funding = try await EarnSourceReview.publicSources(total:budget,existing:existing,saved:saved,vault:vault,wallet:record,
      account:account,feeLimit:feeLimit,api:api)
    let gross = funding.gross
    let amounts = try earnDistributionAllocations(distribution: EarnFlowHost.encode(distribution), creditedAtoms: gross, splitOffsetAtoms:"0")
    var expires = min(quoted + 60000,funding.expires)
    var allocations = [[String: Any]](), deposits = [[String: Any]](), investments = [[String: Any]]()
    var text = ["Invest \(gross) private USDC atoms from \(account) in \(try rpcText(descriptor,"vaultId"))."]
    if family == "morpho-v2" { text.append("Deposit capacity is indicative until the investment wallet receives its assets. The exact guarded call will be simulated before signing.") }
    for (slot,owner) in owners.enumerated() {
      var sublegs = [[String:Any]]()
      var input = amounts[slot], underlyingSplit: [String:Any]?, gasMinimum = "0"
      if let g = runtime.gasPayout {
        guard let reserve = saved["gasReserve"] as? [String:Any], try NSDictionary(dictionary:reserve).isEqual(to:g.reserve()) else { throw WalletFailure.invalid }
        let chunks = try EarnPrivatePayoutBinding.split(distribution:distribution,budget:budget,gas:g.slotGasInputUsdcAtoms,gross:gross,slot:slot)
        for (purpose,units) in chunks where units != "0" {
          let allocation = ["purpose":purpose,"distributionBudgetAtoms":budget,"slotGasInputUsdcAtoms":g.slotGasInputUsdcAtoms]
          if purpose == "vault-underlying" { input = units; underlyingSplit = allocation; continue }
          let q = try await payoutPreview(api:api,vault:vault,generation:record.journalId,intent:rpcText(saved,"intentId"),id:id,cycle:cycle,slot:slot,
            owner:owner,account:account,feeLimit:feeLimit,distribution:distribution,gross:gross,sourceId:sourceId,input:units,split:allocation)
          gasMinimum = q.minimum
          expires = min(expires,q.expires)
          sublegs.append(["recipient":owner,"inputAtoms":units,"minimumOutputAtoms":q.minimum,"estimatedOutputAtoms":q.estimate,"providerFeeBps":q.fee,"suballocation":allocation])
          text.append("Wallet \(owner) spends \(units) private USDC atoms for at least \(q.minimum) \(g.symbol) gas atoms, provider fee at most \(q.fee) basis points.")
        }
        try require(underlyingSplit != nil)
      }
      let quote = try await payoutPreview(api:api,vault:vault,generation:record.journalId,intent:rpcText(saved,"intentId"),
        id:id,cycle:cycle,slot:slot,owner:owner,account:account,feeLimit:feeLimit,distribution:distribution,gross:gross,
        sourceId:sourceId,input:input,split:underlyingSplit)
      if let underlyingSplit { sublegs.append(["recipient":owner,"inputAtoms":input,"minimumOutputAtoms":quote.minimum,"estimatedOutputAtoms":quote.estimate,"providerFeeBps":quote.fee,"suballocation":underlyingSplit]) }
      let (minimum,estimate,fee) = (quote.minimum,quote.estimate,quote.fee)
      expires = min(expires,quote.expires)
      let base = runtime.baseSponsor
      let baseAssetPays = try base != nil && runtime.token.lowercased() == fundingUsdc(8453)
      let cost = try baseAssetPays ? earnAmountSum(values:[base!.maximumFeeAtoms,reserveAtoms]) : "0"
      let depositMinimum = try EarnFlowWithdrawal.positive(FundingAtoms.subtract(minimum,cost))
      let depositEstimate = try EarnFlowWithdrawal.positive(FundingAtoms.subtract(estimate,cost))
      let plan = try await api.guardedVaultPlan(["earnContractVersion":3,"vault":vault,"operationId":"preview_\(sourceId)_\(slot)",
        "revision":1,"action":"deposit","owner":owner,"assetsAtoms":depositMinimum,"minSharesAtoms":"1","deadline":String(expires/1000)])
      let shares = try EarnFlowWithdrawal.positive(rpcText(plan,"minSharesAtoms"))
      let state = try await reader.state(descriptor: descriptor, owner: owner, runtime: runtime, action:"deposit", amountAtoms:depositMinimum)
      try require(try EarnValues.atLeast(state.previewAtoms,shares) && EarnValues.atLeast(state.depositCapacityAssets,family == "morpho-v2" ? depositMinimum : depositEstimate))
      let maximum: String
      if let base {
        maximum = base.maximumFeeAtoms
        if !baseAssetPays {
          let budget = try earnAmountSum(values:[maximum,reserveAtoms])
          let balance = try await EarnSourceRPC(chain:8453,rpc:reader.rpc).state(owner:owner,recipient:owner,reviewed:state)
          try require(try EarnValues.atLeast(earnAmountSum(values:[balance.tokenBalanceAtoms,gasMinimum]),budget))
        }
      } else {
        let tip = try earnQuantityValue(value: await reader.rpc.text("eth_maxPriorityFeePerGas",[]))
        let base = try earnAmountSum(values:[state.baseFeeWei,tip])
        let suggested = try earnQuantityValue(value: await reader.rpc.text("eth_gasPrice",[]))
        let rate = try EarnValues.atLeast(suggested,base) ? suggested : base
        let gasUnits = try earnAmountSum(values:[String(gas.vaultGas),String(gas.approvalGas),gas.zeroReset ? String(gas.approvalGas) : "0"])
        maximum = try EarnGuardedFees.reviewedBudget(gasUnits:gasUnits,rate:rate)
        try require(try EarnValues.atLeast(earnAmountSum(values:[state.nativeBalanceWei,gasMinimum]),earnAmountSum(values:[maximum,reserveAtoms])))
      }
      if sublegs.isEmpty {
        allocations.append(["recipient":owner,"inputAtoms":amounts[slot],"estimatedOutputAtoms":estimate,"minimumOutputAtoms":minimum,"providerFeeBps":fee])
      } else {
        allocations.append(try EarnPrivatePayoutBinding.publicAllocation(owner:owner,input:amounts[slot],sublegs:sublegs))
      }
      deposits.append(["slot":slot,"recipient":owner,"estimatedAssetsAtoms":depositEstimate,"minimumAssetsAtoms":depositMinimum,"minimumSharesAtoms":shares,
        "shareDecimals":decimals,"maximumFeeAtoms":maximum,"withdrawalReserveAtoms":reserveAtoms,"assetCostAtoms":cost])
      investments.append(["slot":slot,"recipient":owner,"receivedAtoms":"0","depositedAtoms":"0","sharesAtoms":"0","status":"pending"])
      text.append("Wallet \(owner) spends \(input) private USDC atoms. Minimum delivery \(minimum) underlying atoms, minimum minted shares \(shares) atoms, maximum provider fee \(fee) basis points, maximum gas \(maximum) \(runtime.gasSymbol) atoms, withdrawal reserve \(reserveAtoms) gas atoms.")
    }
    try require(expires > reader.now())
    let source: [String: Any] = ["kind":"private","operationId":sourceId,"accountIndex":-1,"address":"","budgetAtoms":gross,"amountAtoms":gross,
      "maximumFeeAtoms":"0","retainedAtoms":"0","minimumCreditAtoms":gross,"allocations":allocations]
    var aggregate: [String:Any] = ["shareDecimals":decimals]
    for key in ["estimatedAssetsAtoms","minimumAssetsAtoms","minimumSharesAtoms","maximumFeeAtoms","withdrawalReserveAtoms","assetCostAtoms"] {
      aggregate[key] = try earnAmountSum(values:deposits.map { try rpcText($0,key) })
    }
    var review: [String: Any] = ["policyVersion":policyId,"quotedAtMs":quoted,"expiresAtMs":expires,"sourceBudgetAtoms":budget,
      "sources":[source],"deposits":deposits,"deposit":aggregate]
    if let gas = runtime.gasPayout { review["gasReserve"] = try gas.reserve() }
    if let base = runtime.baseSponsor {
      review["transportKind"] = "entrypoint-v0.8"
      review["gasToken"] = try base.gasToken
      text.append("Authorize persistent Base EIP-7702 delegation of the selected investment wallets to \(EarnSourceRPC.implementation), through EntryPoint \(EarnSourceRPC.entryPoint) with Base USDC paymaster \(EarnSourceRPC.paymaster). Each operation is limited to the reviewed USDC fee and retained reserve.")
    }
    if !funding.sources.isEmpty {
      review["version"] = 2
      review["combinedSourceId"] = sourceId
      review["approvedExistingPrivateAtoms"] = existing
      review["fundedBudgetMinimumAtoms"] = gross
      review["fundingSources"] = funding.sources
      text.insert("Use \(existing) existing private USDC atoms and the following public Account 1 funding.",at:0)
      for source in funding.sources {
        if let chain = source["sourceChainId"] as? Int, [143,42161,8453].contains(chain) {
          text.append("Authorize persistent Account 1 EIP-7702 delegation on chain \(chain) to \(EarnSourceRPC.implementation), using EntryPoint \(EarnSourceRPC.entryPoint) and paymaster \(EarnSourceRPC.paymaster).")
        }
        text.append("Chain \(source["sourceChainId"] as? Int ?? 0), owner \(try rpcText(source,"address")). Send \(try rpcText(source,"amountAtoms")) USDC atoms, maximum fee \(try rpcText(source,"maximumFeeAtoms")), retain \(try rpcText(source,"retainedAtoms")), minimum private credit \(try rpcText(source,"minimumCreditAtoms")).")
      }
    }
    let snapshot: [String:Any] = ["gasAsset":["symbol":runtime.gasSymbol,"decimals":runtime.gasDecimals],"phase":"review",
      "review":review,"investments":investments,"creditedAtoms":"0","holdReceivedAtoms":"0","investReceivedAtoms":"0",
      "depositedAtoms":"0","sharesAtoms":"0","completedSteps":[]]
    let publicChildren = try funding.sources.flatMap { source -> [EarnFlowChild] in
      let op = try rpcText(source,"operationId")
      return [EarnFlowChild(childId:op,engine:"source-funding"),EarnFlowChild(childId:op+"_credit",engine:"private-credit")]
    }
    let children = publicChildren + [EarnFlowChild(childId:"\(id)_payout",engine:"private-payout"),EarnFlowChild(childId:"\(id)_gas",engine:"gas-bootstrap")] +
      owners.indices.map { EarnFlowChild(childId:"\(id)_deposit_\($0)",engine:"vault-deposit") } +
      [EarnFlowChild(childId:"\(id)_shares",engine:"verify-shares")]
    return try EarnFlowPlan(review:text.joined(separator:"\n"),snapshot:EarnFlowHost.encode(snapshot),children:children)
  }

  func execute(_ child: EarnFlowChild, row: EarnFlowRecord, checkAuthorization: @MainActor () throws -> Void) async throws -> EarnFlowObservation {
    // All supported stages dispatch through the concrete native host and encrypted per-child records.
    throw EarnFlowFailure.unsupportedExecutor
  }

  func reconcile(_ child: EarnFlowChild, row: EarnFlowRecord) async throws -> EarnFlowObservation {
    throw EarnFlowFailure.unsupportedExecutor
  }
}

extension EarnGuardedPrivatePolicy {
  /// Reprice remaining calls against their already reviewed caps. Signed children and their reservations stay immutable.
  func refreshRemaining(_ row: EarnFlowRecord, wallet: WalletRecord, flow: EarnFlowJournal) async throws -> (snapshot: String, review: String) {
    guard let binding = try EarnPrivatePayoutBinding(row: row, policy: self, wallet: wallet) else { throw WalletFailure.invalid }
    var snapshot = try EarnFlowHost.object(row.snapshot), review = binding.review
    guard let deposits = review["deposits"] as? [[String:Any]], let received = snapshot["investments"] as? [[String:Any]],
      received.count == deposits.count, deposits.count == binding.amounts.count else { throw WalletFailure.invalid }
    let api = ConfidentialBalance()
    let reader = try EarnGuardedVaultRPC(rpc: EarnVaultRPC(network: EarnVaultRuntimeVerifier.network(chainId)))
    let started = reader.now()
    var expires = started + 60000
    let legs = try flow.payout(row)
    var summary = ["Continue the fixed investment wallets of \(try rpcText(binding.descriptor,"vaultId"))."]
    if runtime.baseSponsor != nil {
      summary.append("Authorize persistent Base EIP-7702 delegation of the remaining investment wallets to \(EarnSourceRPC.implementation) through EntryPoint \(EarnSourceRPC.entryPoint). Fees are bounded in Base USDC atoms.")
    }
    if let funding = review["fundingSources"] as? [[String:Any]] {
      for source in funding {
        let id = try rpcText(source,"operationId")
        if let record = try flow.source(row,operationId:id), record.signed != nil {
          summary.append("Source \(id) already has signed bytes. Reconcile those bytes under the originally authorized limits.")
        } else {
          if let chain = source["sourceChainId"] as? Int, [143,42161,8453].contains(chain) {
            summary.append("Authorize persistent Account 1 EIP-7702 delegation on chain \(chain) to \(EarnSourceRPC.implementation) through EntryPoint \(EarnSourceRPC.entryPoint).")
          }
          let dry = try await EarnSourceReview.preview(api:api,vault:binding.vault,saved:binding.saved,wallet:wallet,account:binding.privateAccount,
            source:source,maximumFeeBps:binding.feeCap)
          try require(try EarnValues.atLeast(dry.minimum,rpcText(source,"minimumCreditAtoms")))
          expires = min(expires,dry.expires)
          summary.append("Chain \(source["sourceChainId"] as? Int ?? 0) Account 1 sends \(try rpcText(source,"amountAtoms")) USDC atoms. Maximum fee \(try rpcText(source,"maximumFeeAtoms")), minimum private credit \(try rpcText(source,"minimumCreditAtoms")).")
        }
      }
    }
    for slot in binding.amounts.indices {
      if received[slot]["status"] as? String == "invested" { continue }
      let owner = binding.recipients[slot]
      for (index,member) in binding.members.enumerated() where member.slot == slot {
        let asset = member.purpose == "gas-reserve" ? runtime.gasPayout?.symbol ?? runtime.gasSymbol : "underlying"
        if legs.indices.contains(index), legs[index].signed != nil {
          summary.append("Wallet \(owner) already has a signed private payout of \(member.input) USDC atoms for \(asset).")
        } else {
          let fresh = try await payoutPreview(api:api,vault:binding.vault,generation:wallet.journalId,intent:rpcText(binding.saved,"intentId"),
            id:row.id,cycle:binding.cycle,slot:slot,owner:owner,account:binding.privateAccount,feeLimit:member.fee,
            distribution:binding.distribution,gross:binding.gross,sourceId:binding.operation,input:member.input,split:member.split)
          try require(try EarnValues.atLeast(fresh.minimum,member.minimum))
          expires = min(expires,fresh.expires)
          summary.append("Wallet \(owner) has a remaining private payout of \(member.input) USDC atoms, minimum delivery \(member.minimum) \(asset) atoms.")
        }
      }
      let assets = try rpcText(deposits[slot],"minimumAssetsAtoms"), shares = try rpcText(deposits[slot],"minimumSharesAtoms")
      let state = try await reader.state(descriptor:binding.descriptor,owner:owner,runtime:runtime,action:"deposit",amountAtoms:assets)
      try require(try EarnValues.atLeast(state.previewAtoms,shares) && EarnValues.atLeast(state.depositCapacityAssets,assets))
      summary.append("Minimum deposit \(assets) asset atoms and \(shares) share atoms. Maximum deposit gas \(try rpcText(deposits[slot],"maximumFeeAtoms")) and withdrawal reserve \(try rpcText(deposits[slot],"withdrawalReserveAtoms")) \(runtime.gasSymbol) atoms.")
    }
    try require(expires > reader.now())
    review["quotedAtMs"] = started
    review["expiresAtMs"] = expires
    snapshot["review"] = review
    return try (EarnFlowHost.encode(snapshot),summary.joined(separator:"\n"))
  }
}
