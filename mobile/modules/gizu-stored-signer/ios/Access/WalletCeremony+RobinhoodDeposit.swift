import Foundation

/// One sponsored operation per confirmed private payout. Only public state leaves the journal.
@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func investRobinhood(_ walletId: String, planId: String, slot: Int) async throws -> [String: Any]
  {
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard wallet.journalId == wallet.id, !wallet.earnRecoveryRequired,
      !wallet.discoveryRecoveryRequired,
      let plan = try RobinhoodAllocation.saved(wallet), plan.id == planId
    else { throw WalletFailure.invalid }
    let journal = EarnFlowJournal(store: store, record: wallet)
    guard var row = try journal.privateFunding(forCycle: plan.cycle), row.complete,
      row.id == planId,
      row.budget == plan.budget, row.distribution == plan.weights
    else { throw WalletFailure.invalid }
    func finish() throws -> [String: Any] {
      try checkAuthorization()
      try store.finishRobinhoodAllocation(wallet, plan: plan)
      var result = row.snapshot()
      result["invested"] = true
      return result
    }
    if row.depositSlot == row.legs.count { return try finish() }
    guard row.depositSlot == slot, row.legs.indices.contains(slot) else { return row.snapshot() }
    let owners = try deriveEarnDistributionAddresses(
      entropy: wallet.entropy, chainId: 4663, cycleIndex: UInt32(plan.cycle),
      count: UInt32(plan.weights.count))
    let owner = owners[slot]
    let operation = "\(planId)_vault_\(slot)"
    let token = SwapChain.robinhood.payoutToken
    guard let credit = row.legs[slot].receipt?.receivedAtoms, let quote = row.legs[slot].quote,
      try rpcText(CashoutJSON.object(quote), "destinationRecipient").lowercased()
        == owner.lowercased()
    else { throw WalletFailure.invalid }
    let api = ConfidentialBalance()
    let rpc = EarnSourceRPC(chain: 4663, rpc: EarnVaultRPC(network: .robinhood))
    var saved = row
    var deposit = row.deposits?[slot] ?? .init()
    if deposit.reverted == true { return row.snapshot() }
    func current() throws {
      try checkAuthorization()
      let latest = try flowWallet(walletId)
      defer { latest.close() }
      try require(
        latest.journalId == wallet.id && !latest.earnRecoveryRequired
          && !latest.discoveryRecoveryRequired)
      try require(
        try RobinhoodAllocation.saved(latest) == plan
          && journal.privateFunding(forCycle: plan.cycle) == saved)
    }
    func save() throws {
      try current()
      var steps =
        saved.deposits ?? Array(repeating: LegacyPrivateFunding.Deposit(), count: owners.count)
      steps[slot] = deposit
      row.deposits = steps
      try journal.savePrivateFunding(row, replacing: saved)
      saved = row
    }
    func approve(_ title: String, _ text: String, _ hash: String) async throws {
      try current()
      let screen = try await presentWalletUI()
      try await screen.confirm(title, text, action: "Approve with passkey")
      _ = try await authorize(wallet.credential, walletId: walletId, purpose: "earn-hood:" + hash)
      try current()
    }
    if deposit.signed == nil {
      let terms = try await api.robinhoodDepositPlan(owner: owner, operationId: operation)
      let now = Int64(Date().timeIntervalSince1970 * 1000)
      guard terms["chainId"] as? Int == 4663, terms["profileId"] as? String == "robinhood-usdg",
        terms["readOnly"] as? Bool == true, terms["executionAvailable"] as? Bool == false,
        terms["paymasterDataStatus"] as? String == "stub",
        terms["operationId"] as? String == operation, terms["revision"] as? Int == 1,
        let start = terms["startingBalances"] as? [String: Any],
        let raw = terms["operation"] as? [String: Any],
        let quoted = terms["quotedAtMs"] as? Int64, let expires = terms["expiresAtMs"] as? Int64,
        (now - 60000...now + 5000).contains(quoted), expires > now, expires <= quoted + 60000,
        try rpcText(terms, "owner").lowercased() == owner.lowercased(),
        try rpcText(terms, "token").lowercased() == token,
        try rpcText(terms, "vault").lowercased() == EarnValues.robinhoodVault,
        try rpcText(terms, "router").lowercased() == EarnValues.robinhoodRouter,
        try rpcText(terms, "paymaster").lowercased() == EarnSourceRPC.paymaster,
        try rpcText(terms, "entryPoint").lowercased() == EarnSourceRPC.entryPoint,
        start["usdg"] as? String == credit,
        ["shares", "nativeEth", "wrappedNative"].allSatisfy({ start[$0] as? String == "0" }),
        let deadline = UInt64(try rpcText(terms, "deadline"))
      else { throw WalletFailure.invalid }
      let anchor: [String: Any] = [
        "number": try EarnSourceRPC.quantity(rpcText(terms, "referenceBlockNumber")),
        "hash": try EarnValues.hash(rpcText(terms, "referenceBlockHash")),
      ]
      try await rpc.checkBlock(anchor)
      let amount = try EarnFlowWithdrawal.positive(rpcText(terms, "depositAmount"))
      let fee = try EarnFlowWithdrawal.positive(rpcText(terms, "depositFeeBudget"))
      let reserve = try EarnFlowWithdrawal.positive(rpcText(terms, "withdrawalReserve"))
      try require(try earnAmountSum(values: [amount, fee, reserve]) == credit)
      let feeRules = try EarnValues.object(terms["fees"] as Any)
      try require(
        feeRules["priceHeadroomBps"] as? Int == 1000
          && feeRules["operationBudgetHeadroomBps"] as? Int == 500
          && feeRules["withdrawalReserveMultiplierBps"] as? Int == 26000)
      func roundedCap(_ key: String, _ multiplier: String) throws -> String {
        let scaled = try earnAmountSum(values: [
          earnAmountProduct(left: rpcText(terms, key), right: multiplier), "99",
        ])
        return scaled.count <= 2 ? "0" : String(scaled.dropLast(2))
      }
      try require(
        try fee == roundedCap("depositQuoteCap", "105")
          && reserve == roundedCap("withdrawalQuoteCap", "260"))
      let prop: [String: Any] = [
        "kind": "hoodDeposit", "operationId": operation, "revision": 1, "profileChainId": 4663,
        "chainId": 4663,
        "cycleIndex": plan.cycle, "investmentSlot": slot, "expectedFrom": owner, "token": token,
        "router": EarnValues.robinhoodRouter, "vault": EarnValues.robinhoodVault,
        "amountAtoms": amount, "budgetAtoms": credit, "maximumTokenFeeAtoms": fee,
        "withdrawalReserveAtoms": reserve,
        "nonce": try rpcText(raw, "nonce"), "deadline": deadline, "slippageBps": 10,
      ]
      let proposal = try EarnFlowHost.encode(prop)
      func state() async throws -> NativeSponsoredState {
        try current()
        try require(Int64(Date().timeIntervalSince1970 * 1000) < expires)
        let s = try await rpc.state(owner: owner, recipient: owner, robinhoodDeposit: amount)
        try require(s.tokenBalanceAtoms == credit && s.shares == "0")
        return s
      }
      let initial = try await state()
      var auth = try deposit.authorization.map(NativeSignedEarnAuthorization.restore)
      if auth == nil && initial.senderCode == "0x" {
        let d = try EarnDelegationOperation(
          proposal: EarnFlowHost.encode([
            "kind": "authorizeHood7702", "operationId": operation,
            "revision": 1, "chainId": 4663, "expectedFrom": owner,
            "nonce": initial.transactionNonce, "deadline": deadline,
            "cycleIndex": plan.cycle, "investmentSlot": slot,
          ]), entropy: wallet.entropy)
        defer { d.invalidate() }
        let review = try d.prepare(revision: 1, current: initial)
        let hash = try d.reviewHash()
        try await approve("Authorize Robinhood investment wallet", review, hash)
        try d.approve(revision: 1, reviewHash: hash)
        let a = try await d.sign(revision: 1, current: state())
        deposit.authorization = try a.stored()
        try save()
        auth = a
      }
      var op: [String: Any] = ["signature": "0x"]
      for key in [
        "sender", "nonce", "callData", "callGasLimit", "verificationGasLimit", "preVerificationGas",
        "paymasterVerificationGasLimit",
        "paymasterPostOpGasLimit", "maxFeePerGas", "maxPriorityFeePerGas", "paymaster",
        "paymasterData",
      ] { op[key] = try rpcText(raw, key) }
      for key in ["factory", "factoryData"] { op[key] = raw[key] }
      let stub = try SponsoredEarnOperation(proposal: proposal, entropy: wallet.entropy)
      defer { stub.invalidate() }
      _ = try await stub.prepare(
        revision: 1, userOperation: EarnFlowHost.encode(op), current: state(), quote: nil,
        authorization: auth)
      op["eip7702Auth"] = auth?.rpcFields
      try current()
      try await journal.checkpointSignedActivity(authority: current)
      let pm = try EarnValues.object(
        await api.sourceRelay(
          chain: 4663, method: "pm_getPaymasterData",
          params: [op, EarnSourceRPC.entryPoint, "0x1237", ["token": token]]))
      let fields = [
        "paymaster", "paymasterData", "paymasterVerificationGasLimit", "paymasterPostOpGasLimit",
      ]
      try require(
        try Set(pm.keys).isSubset(of: Set(fields + ["isFinal"]))
          && (pm["isFinal"] == nil || pm["isFinal"] as? Bool == true)
          && rpcText(pm, "paymaster").lowercased() == EarnSourceRPC.paymaster)
      op.removeValue(forKey: "eip7702Auth")
      for key in fields { op[key] = try rpcText(pm, key) }
      let core = try SponsoredEarnOperation(proposal: proposal, entropy: wallet.entropy)
      defer { core.invalidate() }
      let review = try await core.prepare(
        revision: 1, userOperation: EarnFlowHost.encode(op), current: state(), quote: nil,
        authorization: auth)
      let hash = try core.reviewHash()
      try await approve("Invest " + cashoutUSDC(amount) + " USDG", review, hash)
      try core.approve(revision: 1, reviewHash: hash)
      let signed = try await core.sign(revision: 1, current: state())
      try require(
        signed.operationId == operation && signed.reviewHash == hash && signed.revision == 1)
      deposit.proposal = proposal
      deposit.hash = signed.userOperationHash
      deposit.signed = signed.rpcUserOperation
      try save()
    }
    guard let stored = deposit.signed, let hash = deposit.hash, let proposal = deposit.proposal
    else { throw WalletFailure.invalid }
    let signed = try EarnFlowHost.object(stored)
    let prop = try EarnFlowHost.object(proposal)
    let nonce = try rpcText(prop, "nonce")
    try require(try earnQuantityValue(value: await rpc.rpc.text("eth_chainId", [])) == "4663")
    if let origin = try await rpc.userOperationOrigin(
      signed: signed, hash: hash, owner: owner, nonce: nonce, api: api)
    {
      var effectsProposal = prop
      effectsProposal["recipient"] = EarnValues.robinhoodRouter
      let effects = try EarnSourceRPC.effects(
        logs: origin.logs, hash: hash, proposal: effectsProposal, reported: origin.report,
        paymasterData: rpcText(signed, "paymasterData"), sourceTransfer: false)
      if effects.success {
        let pin = try EarnValues.pinned(origin.block)
        let code = try await rpc.rpc.text("eth_getCode", [owner, pin]).lowercased()
        try require(code == "0xef0100" + EarnSourceRPC.implementation.dropFirst(2))
        deposit.shares = try robinhoodDepositShares(
          origin.logs, owner: owner, amount: rpcText(prop, "amountAtoms"))
      } else {
        deposit.reverted = true
      }
      try await rpc.checkBlock(["hash": origin.block, "number": origin.height])
      deposit.tx = origin.tx
      try save()
    } else if try await api.sourceRelay(
      chain: 4663, method: "eth_getUserOperationByHash", params: [hash]) is NSNull
    {
      let state = try await rpc.state(
        owner: owner, recipient: owner, robinhoodDeposit: rpcText(prop, "amountAtoms"))
      if try earnQuantityValue(value: state.entryPointNonce) == earnQuantityValue(value: nonce),
        let deadline = prop["deadline"] as? UInt64, deadline > UInt64(Date().timeIntervalSince1970)
      {
        try current()
        try await journal.checkpointSignedActivity(authority: current)
        try current()
        let ack = try await api.sourceRelay(
          chain: 4663, method: "eth_sendUserOperation", params: [signed, EarnSourceRPC.entryPoint])
        try require((ack as? String)?.lowercased() == hash.lowercased())
      }
    }
    return try row.depositSlot == row.legs.count ? finish() : row.snapshot()
  }
}

