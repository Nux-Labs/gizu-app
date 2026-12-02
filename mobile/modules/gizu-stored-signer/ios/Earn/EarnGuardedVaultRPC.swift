import Foundation

/// A single EIP-1898 canonical block supplies every balance, capability and contract identity.
/// Pending nonce is checked independently so an unknown mempool transaction blocks a new spend.
internal struct EarnGuardedVaultRPC {
  let rpc: StoredTransferRPC
  var now: () -> UInt64 = { UInt64(Date().timeIntervalSince1970 * 1000) }

  func state(descriptor: [String: Any], owner: String, runtime: EarnVaultRuntimePolicy, action: String,
    amountAtoms: String, atBlock: String = "latest") async throws -> EarnGuardedVaultState {
    guard let chain = descriptor["chainId"] as? Int, let vault = descriptor["address"] as? String else { throw WalletFailure.invalid }
    let token = runtime.token, router = runtime.router
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(chain))
    let header = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [atBlock, false]))
    let hash = try EarnValues.hash(rpcText(header, "hash")), parent = try EarnValues.hash(rpcText(header, "parentHash"))
    let number = try EarnValues.uint(rpcText(header, "number")), stamp = try EarnValues.uint(rpcText(header, "timestamp"))
    let pin = try EarnValues.pinned(hash), ownerWord = try EarnValues.addressWord(owner), amountWord = try earnAmountWord(value: amountAtoms)
    let routerWord = try EarnValues.addressWord(router)
    try require(number > 0 && hash != parent)
    func call(_ to: String, _ data: String) async throws -> String {
      try await rpc.text("eth_call", [["to": to, "data": data], pin])
    }
    func uint(_ to: String, _ data: String) async throws -> String { try decodePortfolioBalance(value: await call(to, data)) }
    func codeHash(_ address: String) async throws -> String {
      let code = try await rpc.text("eth_getCode", [address, pin])
      try require(code != "0x")
      return try earnContractCodeHash(code: code)
    }
    let preview: String
    switch action {
    case "deposit": preview = "0xef8b30f7"
    case "withdraw": preview = "0x0a28a477"
    case "redeem": preview = "0x4cdad506"
    default: throw WalletFailure.invalid
    }
    let nonce = try EarnValues.uint(await rpc.text("eth_getTransactionCount", [owner, pin]))
    try require(try EarnValues.uint(await rpc.text("eth_getTransactionCount", [owner, "pending"])) == nonce)
    let vaultAsset = try await call(vault, "0x38d52e0f")
    try require(try vaultAsset.lowercased() == "0x" + EarnValues.addressWord(token))
    guard let decimals = UInt32(try await uint(token, "0x313ce567")),
      let shareDecimals = UInt32(try await uint(vault, "0x313ce567")) else { throw WalletFailure.invalid }
    let senderCode = try await rpc.text("eth_getCode", [owner, pin])
    let tokenCode = try await codeHash(token), vaultCode = try await codeHash(vault), routerCode = try await codeHash(router)
    try await EarnVaultRuntimeVerifier(rpc: rpc).verifyVaultRuntime(descriptor: descriptor, policy: runtime, vault: vault, vaultHash: vaultCode, pin: pin)
    try require(runtime.contractHashes[token] == tokenCode &&
      runtime.contractHashes[router] == routerCode && decimals == runtime.tokenDecimals && Int(shareDecimals) == descriptor["shareDecimals"] as? Int)
    let native = try earnQuantityValue(value: await rpc.text("eth_getBalance", [owner, pin]))
    let assets = try await uint(token, "0x70a08231" + ownerWord), shares = try await uint(vault, "0x70a08231" + ownerWord)
    let allowance = try await uint(action == "deposit" ? token : vault, "0xdd62ed3e" + ownerWord + routerWord)
    let output = try await uint(vault, preview + amountWord)
    let deposit, withdraw, redeem: String
    if descriptor["family"] as? String == "morpho-v2" {
      (deposit,withdraw,redeem) = try await EarnMorpho.capacity(rpc:rpc,vault:vault,owner:owner,runtime:runtime,
        pin:pin,shares:shares,action:action,amount:amountAtoms)
    } else {
      deposit = try await uint(vault, "0x402d267d" + ownerWord)
      withdraw = try await uint(vault, "0xce96cb77" + ownerWord)
      redeem = try await uint(vault, "0xd905777e" + ownerWord)
    }
    for address in runtime.gasContracts {
      try require(try await codeHash(address) == runtime.contractHashes[address])
    }
    try await canonical(number, hash: hash)
    let observed = now()
    try require(stamp <= observed / 1000 + 5 && observed / 1000 <= stamp + 60)
    return try EarnGuardedVaultState(chainId: UInt64(chain), owner: owner, nonce: nonce, observedAtMs: observed,
      blockNumber: number, blockHash: hash, parentHash: parent, nativeBalanceWei: native,
      baseFeeWei: earnQuantityValue(value: rpcText(header, "baseFeePerGas")), assetBalanceAtoms: assets, sharesAtoms: shares,
      allowanceAtoms: allowance, previewAtoms: output, depositCapacityAssets: deposit, withdrawCapacityAssets: withdraw,
      redeemCapacityShares: redeem, vaultAsset: token, tokenDecimals: decimals, shareDecimals: shareDecimals, senderCode: senderCode,
      tokenCodeHash: tokenCode, vaultCodeHash: vaultCode, routerCodeHash: routerCode)
  }

  /// Once a vault exit is final the return only depends on its underlying ERC-20 and the saved owner.
  func returnState(chain: Int, owner: String, destination: String, runtime: EarnVaultRuntimePolicy) async throws -> EarnGuardedVaultState {
    let header = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["latest", false]))
    let hash = try EarnValues.hash(rpcText(header, "hash")), parent = try EarnValues.hash(rpcText(header, "parentHash"))
    let number = try EarnValues.uint(rpcText(header, "number")), stamp = try EarnValues.uint(rpcText(header, "timestamp"))
    let pin = try EarnValues.pinned(hash)
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(chain))
    let nonce = try EarnValues.uint(await rpc.text("eth_getTransactionCount", [owner, pin]))
    try require(try EarnValues.uint(await rpc.text("eth_getTransactionCount", [owner, "pending"])) == nonce)
    let tokenCode = try earnContractCodeHash(code: await rpc.text("eth_getCode", [runtime.token, pin]))
    try require(runtime.contractHashes[runtime.token] == tokenCode)
    let senderCode = try await rpc.text("eth_getCode", [owner, pin])
    try require(try await rpc.text("eth_getCode", [destination, pin]) == "0x")
    func uint(_ data: String) async throws -> String {
      try decodePortfolioBalance(value: await rpc.text("eth_call", [["to": runtime.token, "data": data], pin]))
    }
    let balance = try await uint("0x70a08231" + EarnValues.addressWord(owner))
    let destinationBalance = try await uint("0x70a08231" + EarnValues.addressWord(destination))
    guard destinationBalance == "0", let decimals = UInt32(try await uint("0x313ce567")),
      decimals == runtime.tokenDecimals else { throw WalletFailure.invalid }
    let native = try earnQuantityValue(value: await rpc.text("eth_getBalance", [owner, pin]))
    try await canonical(number, hash: hash)
    let observed = now()
    try require(number > 0 && hash != parent && stamp <= observed / 1000 + 5 && observed / 1000 <= stamp + 60)
    return try EarnGuardedVaultState(chainId: UInt64(chain), owner: owner, nonce: nonce, observedAtMs: observed,
      blockNumber: number, blockHash: hash, parentHash: parent, nativeBalanceWei: native,
      baseFeeWei: earnQuantityValue(value: rpcText(header, "baseFeePerGas")), assetBalanceAtoms: balance, sharesAtoms: "0",
      allowanceAtoms: "0", previewAtoms: "0", depositCapacityAssets: "0", withdrawCapacityAssets: "0", redeemCapacityShares: "0",
      vaultAsset: runtime.token, tokenDecimals: decimals, shareDecimals: 0, senderCode: senderCode, tokenCodeHash: tokenCode,
      vaultCodeHash: "", routerCodeHash: "")
  }

  func canonical(_ number: UInt64, hash: String) async throws {
    let row = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["0x" + String(number, radix: 16), false]))
    try require(try EarnValues.uint(rpcText(row, "number")) == number && EarnValues.hash(rpcText(row, "hash")) == hash)
  }

  func reference(reviewed: EarnGuardedVaultState, current: EarnGuardedVaultState) async throws -> NativeGasReference {
    let chain = try earnQuantityValue(value: await rpc.text("eth_chainId", []))
    try require(current.chainId == reviewed.chainId && current.blockNumber >= reviewed.blockNumber && chain == String(current.chainId))
    try await canonical(reviewed.blockNumber, hash: reviewed.blockHash)
    try await canonical(current.blockNumber, hash: current.blockHash)
    return NativeGasReference(chainId: current.chainId, reviewedBlockNumber: reviewed.blockNumber,
      canonicalReviewedBlockHash: reviewed.blockHash, currentBlockNumber: current.blockNumber,
      currentBlockHash: current.blockHash, observedAtMs: now())
  }
}

