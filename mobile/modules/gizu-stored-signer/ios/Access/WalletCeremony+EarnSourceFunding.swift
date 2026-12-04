import Foundation

@available(iOS 18.0, *)
@MainActor extension WalletCeremony {
  func advanceEarnSource(_ row: EarnFlowRecord, flow: EarnFlowJournal, policy: EarnFlowPolicy, walletId: String,
    userInitiated: Bool, autoPoll: Bool = false) async throws -> Bool {
    let childId: String, credit: Bool
    switch try row.next() {
    case .runPrepared(let id,.sourceFunding), .reconcile(let id,.sourceFunding): (childId,credit) = (id,false)
    case .runPrepared(let id,.privateCredit), .reconcile(let id,.privateCredit): (childId,credit) = (id,true)
    default: return false
    }
    guard let child = row.children.first(where:{ $0.childId == childId }) else { throw WalletFailure.invalid }
    let wallet = try flowWallet(walletId)
    defer { wallet.close() }
    let b = try EarnSourceBinding(row:row,child:child,wallet:wallet,policy:policy)
    let api = ConfidentialBalance(), rpc = try EarnSourceRPC(chain:b.chain,rpc:EarnVaultRPC(network:EarnVaultRuntimeVerifier.network(b.chain)))
    let ledger = FundingReservations(store:store,record:wallet)
    let now = { UInt64(Date().timeIntervalSince1970 * 1000) }
    var saved = row
    var state = try flow.source(row,operationId:b.id)
    if credit {
      guard var record = state else { throw WalletFailure.invalid }
      let expected = try b.settlementExpected(record)
      if record.settlement == nil {
        let auth = try await earnSharedReturnRead(wallet,account:b.account,api:api)
        let response = try await api.earnSettlement(["expected":expected,"signedData":["standard":"erc191","payload":auth.payload,"signature":auth.signature]])
        guard try b.verifySettlement(response,expected:expected,at:Int64(now())) else { return true }
        record.settlement = try EarnFlowHost.encode(response)
      }
      try checkAuthorization()
      saved = try flow.saveSource(saved,child:child,record:record)
      try flow.observe(saved.id,revision:saved.revision,childId:childId,status:.complete)
      return true
    }
    if var record = state, record.signed != nil {
      try ledger.adoptSigned(parentId:b.id,sourceId:b.id,chainId:b.chain,token:fundingUsdc(b.chain),owner:b.owner,budgetAtoms:b.budget,operationId:b.id)
      if record.sourceReceipt == nil, let proof = try await rpc.reconcile(record,api:api) {
        record.sourceReceipt = try EarnFlowHost.encode(proof)
        record.transactionHash = try EarnValues.hash(rpcText(proof,"transactionHash"))
        record.reverted = proof["status"] as? String != "confirmed"
        saved = try flow.saveSource(saved,child:child,record:record)
      }
      if record.sourceReceipt != nil {
        try ledger.complete(parentId:b.id,sourceId:b.id,operationId:b.id)
        try flow.observe(saved.id,revision:saved.revision,childId:childId,status:record.reverted ? .failed : .complete)
        return true
      }
    }
    guard userInitiated, !autoPoll || state?.handedOff != true else { return true }
    let grant = try EarnFlowHost.requireSpendGrant(saved,now:now())
    func check() throws {
      try checkAuthorization()
      try require(try EarnFlowHost.requireSpendGrant(saved,now:now()) == grant)
      try assertCashoutInactive(store:store,record:wallet)
      try assertSwapInactiveForPrivateSpend(store:store,record:wallet)
    }
    let (_, descriptor, active) = try await currentRegistration(b.vault,allowNewRevision:true)
    try require(try active.policyId == policy.policyId && EarnFlowHost.encode(descriptor) == EarnFlowHost.encode(EarnValues.object(b.catalogue["descriptor"] as Any)))
    try check()
    let expiry = try state.map { try EarnFlowHost.object($0.proposal)["deadline"] as? UInt64 ?? 0 } ?? 0
    if state == nil || (state?.signed == nil && expiry <= rpc.now()) {
      let old = state
      var fresh = try await b.prepare(api:api,rpc:rpc,revision:(old?.revision ?? 0)+1,grantEnd:EarnFlowHost.liveDeadline(saved,now:now()))
      fresh.authorization = old?.authorization
      try check()
      saved = try flow.saveSource(saved,child:child,record:fresh)
      state = fresh
    }
    guard var record = state else { throw WalletFailure.invalid }
    let proposal = try EarnFlowHost.object(record.proposal), recipient = try rpcText(proposal,"recipient")
    guard let deadline = proposal["deadline"] as? UInt64, deadline > rpc.now() else { return true }
    if record.signed == nil {
      let balance: String
      if b.chain == 43114 {
        balance = try await rpcText(rpc.permitState(owner:b.owner,prepared:EarnFlowHost.object(record.unsigned)),"tokenBalanceAtoms")
      } else { balance = try await rpc.state(owner:b.owner,recipient:recipient).tokenBalanceAtoms }
      try ledger.reserveEarn(parentId:b.id,sourceId:b.id,chain:b.chain,owner:b.owner,budget:b.budget,balance:balance)
      if record.baseline == nil {
        record.baseline = try await api.returnBaseline(earnSharedReturnRead(wallet,account:b.account,api:api),address:b.account)
        saved = try flow.saveSource(saved,child:child,record:record)
      }
      let bytes = try await b.sign(record,row:saved,wallet:wallet,rpc:rpc,api:api,approve:{ hash in
        try check()
        saved = try flow.bindPreparedReview(saved,childId:childId,hash:hash,grant:grant)
      },saveDelegation:{ auth in
        record.authorization = auth
        saved = try flow.saveSource(saved,child:child,record:record)
      })
      try require(bytes.operationId == b.id && bytes.revision == UInt64(record.revision) &&
        saved.delegatedReviews?[childId] == bytes.reviewHash)
      record.signed = bytes.rpcUserOperation
      record.operationHash = try EarnValues.hash(bytes.userOperationHash)
      saved = try flow.saveSource(saved,child:child,record:record)
    }
    guard let raw = record.signed, let hash = record.operationHash else { throw WalletFailure.invalid }
    let nonce = try earnQuantityValue(value:rpcText(proposal,"nonce"))
    if b.chain == 43114 {
      let current = try await rpc.permitState(owner:b.owner,prepared:EarnFlowHost.object(record.unsigned))
      guard current["permitNonce"] as? String == nonce else { return true }
    } else {
      let current = try await rpc.state(owner:b.owner,recipient:recipient)
      guard try earnQuantityValue(value:current.entryPointNonce) == nonce else { return true }
    }
    try check()
    try require(deadline > rpc.now())
    try ledger.adoptSigned(parentId:b.id,sourceId:b.id,chainId:b.chain,token:fundingUsdc(b.chain),owner:b.owner,budgetAtoms:b.budget,operationId:b.id)
    record.handedOff = true
    saved = try flow.saveSource(saved,child:child,record:record)
    try await flow.checkpointSignedActivity(authority: check)
    try check()
    try require(deadline > rpc.now())
    if b.chain == 43114 {
      let ack = try EarnValues.object(await api.sourceRelay(chain:b.chain,method:"submit",params:[EarnFlowHost.object(raw)]))
      try require(try ack["sourceChainId"] as? Int == b.chain && EarnValues.hash(rpcText(ack,"quoteHash")) == hash)
    } else {
      guard let ack = try await api.sourceRelay(chain:b.chain,method:"eth_sendUserOperation",params:[EarnFlowHost.object(raw),EarnSourceRPC.entryPoint]) as? String,
        try EarnValues.hash(ack) == hash else { throw WalletFailure.invalid }
    }
    return true
  }
}