internal func robinhoodDepositShares(_ logs: [[String: Any]], owner: String, amount: String) throws
  -> String
{
  func event(_ contract: String, _ signature: String, _ from: String, _ to: String, _ count: Int)
    throws -> [String]
  {
    let topics = try [
      EarnSourceRPC.topic(signature), "0x" + EarnValues.addressWord(from),
      "0x" + EarnValues.addressWord(to),
    ]
    let matches = logs.filter {
      ($0["address"] as? String)?.lowercased() == contract
        && ($0["topics"] as? [String])?.map { $0.lowercased() } == topics
    }
    guard matches.count == 1, matches[0]["removed"] as? Bool != true,
      let data = matches[0]["data"] as? String,
      data.hasPrefix("0x"), data.count == 2 + 64 * count
    else { throw WalletFailure.invalid }
    return try (0..<count).map {
      try decodePortfolioBalance(value: "0x" + data.dropFirst(2 + 64 * $0).prefix(64))
    }
  }
  let router = EarnValues.robinhoodRouter
  let spent = try event(
    SwapChain.robinhood.payoutToken, "Transfer(address,address,uint256)", owner, router, 1)
  let minted = try event(
    EarnValues.robinhoodVault, "Deposit(address,address,uint256,uint256)", router, owner, 2)
  try require(spent[0] == amount && minted[0] == amount && minted[1] != "0")
  return minted[1]
}
