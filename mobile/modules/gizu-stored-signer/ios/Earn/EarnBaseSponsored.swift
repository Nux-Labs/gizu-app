import Foundation

extension NativeSignedEarnAuthorization {
  func stored() throws -> String {
    try EarnFlowHost.encode(["chainId":chainId,"address":address,"nonce":nonce,"from":from,"r":r,"s":s,"yParity":yParity,"signatureHash":signatureHash])
  }
  static func restore(_ raw: String) throws -> Self {
    let a = try EarnFlowHost.object(raw)
    guard let c = a["chainId"] as? UInt64, let n = a["nonce"] as? UInt64, let y = a["yParity"] as? UInt32, y <= 1 else {
      throw WalletFailure.invalid
    }
    return try .init(chainId:c,address:rpcText(a,"address"),nonce:n,from:rpcText(a,"from"),r:rpcText(a,"r"),s:rpcText(a,"s"),
      yParity:y,signatureHash:rpcText(a,"signatureHash"))
  }
  var rpcFields: [String:String] {
    ["chainId":"0x"+String(chainId,radix:16),"nonce":"0x"+String(nonce,radix:16),"address":address,"r":r,"s":s,"yParity":String(format:"0x%02x",yParity)]
  }
}

extension EarnGuardedVaultRPC {
  func baseReceipt(_ call: EarnGuardedSignedCall, api: ConfidentialBalance) async throws -> (status:String,evidence:[String:Any]?) {
    try require(try await rpc.text("eth_chainId",[]) == "0x2105")
    guard let sponsor = call.sponsor, let bytes = call.step.raw else { throw WalletFailure.invalid }
    let signed = try EarnFlowHost.object(bytes), source = EarnSourceRPC(chain:8453,rpc:rpc)
    let nonce = try EarnSourceRPC.quantity(call.step.nonce), hash = try EarnValues.hash(sponsor.userOperationHash)
    guard let origin = try await source.userOperationOrigin(signed:signed,hash:hash,owner:call.owner,nonce:nonce,api:api) else {
      let queried = try await api.sourceRelay(chain:8453,method:"eth_getUserOperationByHash",params:[hash])
      if let known = queried as? [String:Any] {
        try EarnSourceRPC.matchSigned(signed,EarnValues.object(known["userOperation"] as Any))
        return ("pending",nil)
      }
      let state = try await source.state(owner:call.owner,recipient:call.owner)
      let unused = try earnQuantityValue(value:state.entryPointNonce) == call.step.nonce
      return (unused ? "signed" : "unknown",nil)
    }
    let token = try fundingUsdc(8453)
    let fee = try EarnSourceRPC.effects(logs:origin.logs,hash:hash,proposal:["expectedFrom":call.owner,
      "recipient":call.returnDestination ?? call.vault,"token":token,"amountAtoms":call.exact,"maximumTokenFeeAtoms":sponsor.maximumFeeAtoms,"nonce":nonce],
      reported:origin.report,paymasterData:rpcText(signed,"paymasterData"),sourceTransfer:false)
    let pin = try EarnValues.pinned(origin.block)
    let code = try await rpc.text("eth_getCode",[call.owner,pin])
    try require(code.lowercased() == "0xef0100"+EarnSourceRPC.implementation.dropFirst(2))
    let number = try EarnValues.uint(origin.height)
    var evidence: [String:Any] = ["transactionHash":origin.tx,"blockHash":origin.block,"blockNumber":String(number),"userOperationHash":hash,
      "actualGasFeeTokenAtoms":fee.fee,"gasToken":token,"transportKind":"entrypoint-v0.8"]
    if fee.success {
      guard let economic = try Self.events(call,receipt:["transactionHash":origin.tx,"logs":origin.logs],chainId:8453) else { throw WalletFailure.invalid }
      evidence.merge(economic,uniquingKeysWith:{ first,_ in first })
    }
    try await canonical(number,hash:origin.block)
    return (fee.success ? "finalized" : "reverted",evidence)
  }
}

