import Foundation

func storedEarnIntentIdentity(walletId: String, profile: String, cycleIndex: Int) -> (version: String, id: String) {
  if cycleIndex == 0 { return ("gizu-earn-v1", "earn-v1:\(walletId.lowercased()):\(profile)") }
  return ("gizu-earn-v2", "earn-v2:\(walletId.lowercased()):\(profile):\(cycleIndex)")
}

func storedEarnConfidentialAddress(_ record: WalletRecord) throws -> String {
  guard let data = record.earnCycles.data(using: .utf8),
    let cycles = try JSONSerialization.jsonObject(with: data) as? [[String: Any]]
  else { throw WalletFailure.invalid }
  let cycle = cycles.first { ($0["cycleIndex"] as? Int) == record.earnCycleIndex }
  if cycle?["privateAccount"] as? String == "shared" {
    return try deriveAccountAddresses(entropy: record.entropy)[2]
  }
  return try deriveEarnCycleConfidentialAddress(entropy: record.entropy,
    chainId: UInt64(record.earnChain), cycleIndex: UInt32(record.earnCycleIndex))
}

@available(iOS 18.0, *)
extension WalletCeremony {
  func earnIntent(walletId: String) throws -> [String: Any] {
    try checkAuthorization()
    let record = try store.load()
    defer { record.close() }
    try require(record.id == walletId && record.verified)
    if record.earnChain == 0 {
      return ["status": record.earnRecoveryRequired ? "recoveryRequired" : "absent"]
    }
    if record.selectedVaultCycle { return ["status": "recoveryRequired"] }
    try require([1, 4663].contains(record.earnChain))
    let profile = record.earnChain == 1 ? "ethereum-usdc" : "robinhood-usdg"
    let addresses = try deriveEarnCycleAddresses(entropy: record.entropy, chainId: UInt64(record.earnChain), cycleIndex: UInt32(record.earnCycleIndex))
    try require(addresses.count == 2 && addresses[0] != addresses[1])
    let identity = storedEarnIntentIdentity(walletId: record.id, profile: profile, cycleIndex: record.earnCycleIndex)
    return [
      "status": record.earnRecoveryRequired ? "recoveryRequired" : "prepared",
      "intentId": identity.id,
      "cycleIndex": record.earnCycleIndex,
      "version": identity.version, "walletId": record.id, "profileId": profile,
      "sourceAddress": try deriveAccountAddresses(entropy: record.entropy)[0],
      "confidentialAddress": try storedEarnConfidentialAddress(record),
      "returnConfidentialAddress": try deriveAccountAddresses(entropy: record.entropy)[2],
      "sourceChainId": 143, "backupCovered": true,
      "destinations": addresses.enumerated().map {
        ["role": $0.offset == 0 ? "hold" : "invest", "address": $0.element, "chainId": record.earnChain] as [String: Any]
      },
    ]
  }

  func prepareEarnIntent(walletId: String, profile: String) async throws -> [String: Any] {
    let chain: Int
    switch profile {
      case "ethereum-usdc": chain = 1
      case "robinhood-usdg": chain = 4663
      default: throw WalletFailure.invalid
    }
    let identity = try store.load()
    let credential = identity.credential
    let journalId = identity.journalId
    let recovery = identity.earnRecoveryRequired
    try require(identity.id == walletId && identity.verified && ([0, chain].contains(identity.earnChain) || recovery))
    identity.close()
    let network = chain == 1 ? "Ethereum mainnet USDC" : "Robinhood mainnet USDG"
    let screen = try await presentWalletUI()
    try await screen.confirm(recovery ? "Recover earn wallets" : "Prepare two earn wallets",
      "Source: Monad mainnet USDC account 0. Destination: \(network). Wallet 1 holds 10%; wallet 2 invests 90% after fees. Both are covered by your verified backup. This iOS build can prepare or recover these wallets. Source funding is unavailable on iOS. Ethereum vault execution requires an already funded investment wallet; other execution paths remain unavailable. This creates no transfer or investment. " +
      (recovery ? "Recovered wallets require activity reconciliation before funding." : "Confirm your passkey to prepare this intent."))
    _ = try await authorize(credential, walletId: walletId, purpose: "earn-wallets:v1:\(profile)")
    try checkAuthorization()
    let record = try store.load()
    defer { record.close() }
    try require(record.id == walletId && record.journalId == journalId && record.verified)
    try require(try deriveEarnCycleAddresses(entropy: record.entropy, chainId: UInt64(chain), cycleIndex: UInt32(record.earnCycleIndex)).count == 2)
    try store.bindEarnChain(record, chain: chain)
    return try earnIntent(walletId: walletId)
  }
}

