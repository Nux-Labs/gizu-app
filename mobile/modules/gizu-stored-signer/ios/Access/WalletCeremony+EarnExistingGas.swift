import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func observeExistingEarnGas(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy) async throws -> Bool {
    guard policy.runtime.existingNativeGasOnly || policy.runtime.baseSponsor != nil || policy.runtime.gasPayout != nil, let _ = policy.runtime.guardedGas else { return false }
    let id: String
    switch try row.next() {
    case .runPrepared(let value, .gasBootstrap), .reconcile(let value, .gasBootstrap): id = value
    default: return false
    }
    let checks = row.children.filter { $0.engine == "gas-bootstrap" }
    let snapshot = try EarnFlowHost.object(row.snapshot)
    guard let i = checks.firstIndex(where: { $0.childId == id }), let review = snapshot["review"] as? [String: Any],
      let slots = review["deposits"] as? [[String: Any]], !slots.isEmpty, checks.count == 1 || checks.count == slots.count
    else { throw WalletFailure.invalid }
    let rpc = try EarnVaultRPC(network: EarnVaultRuntimeVerifier.network(policy.chainId))
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(policy.chainId))
    let block = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["latest", false]))
    let hash = try EarnValues.hash(rpcText(block,"hash")), number = try EarnValues.uint(rpcText(block,"number"))
    for index in checks.count == 1 ? Array(slots.indices) : [i] {
      let owner = try rpcText(slots[index],"recipient")
      let balance: String
      if let base = policy.runtime.baseSponsor {
        try require(try review["transportKind"] as? String == "entrypoint-v0.8" && review["gasToken"] as? String == base.gasToken)
        let pin = try EarnValues.pinned(hash), token = try base.gasToken
        try require(try earnContractCodeHash(code:await rpc.text("eth_getCode",[token,pin])) == base.tokenHash)
        balance = try decodePortfolioBalance(value:await rpc.text("eth_call",[["to":token,"data":"0x70a08231"+EarnValues.addressWord(owner)],pin]))
      } else { balance = try earnQuantityValue(value:await rpc.text("eth_getBalance",[owner,EarnValues.pinned(hash)])) }
      let needed = try earnAmountSum(values: [rpcText(slots[index],"maximumFeeAtoms"),rpcText(slots[index],"withdrawalReserveAtoms")])
      try require(try EarnValues.atLeast(balance, needed))
    }
    try await EarnGuardedVaultRPC(rpc: rpc).canonical(number, hash: hash)
    try checkAuthorization()
    if checks[i].status == .prepared { _ = try flow.claim(row.id, revision: row.revision, authorize: { try self.checkAuthorization() }) }
    try EarnFlowHost.recordOutcome(flow, saved: flow.get(row.id), child: checks[i], outcome: .init(status: .complete, snapshot: "{}"))
    return true
  }
}