internal struct EarnBaseSignedOperation: Codable, Equatable {
  let userOperationHash, maximumFeeAtoms, retainedGasTokenAtoms: String
  let sponsorEnvelope: String?
}

internal struct EarnGuardedSignedCall: Codable {
  var step: EarnVaultStep
  let action, owner, vault, token, router, reviewHash: String
  let operationId: String
  let planRevision: Int
  let receiptEnvelope: String?
  let exact, bound: String
  let routerCall: Bool
  var expiresAtMs: UInt64?
  var returnDestination: String?
  var approvedMinimumTransfer, approvedMaximumAssetFee, approvedMinimumCredit: String?
  var minimumCreditAtoms: String?
  var baselineEnvelope: String?
  var settlementEnvelope: String?
  var recoveryEnvelope: String?
  var sponsor: EarnBaseSignedOperation?
}

extension EarnGuardedVaultRPC {
  /// Observe the exact saved hash and nonce. Unknown and conflicting outcomes never create a new signature.
  func receipt(_ call: EarnGuardedSignedCall, chainId: Int) async throws -> (status: String, evidence: [String: Any]?) {
    let step = call.step
    guard let hash = step.transactionHash, step.raw != nil else { throw WalletFailure.invalid }
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(chainId))
    let transaction = try await rpc.call("eth_getTransactionByHash", [hash])
    let receipt = try await rpc.call("eth_getTransactionReceipt", [hash])
    guard let tx = transaction as? [String: Any] else {
      try require(transaction is NSNull && receipt is NSNull)
      let confirmed = try EarnValues.uint(await rpc.text("eth_getTransactionCount", [call.owner, "latest"]))
      let pending = try EarnValues.uint(await rpc.text("eth_getTransactionCount", [call.owner, "pending"]))
      return (String(confirmed) == step.nonce && pending == confirmed ? "signed" : "unknown", nil)
    }
    try requireEarnTransaction(tx, step: step, owner: call.owner, hash: hash)
    guard let value = receipt as? [String: Any] else { try require(receipt is NSNull); return ("pending", nil) }
    for (key, expected) in [("transactionHash", hash), ("from", call.owner), ("to", step.to)] {
      try require(try rpcText(value, key).lowercased() == expected.lowercased())
    }
    let number = try EarnValues.uint(rpcText(value, "blockNumber"))
    let blockHash = try EarnValues.hash(rpcText(value, "blockHash"))
    try require(try EarnValues.hash(rpcText(tx, "blockHash")) == blockHash)
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["0x" + String(number, radix: 16), false]))
    let finalized = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["finalized", false]))
    guard try EarnValues.hash(rpcText(canonical, "hash")) == blockHash, let hashes = canonical["transactions"] as? [String],
      hashes.contains(where: { $0.lowercased() == hash.lowercased() }), try EarnValues.uint(rpcText(finalized, "number")) >= number
    else { return ("pending", nil) }
    let used = try earnQuantityValue(value: rpcText(value, "gasUsed")), price = try earnQuantityValue(value: rpcText(value, "effectiveGasPrice"))
    try require(try EarnValues.atLeast(step.gasLimit, used) && EarnValues.atLeast(step.maxFeePerGasWei, price))
    let status = try rpcText(value, "status")
    if status == "0x0" {
      try await self.canonical(number, hash: blockHash)
      return ("reverted", nil)
    }
    try require(status == "0x1")
    var evidence = try Self.events(call, receipt: value, chainId: chainId)
    evidence?["blockHash"] = blockHash
    evidence?["blockNumber"] = String(number)
    try await self.canonical(number, hash: blockHash)
    return ("finalized", evidence)
  }

  static func events(_ call: EarnGuardedSignedCall, receipt: [String: Any], chainId: Int) throws -> [String: Any]? {
    guard let logs = receipt["logs"] as? [[String: Any]], logs.count <= 512 else { throw WalletFailure.invalid }
    func event(_ contract: String, _ signature: String, parties: [String], words: Int) throws -> [String] {
      let topic = try earnContractCodeHash(code: "0x" + Data(signature.utf8).map { String(format: "%02x", $0) }.joined())
      let expected = try [topic] + parties.map { "0x" + (try EarnValues.addressWord($0)).lowercased() }
      let matches = logs.filter {
        ($0["address"] as? String)?.lowercased() == contract.lowercased() &&
          ($0["topics"] as? [String])?.map { $0.lowercased() } == expected
      }
      guard matches.count == 1, let data = matches[0]["data"] as? String, data.hasPrefix("0x"), data.count == 2 + 64 * words else {
        throw WalletFailure.invalid
      }
      return try (0..<words).map { try decodePortfolioBalance(value: "0x" + data.dropFirst(2 + 64 * $0).prefix(64)) }
    }
    if call.action == "private-return" {
      guard let destination = call.returnDestination else { throw WalletFailure.invalid }
      let values = try event(call.token, "Transfer(address,address,uint256)", parties: [call.owner, destination], words: 1)
      try require(values[0] == call.exact)
      return ["chainId": chainId, "sender": call.owner, "depositAddress": destination, "assetAddress": call.token,
        "amountAtoms": values[0], "transactionHash": try EarnValues.hash(rpcText(receipt, "transactionHash"))]
    }
    if !call.routerCall {
      let amount = try event(call.step.to, "Approval(address,address,uint256)", parties: [call.owner, call.router], words: 1)
      try require(try amount[0] == decodePortfolioBalance(value: "0x" + call.step.data.suffix(64)))
      return nil
    }
    let hash = try EarnValues.hash(rpcText(receipt, "transactionHash"))
    if call.action == "deposit" {
      let values = try event(call.vault, "Deposit(address,address,uint256,uint256)", parties: [call.router, call.owner], words: 2)
      try require(try values[0] == call.exact && EarnValues.atLeast(values[1], call.bound))
      return ["depositedAtoms": values[0], "sharesAtoms": values[1], "transactionHash": hash]
    }
    let values = try event(call.vault, "Withdraw(address,address,address,uint256,uint256)",
      parties: [call.router, call.owner, call.owner], words: 2)
    let transfer = try event(call.token, "Transfer(address,address,uint256)", parties: [call.vault, call.owner], words: 1)
    try require(transfer[0] == values[0] && values[1] != "0" && values[0] != "0")
    if call.action == "withdraw" { try require(try values[0] == call.exact && EarnValues.atLeast(call.bound, values[1])) }
    else { try require(try call.action == "redeem" && values[1] == call.exact && EarnValues.atLeast(values[0], call.bound)) }
    var proof: [String: Any] = ["chainId": chainId, "vaultAddress": call.vault, "assetAddress": call.token,
      "recipient": call.owner, "burnedSharesAtoms": values[1], "receivedAssetsAtoms": values[0], "transactionHash": hash]
    if let envelope = call.receiptEnvelope { proof["receiptEnvelope"] = envelope }
    return proof
  }
}