@available(iOS 18.0, *)
extension WalletCeremony {
  func reviewPrivateEarnDeposit(walletId: String, budget: String, robinhood: Bool = false) async throws -> [String: Any] {
    try checkAuthorization()
    try require(try FundingAtoms.validate(budget) != "0")
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard wallet.id == wallet.journalId, !wallet.discoveryRecoveryRequired, !wallet.earnRecoveryRequired
    else { return ["status": "recovery"] }
    let cycles = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]]
    guard let cycles, robinhood || ([0,1].contains(wallet.earnChain) && !wallet.selectedVaultCycle &&
      !cycles.contains(where: { $0["cycleIndex"] as? Int == wallet.earnCycleIndex && $0["distribution"] != nil }))
    else { return ["status": "cycleUnavailable"] }

    func checkActivity() throws {
      try assertCashoutCanStart(store: store, record: wallet)
      try assertCashoutInactive(store: store, record: wallet)
      let journal = EarnFlowJournal(store: store, record: wallet)
      try require(try journal.reservedAdmissionIds().isEmpty)
      for row in try journal.activeRows() where !row.cancelled {
        guard case .complete = try row.next() else { throw WalletFailure.unavailable }
      }
    }
    func checkCurrent() throws {
      try checkPrivateRead(wallet)
      let current = try flowWallet(walletId)
      defer { current.close() }
      try require(current.journalId == wallet.journalId && current.earnChain == wallet.earnChain &&
        current.discoveryHighWater == wallet.discoveryHighWater && current.earnCycles == wallet.earnCycles && current.earnCycleIndex == wallet.earnCycleIndex &&
        !current.discoveryRecoveryRequired && !current.earnRecoveryRequired)
    }
    do { try checkActivity() } catch { return ["status": "pending"] }
    do { try checkPrivateRead(wallet) } catch {
      let screen = try await presentWalletUI()
      try await screen.confirm("Review private USDC funding",
        robinhood ? "Allow Gizu to check your private USDC balance and request estimates for the proposed Robinhood investment wallets." : "Allow Gizu to check your private balance and request estimates for your two Ethereum wallets. This only authorizes a balance read.")
      _ = try await authorize(wallet.credential, walletId: walletId, purpose: "earn-private-review:v1")
      let current = try flowWallet(walletId)
      defer { current.close() }
      try require(current.journalId == wallet.journalId)
      try grantPrivateReads(current)
    }
    let balance = try await SwapFundingServices.readPrivateBalance(wallet, authority: checkCurrent)
    let available = try rpcText(balance, "available")
    let observed = (balance["timestampMs"] as? NSNumber)?.int64Value ?? 0
    guard !FundingAtoms.less(available, budget) else {
      return ["status":"insufficient","available":available,"expiresAtMs":observed + 60000]
    }
    if robinhood {
      let saved = try RobinhoodAllocation.saved(wallet)
      let greatest = max(wallet.discoveryHighWater, wallet.earnCycleIndex, cycles.compactMap { $0["cycleIndex"] as? Int }.max() ?? 0)
      let existing = saved.flatMap { $0.budget == budget ? $0 : nil }
      let plan = try existing ?? RobinhoodAllocation(walletId: wallet.id, budget: budget,
        cycle: greatest + 1, weights: chooseBuyLegs(budgetAtoms: budget, random: randomBytes(32)).weights.map(Int.init))
      let weights = plan.weights
      let owners = try deriveEarnDistributionAddresses(entropy: wallet.entropy, chainId: 4663,
        cycleIndex: UInt32(plan.cycle), count: UInt32(weights.count))
      var result = try await ConfidentialBalance().reviewRobinhood(budget: budget, weights: weights,
        owners: owners, account: deriveAccountAddresses(entropy: wallet.entropy)[2],
        observed: observed, checkCurrent: checkCurrent)
      try checkCurrent()
      do { try checkActivity() } catch { return ["status": "pending"] }
      if saved == nil, result["status"] as? String == "ready", let expires = result["expiresAtMs"] as? Int64 {
        Self.robinhoodReview = (plan, expires)
        result["planId"] = plan.id
      }
      return result
    }
    let pair = try deriveEarnCycleAddresses(entropy:wallet.entropy, chainId:1, cycleIndex:UInt32(wallet.earnCycleIndex))
    try require(pair.count == 2)
    let account = try deriveAccountAddresses(entropy: wallet.entropy)[2]
    let result = try await ConfidentialBalance().reviewIncomingFunding(
      budget: budget, available: available, observed: observed, account: account,
      holdOwner: pair[0], investOwner: pair[1], checkCurrent: checkCurrent)
    try checkCurrent()
    do { try checkActivity() } catch { return ["status":"pending"] }
    if let expiry = result["expiresAtMs"] as? Int64, expiry <= Int64(Date().timeIntervalSince1970 * 1000) {
      return ["status":"expired"]
    }
    return result
  }

  func readEarnBalance(walletId:String) async throws -> [String:Any] {
    let identity=try store.load()
    let credential=identity.credential, journal=identity.journalId, chain=identity.earnChain, cycle=identity.earnCycleIndex
    defer { identity.close() }
    try require(identity.id==walletId && identity.verified && [1,4663].contains(chain))
    identity.close()
    let screen=try await presentWalletUI()
    try await screen.confirm("Check confidential USDC","Authenticate a read-only balance check for your prepared earn account. Gizu and the confidential provider receive this account identity. This does not transfer funds or confirm settlement for any operation.")
    _=try await authorize(credential,walletId:walletId,purpose:"earn-read:v1:\(chain)")
    try checkAuthorization()
    let api=ConfidentialBalance()
    let salt=try await api.salt()
    try checkAuthorization()
    let random=try randomBytes(7)
    let started=UInt64(Date().timeIntervalSince1970*1000)
    let record=try store.load()
    defer { record.close() }
    try require(record.id==walletId && record.journalId==journal && record.earnChain==chain && record.earnCycleIndex==cycle && record.verified)
    let address=try storedEarnConfidentialAddress(record)
    let shared=try deriveAccountAddresses(entropy:record.entropy)[2]
    if address.lowercased() == shared.lowercased() { try grantPrivateReads(record) }
    let auth = address.lowercased() == shared.lowercased()
      ? try authenticateSwapRead(entropy:record.entropy,salt:salt,random:random,startedMs:started,nowMs:UInt64(Date().timeIntervalSince1970*1000))
      : try authenticateEarnCycleRead(entropy:record.entropy,chainId:UInt64(chain),cycleIndex:UInt32(cycle),salt:salt,random:random,startedMs:started,nowMs:UInt64(Date().timeIntervalSince1970*1000))
    record.close()
    let result=try await api.read(auth,address:address)
    try checkAuthorization()
    let fresh=try store.load()
    defer { fresh.close() }
    try require(fresh.id==walletId && fresh.journalId==journal && fresh.earnChain==chain && fresh.earnCycleIndex==cycle)
    return result
  }
}