@MainActor internal enum EarnBaseSponsored {
  static func sign(guarded: EarnGuardedVaultOperationV3, makeGuard: () throws -> EarnGuardedVaultOperationV3, binding: EarnGuardedVaultChild, policy: EarnBaseSponsorPolicy,
    maximum: String, retained: String, bound: String, stub: [String:Any], initial: EarnGuardedVaultState,
    proposed: [[String:Any]], reader: EarnGuardedVaultRPC, api: ConfidentialBalance, wallet: WalletRecord,
    current: () async throws -> EarnGuardedVaultState, restore: String?,
    witness: (String) throws -> Void, saveDelegation: (String) throws -> Void) async throws -> (NativeSignedEarnUserOperation,EarnExecutionCall) {
    try require(try EarnValues.atLeast(policy.maximumFeeAtoms,maximum) && maximum != "0")
    let source = EarnSourceRPC(chain:8453,rpc:reader.rpc)
    let sponsored = try await source.state(owner:binding.owner,recipient:binding.owner,reviewed:initial)
    let feeTerms: [String:Any] = ["operationId":binding.operationId,"revision":binding.revision,"walletGeneration":wallet.journalId,
      "intentId":try rpcText(binding.catalogue,"intentId"),"cycleIndex":binding.catalogue["cycleIndex"] as Any,"investmentSlot":binding.slot,
      "maximumFeeAtoms":maximum,"retainedGasTokenAtoms":retained]
    let core = try SponsoredVaultOperationV3(guard:guarded,runtimeJson:EarnFlowHost.encode(policy.runtime()),feeTermsJson:EarnFlowHost.encode(feeTerms),
      observed:initial,sponsored:sponsored,entropy:wallet.entropy)
    defer { core.invalidate() }
    let calls = try guarded.preparedCalls()
    guard let economic = calls.last, calls.count == proposed.count else { throw WalletFailure.invalid }
    for (call,untrusted) in zip(calls,proposed) {
      try require(try call.to.lowercased() == rpcText(untrusted,"to").lowercased() && call.data.lowercased() == rpcText(untrusted,"data").lowercased() &&
        rpcText(untrusted,"value") == call.valueWei && call.valueWei == "0")
    }
    func observation() async throws -> (NativeSponsoredState,EarnGuardedVaultState,NativeGasReference) {
      let g = try await current(), native = try await source.state(owner:binding.owner,recipient:binding.owner,reviewed:g)
      try await reader.simulateMorpho(descriptor:binding.descriptor,calls:calls,owner:binding.owner,action:binding.action,bound:bound,state:g)
      return try await (native,g,reader.reference(reviewed:initial,current:g))
    }
    var authorization = try restore.map(NativeSignedEarnAuthorization.restore)
    if authorization == nil && sponsored.senderCode == "0x" {
      _ = try core.prepareDelegation()
      let hash = try core.reviewHash(), (s,g,ref) = try await observation()
      try witness(hash)
      try core.approve(hash:hash)
      let a = try core.signDelegation(current:s,guarded:g,reference:ref)
      try saveDelegation(a.stored())
      authorization = a
    }
    var op: [String:Any] = ["signature":"0x"]
    for field in ["sender","nonce","callData","callGasLimit","verificationGasLimit","preVerificationGas","paymasterVerificationGasLimit",
      "paymasterPostOpGasLimit","maxFeePerGas","maxPriorityFeePerGas","paymaster","paymasterData"] { op[field] = try rpcText(stub,field) }
    for field in ["factory","factoryData"] { op[field] = stub[field] }
    try require(try rpcText(op,"sender").lowercased() == binding.owner.lowercased() &&
      earnQuantityValue(value:rpcText(op,"nonce")) == earnQuantityValue(value:sponsored.entryPointNonce) &&
      rpcText(op,"paymaster").lowercased() == EarnSourceRPC.paymaster)
    let (stubState,stubGuard,stubRef) = try await observation()
    _ = try core.prepareFinal(userOperation:EarnFlowHost.encode(op),authorization:authorization,current:stubState,guarded:stubGuard,reference:stubRef)
    op["eip7702Auth"] = authorization?.rpcFields
    let pm = try EarnValues.object(await api.sourceRelay(chain:8453,method:"pm_getPaymasterData",params:[op,EarnSourceRPC.entryPoint,"0x2105",["token":try policy.gasToken]]))
    let fields = ["paymaster","paymasterData","paymasterPostOpGasLimit","paymasterVerificationGasLimit"]
    try require(try Set(pm.keys).isSubset(of:Set(fields+["isFinal"])) && (pm["isFinal"] == nil || pm["isFinal"] as? Bool == true) &&
      rpcText(pm,"paymaster").lowercased() == EarnSourceRPC.paymaster)
    op.removeValue(forKey:"eip7702Auth")
    for field in fields { op[field] = try rpcText(pm,field) }
    let finalGuard = try makeGuard()
    defer { finalGuard.invalidate() }
    let finalCore = try SponsoredVaultOperationV3(guard:finalGuard,runtimeJson:EarnFlowHost.encode(policy.runtime()),
      feeTermsJson:EarnFlowHost.encode(feeTerms),observed:initial,sponsored:sponsored,entropy:wallet.entropy)
    defer { finalCore.invalidate() }
    let (state,g,r) = try await observation()
    _ = try finalCore.prepareFinal(userOperation:EarnFlowHost.encode(op),authorization:authorization,current:state,guarded:g,reference:r)
    let hash = try finalCore.reviewHash(), (fresh,guardedFresh,ref) = try await observation()
    try witness(hash)
    try finalCore.approve(hash:hash)
    let bytes = try finalCore.sign(current:fresh,guarded:guardedFresh,reference:ref)
    try require(bytes.operationId == binding.operationId && bytes.revision == UInt64(binding.revision) && bytes.reviewHash == hash)
    var economicWithNonce = economic
    economicWithNonce.nonce = try EarnValues.uint(rpcText(op,"nonce"))
    return (bytes,economicWithNonce)
  }
}