internal enum EarnMorpho {
  static func selector(_ signature: String) throws -> String {
    String(try earnContractCodeHash(code:"0x"+Data(signature.utf8).map { String(format:"%02x",$0) }.joined()).prefix(10))
  }

  static func validateSimulation(_ raw: Any, count: Int, action: String, bound: String) throws {
    guard let blocks = raw as? [[String:Any]], blocks.count == 1, let calls = blocks[0]["calls"] as? [[String:Any]],
      calls.count == count, let last = calls.last else { throw WalletFailure.invalid }
    for call in calls {
      try require(call["status"] as? String == "0x1" && call["error"] == nil)
    }
    for approval in calls.dropLast() {
      let result = try rpcText(approval,"returnData")
      try require(try result == "0x" || decodePortfolioBalance(value:result) == "1")
    }
    let output = try decodePortfolioBalance(value:rpcText(last,"returnData"))
    try require(["deposit","withdraw","redeem"].contains(action) && output != "0")
    try require(try action == "withdraw" ? EarnValues.atLeast(bound,output) : EarnValues.atLeast(output,bound))
  }

  static func capacity(rpc: StoredTransferRPC, vault: String, owner: String, runtime: EarnVaultRuntimePolicy,
    pin: [String:Any], shares: String, action: String, amount: String) async throws -> (String,String,String) {
    func call(_ target: String, _ signature: String, _ args: String = "") async throws -> String {
      try await rpc.text("eth_call",[["from":owner,"to":target,"data":try selector(signature)+args],pin])
    }
    func uint(_ target: String, _ sig: String, _ args: String) async throws -> String {
      try decodePortfolioBalance(value:await call(target,sig,args))
    }
    func gate(_ sig: String, _ address: String) async throws -> Bool {
      let result = try await uint(vault,sig,EarnValues.addressWord(address))
      try require(result == "0" || result == "1")
      return result == "1"
    }
    let sendAssets = try await gate("canSendAssets(address)",runtime.router), receiveShares = try await gate("canReceiveShares(address)",owner)
    let sendShares = try await gate("canSendShares(address)",owner), receiveAssets = try await gate("canReceiveAssets(address)",owner)
    let adapter = try await call(vault,"liquidityAdapter()")
    try require(adapter.count == 66 && adapter.lowercased().hasPrefix("0x"+String(repeating:"0",count:24)))
    let address = "0x"+adapter.suffix(40)
    let deposit = sendAssets && receiveShares && action == "deposit" ? amount : "0"
    if address != "0x"+String(repeating:"0",count:40) {
      guard let hash = runtime.contractHashes[address.lowercased()] else { throw EarnFlowFailure.unsupportedExecutor }
      try require(try earnContractCodeHash(code:await rpc.text("eth_getCode",[address,pin])) == hash)
      if action == "deposit" { return (deposit,"0","0") }
      if !sendShares || !receiveAssets || amount == "0" { return (deposit,"0","0") }
      let word = try earnAmountWord(value:amount), who = try EarnValues.addressWord(owner)
      switch action {
      case "withdraw":
        let used = try await uint(vault,"withdraw(uint256,address,address)",word+who+who)
        try require(try used != "0" && EarnValues.atLeast(shares,used))
        return (deposit,amount,used)
      case "redeem":
        try require(try EarnValues.atLeast(shares,amount))
        let out = try await uint(vault,"redeem(uint256,address,address)",word+who+who)
        try require(out != "0")
        return (deposit,out,amount)
      default: throw WalletFailure.invalid
      }
    }
    if !sendShares || !receiveAssets || shares == "0" { return (deposit,"0","0") }
    let ownedAssets = try await uint(vault,"previewRedeem(uint256)",earnAmountWord(value:shares))
    let liquid = try await uint(runtime.token,"balanceOf(address)",EarnValues.addressWord(vault))
    if !FundingAtoms.less(liquid,ownedAssets) { return (deposit,ownedAssets,shares) }
    let partial = try await uint(vault,"convertToShares(uint256)",earnAmountWord(value:liquid))
    let redeem = FundingAtoms.less(partial,shares) ? partial : shares
    return (deposit,liquid,redeem)
  }
}