/// A preview ticket contains only public allocation data. Spending needs a separate approval.
@available(iOS 18.0, *)
extension WalletCeremony {
  private static var robinhoodReview: (plan: RobinhoodAllocation, expires: Int64)?

  func savedRobinhoodAllocation(_ walletId: String) throws -> [String: Any] {
    try checkAuthorization()
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    guard wallet.id == wallet.journalId else { return [:] }
    guard let plan = try RobinhoodAllocation.saved(wallet) else { return [:] }
    var result = try plan.summary(wallet)
    if let funding = try EarnFlowJournal(store:store,record:wallet).privateFunding(forCycle:plan.cycle),
      funding.id == plan.id, funding.distribution == plan.weights {
      result["funding"] = funding.snapshot()
    }
    return result
  }

  func saveRobinhoodAllocation(_ walletId: String, planId: String) async throws -> [String: Any] {
    try checkAuthorization()
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    try require(wallet.id == wallet.journalId && !wallet.earnRecoveryRequired && !wallet.discoveryRecoveryRequired)
    if let saved = try RobinhoodAllocation.saved(wallet) {
      try require(saved.id == planId)
      return try saved.summary(wallet)
    }
    guard let (plan, expires) = Self.robinhoodReview, plan.walletId == walletId, plan.id == planId
    else { throw WalletFailure.invalid }
    func fresh() throws { try require(expires > Int64(Date().timeIntervalSince1970 * 1000)) }
    try fresh()
    let screen = try await presentWalletUI()
    let splits = plan.weights.enumerated().map { "Wallet " + String($0.offset + 1) + ": " + String(format: "%.2f%%", Double($0.element) / 100) }.joined(separator: "\n")
    try await screen.confirm("Save Robinhood allocation",
      "Keep the proposed split of " + cashoutUSDC(plan.budget) + " USDC across " + String(plan.weights.count) +
      " investment wallets on this iPhone. This saves an unfunded plan.\n" + splits)
    _ = try await authorize(wallet.credential, walletId: walletId, purpose: "earn-allocation:" + planId)
    try checkAuthorization()
    try fresh()
    try store.saveRobinhoodAllocation(wallet, plan: plan)
    Self.robinhoodReview = nil
    return try plan.summary(wallet)
  }
}