extension EarnGuardedVaultRPC {
  func simulateMorpho(descriptor: [String:Any], calls: [EarnExecutionCall], owner: String, action: String, bound: String,
    state: EarnGuardedVaultState) async throws {
    guard descriptor["family"] as? String == "morpho-v2", action != "private-return" else { return }
    try require(!calls.isEmpty && calls.count <= 3)
    let batch = calls.map { ["from":owner,"to":$0.to,"data":$0.data,"value":"0x0","gas":"0x"+String($0.gasLimit,radix:16)] }
    let block = "0x"+String(state.blockNumber,radix:16)
    let request: [String:Any] = ["blockStateCalls":[["calls":batch]],"validation":false]
    try await canonical(state.blockNumber,hash:state.blockHash)
    let response = try await rpc.call("eth_simulateV1",[request,block])
    try EarnMorpho.validateSimulation(response,count:calls.count,action:action,bound:bound)
    try await canonical(state.blockNumber,hash:state.blockHash)
  }
}

extension EarnGuardedVaultRPC {
  func morphoInventory(descriptor: [String:Any], ref: [String:Any], registry: String, owner: String, runtime: EarnVaultRuntimePolicy,
    api: ConfidentialBalance) async throws -> (assets:String,shares:String) {
    guard let chain = descriptor["chainId"] as? Int, descriptor["family"] as? String == "morpho-v2" else { throw WalletFailure.invalid }
    let head = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["latest",false]))
    let block = try rpcText(head,"number"), height = try EarnValues.uint(block), hash = try EarnValues.hash(rpcText(head,"hash"))
    let witness = try await api.withdrawalCapacity(["earnContractVersion":3,"vault":ref,"owners":[owner],
      "block":["number":String(height),"hash":hash],"sealedRegistryJson":registry])
    guard witness["earnContractVersion"] as? Int == 3, let returned = witness["vault"] as? [String:Any],
      NSDictionary(dictionary:ref).isEqual(to:returned), (witness["router"] as? String)?.lowercased() == runtime.router.lowercased(),
      let positions = witness["positions"] as? [[String:Any]], positions.count == 1, let hint = positions.first,
      hint["vaultId"] as? String == ref["vaultId"] as? String, hint["descriptorHash"] as? String == ref["descriptorHash"] as? String,
      hint["chainId"] as? Int == chain, (hint["owner"] as? String)?.lowercased() == owner.lowercased(),
      hint["blockNumber"] as? String == String(height), hint["blockHash"] as? String == hash,
      hint["assetDecimals"] as? Int == runtime.tokenDecimals, hint["shareDecimals"] as? Int == descriptor["shareDecimals"] as? Int
    else { throw WalletFailure.invalid }
    let shares = try FundingAtoms.validate(rpcText(hint,"redeemableShares"))
    let observed = try await state(descriptor:descriptor,owner:owner,runtime:runtime,action:"redeem",amountAtoms:shares,atBlock:block)
    try require(observed.blockHash == hash && observed.blockNumber == height)
    if shares == "0" || observed.redeemCapacityShares == "0" { return ("0","0") }
    try require(try EarnValues.atLeast(observed.redeemCapacityShares,shares))
    let liquid = try FundingAtoms.validate(rpcText(hint,"withdrawableAssets"))
    let assets = [observed.previewAtoms,observed.withdrawCapacityAssets,liquid].min(by:FundingAtoms.less)!
    try await canonical(height,hash:hash)
    return (assets,shares)
  }
}

extension EarnGuardedVaultRPC {
  /// Only a route-attributed transaction hash may be supplied. A balance delta cannot identify its source.
  func directGasDelivery(chain: Int, owner: String, hash: String, minimum: String, blockHash: String, blockNumber: String, quote: [String:Any]) async throws -> String {
    let txHash = try EarnValues.hash(hash), block = try EarnValues.hash(blockHash)
    guard let height = UInt64(try FundingAtoms.validate(blockNumber)), height > 0 else { throw WalletFailure.invalid }
    let network = try await rpc.text("eth_chainId",[])
    try require(try earnQuantityValue(value:network) == String(chain))
    let tx = try EarnValues.object(await rpc.call("eth_getTransactionByHash",[txHash]))
    let receipt = try EarnValues.object(await rpc.call("eth_getTransactionReceipt",[txHash]))
    try require(try EarnValues.hash(rpcText(tx,"hash")) == txHash && EarnValues.hash(rpcText(receipt,"transactionHash")) == txHash &&
      rpcText(tx,"input") == "0x" && rpcText(receipt,"status") == "0x1")
    let from = try rpcText(tx,"from").lowercased()
    _ = try EarnValues.addressWord(from)
    try require(try from != owner.lowercased() && rpcText(receipt,"from").lowercased() == from)
    for record in [tx,receipt] {
      try require(try rpcText(record,"to").lowercased() == owner.lowercased() && EarnValues.hash(rpcText(record,"blockHash")) == block &&
        EarnValues.uint(rpcText(record,"blockNumber")) == height)
    }
    let value = try earnQuantityValue(value:rpcText(tx,"value"))
    try require(try minimum != "0" && EarnValues.atLeast(value,minimum))
    guard let anchor = UInt64(try rpcText(quote,"referenceBlock")), height > anchor,
      let quotedAt = quote["observedAtMs"] as? UInt64 ?? quote["quoteCreatedAtMs"] as? UInt64, let response = quote["quoteResponse"] as? [String:Any],
      let terms = response["quote"] as? [String:Any] else { throw WalletFailure.invalid }
    let maximum = try FundingAtoms.validate(quote["maximumDestinationAtoms"] as? String ?? rpcText(terms,"amountOut"))
    try require(try EarnValues.atLeast(maximum,value))
    let anchorHash = try EarnValues.hash(rpcText(quote,"referenceHash"))
    try await canonical(anchor,hash:anchorHash)
    let trace = try EarnValues.object(await rpc.call("debug_traceTransaction",[txHash,["tracer":"callTracer","timeout":"5s"]]))
    try require(try trace["type"] as? String == "CALL" && trace["error"] == nil && (trace["calls"] == nil || (trace["calls"] as? [Any])?.isEmpty == true) &&
      rpcText(trace,"from").lowercased() == from && rpcText(trace,"to").lowercased() == owner.lowercased() && rpcText(trace,"input") == "0x" &&
      earnQuantityValue(value:rpcText(trace,"value")) == value)
    let pinned = try EarnValues.pinned(block)
    try require(try await rpc.text("eth_getCode",[owner,pinned]) == "0x")
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["0x"+String(height,radix:16),false]))
    let final = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["finalized",false]))
    try require(try EarnValues.hash(rpcText(canonical,"hash")) == block && EarnValues.uint(rpcText(canonical,"number")) == height &&
      (canonical["transactions"] as? [String])?.contains(where:{$0.lowercased() == txHash}) == true &&
      EarnValues.uint(rpcText(final,"number")) >= height)
    let timestamp = try EarnValues.uint(rpcText(canonical,"timestamp"))
    try require(timestamp <= UInt64.max / 1000 && timestamp*1000 >= quotedAt-min(1000,quotedAt) && timestamp*1000 <= now()+5000)
    try await self.canonical(height,hash:block)
    try await self.canonical(anchor,hash:anchorHash)
    return value
  }
}
