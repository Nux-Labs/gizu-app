import Foundation

/// Public source observation on Account 1's fixed chain, independently of the destination vault.
internal struct EarnSourceRPC {
  static let entryPoint = "0x4337084d9e255ff0702461cf8895ce9e3b5ff108"
  static let implementation = "0xe6cae83bde06e4c305530e199d7217f42808555b"
  static let paymaster = "0x888888888888ec68a58ab8094cc1ad20ba3d2402"
  static let permitEntryPoint = "0x0000000071727de22e5e9d8baf0edac6f37da032"
  let chain: Int
  let rpc: StoredTransferRPC
  var now: () -> UInt64 = { UInt64(Date().timeIntervalSince1970) }

  static func topic(_ signature: String) throws -> String {
    try earnContractCodeHash(code:"0x" + Data(signature.utf8).map { String(format:"%02x",$0) }.joined())
  }
  static func quantity(_ decimal: String) throws -> String {
    let raw = try earnAmountWord(value:decimal).drop(while: { $0 == "0" })
    return "0x" + (raw.isEmpty ? "0" : String(raw))
  }
  func head() async throws -> [String:Any] {
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId",[])) == String(chain))
    let block = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["latest",false]))
    let timestamp = try EarnValues.uint(rpcText(block,"timestamp")), at = now()
    try require(timestamp <= at + 5 && at <= timestamp + 60)
    return block
  }
  func checkBlock(_ header: [String:Any]) async throws {
    let expected = try EarnValues.hash(rpcText(header,"hash")), height = try rpcText(header,"number")
    let block = try EarnValues.object(await rpc.call("eth_getBlockByNumber",[height,false]))
    try require(try EarnValues.hash(rpcText(block,"hash")) == expected && rpcText(block,"number") == height)
  }
  func call(_ to: String, _ data: String, _ pin: [String:Any]) async throws -> String {
    try await rpc.text("eth_call",[["to":to,"data":data],pin])
  }
  func uint(_ to: String, _ data: String, _ pin: [String:Any]) async throws -> String {
    try decodePortfolioBalance(value:await call(to,data,pin))
  }
  func code(_ address: String, _ pin: [String:Any]) async throws -> String {
    let code = try await rpc.text("eth_getCode",[address,pin])
    try require(code != "0x")
    return try earnContractCodeHash(code:code)
  }
  func state(owner: String, recipient: String, reviewed: EarnGuardedVaultState? = nil, robinhoodDeposit: String? = nil) async throws -> NativeSponsoredState {
    try require(([143,8453,42161].contains(chain) && robinhoodDeposit == nil) || (chain == 4663 && robinhoodDeposit != nil))
    let header: [String:Any]
    if let reviewed {
      try require(reviewed.chainId == UInt64(chain))
      header = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["0x"+String(reviewed.blockNumber,radix:16),false]))
      try require(try rpcText(header,"hash").lowercased() == reviewed.blockHash && rpcText(header,"parentHash").lowercased() == reviewed.parentHash)
    } else { header = try await head() }
    let token = try chain == 4663 ? SwapChain.robinhood.payoutToken : fundingUsdc(chain)
    let hash = try EarnValues.hash(rpcText(header,"hash")), pin = try EarnValues.pinned(hash)
    let ownerWord = try EarnValues.addressWord(owner), zero = String(repeating:"0",count:64)
    let opNonce = try await uint(Self.entryPoint,"0x35567e1a" + ownerWord + zero,pin)
    let nonce = try EarnValues.uint(await rpc.text("eth_getTransactionCount",[owner,pin]))
    try require(try EarnValues.uint(await rpc.text("eth_getTransactionCount",[owner,"pending"])) == nonce)
    let balance = try await uint(token,"0x70a08231" + ownerWord,pin)
    let allowance = try await uint(token,"0xdd62ed3e" + ownerWord + EarnValues.addressWord(Self.paymaster),pin)
    try require(try await uint(token,"0x313ce567",pin) == "6")
    let sender = try await rpc.text("eth_getCode",[owner,pin]), target = try await rpc.text("eth_getCode",[recipient,pin])
    let tokenHash = try await code(token,pin), pm = try await code(Self.paymaster,pin), impl = try await code(Self.implementation,pin)
    let ep = try await code(Self.entryPoint,pin)
    var shares = "0", preview = "0", redeem = "0", vaultHash = "0x" + zero, routerHash = vaultHash
    if let amount = robinhoodDeposit {
      let vault = EarnValues.robinhoodVault
      try require(try await call(vault,"0x38d52e0f",pin).lowercased() == "0x" + EarnValues.addressWord(token))
      shares = try await uint(vault,"0x70a08231" + ownerWord,pin)
      preview = try await uint(vault,"0xef8b30f7" + earnAmountWord(value:amount),pin)
      redeem = try await uint(vault,"0xd905777e" + ownerWord,pin)
      vaultHash = try await code(vault,pin)
      routerHash = try await code(EarnValues.robinhoodRouter,pin)
    }
    try await checkBlock(header)
    return try .init(chainId:UInt64(chain),owner:owner,observedAt:now(),blockNumber:EarnValues.uint(rpcText(header,"number")),
      blockHash:hash,parentHash:EarnValues.hash(rpcText(header,"parentHash")),entryPointNonce:Self.quantity(opNonce),
      transactionNonce:nonce,latestTransactionNonce:nonce,tokenBalanceAtoms:balance,paymasterAllowanceAtoms:allowance,shares:shares,
      previewDepositShares:preview,maxRedeemShares:redeem,vaultAsset:token,tokenDecimals:6,senderCode:sender,recipientCode:chain == 4663 ? "0x" : target,
      baseFeeWei:earnQuantityValue(value:rpcText(header,"baseFeePerGas")),tokenCodeHash:tokenHash,paymasterCodeHash:pm,
      implementationCodeHash:impl,entryPointCodeHash:ep,vaultCodeHash:vaultHash,routerCodeHash:routerHash)
  }
  /// Provider/delegation work may outlive the signing freshness window. Refresh observations
  /// while retaining the source authority and operation lane selected before that work.
  func preparationState(initial: NativeSponsoredState, owner: String, recipient: String) async throws -> NativeSponsoredState {
    let fresh = try await state(owner:owner,recipient:recipient)
    try require(fresh.chainId == initial.chainId && fresh.owner.lowercased() == initial.owner.lowercased() &&
      fresh.entryPointNonce == initial.entryPointNonce && fresh.transactionNonce == initial.transactionNonce &&
      fresh.latestTransactionNonce == initial.latestTransactionNonce && fresh.tokenDecimals == initial.tokenDecimals)
    let previous = [initial.senderCode,initial.recipientCode,initial.vaultAsset,initial.tokenCodeHash,
      initial.paymasterCodeHash,initial.implementationCodeHash,initial.entryPointCodeHash,initial.vaultCodeHash,initial.routerCodeHash]
    let current = [fresh.senderCode,fresh.recipientCode,fresh.vaultAsset,fresh.tokenCodeHash,
      fresh.paymasterCodeHash,fresh.implementationCodeHash,fresh.entryPointCodeHash,fresh.vaultCodeHash,fresh.routerCodeHash]
    try require(previous.map { $0.lowercased() } == current.map { $0.lowercased() })
    return fresh
  }

  func permitState(owner: String, prepared: [String:Any]) async throws -> [String:Any] {
    try require(chain == 43114)
    let header = try await head(), hash = try EarnValues.hash(rpcText(header,"hash")), pin = try EarnValues.pinned(hash)
    let token = try fundingUsdc(chain), query = try EarnFlowHost.object(avalanchePermitCompanionQuery(owner:owner))
    func abiAddress(_ value: String) throws -> String {
      _ = try EarnValues.hash(value)
      try require(value.hasPrefix("0x" + String(repeating:"0",count:24)))
      return "0x" + value.suffix(40).lowercased()
    }
    let factory = try rpcText(query,"to")
    let companion = try abiAddress(await call(factory,rpcText(query,"data"),pin))
    let companionCode = try await rpc.text("eth_getCode",[companion,pin]), ownerWord = try EarnValues.addressWord(owner)
    let pins = ["implementation":"0x0000B1c01cB3b5770D8806f0D214d50131a08a5B","factory":"0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53",
      "bootstrap":"0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6","validator":"0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
      "entryPoint":Self.permitEntryPoint,"paymaster":"0x00e13d60ac6d8DBC9786f77ef9F6696e8E2a075F"]
    var hashes = [String:String]()
    for (name,address) in pins { hashes[name] = try await code(address,pin) }
    guard let decimals = Int(try await uint(token,"0x313ce567",pin)), decimals == 6 else { throw WalletFailure.invalid }
    var state: [String:Any] = ["chainId":chain,"owner":owner,"observedAt":now(),"blockNumber":try EarnValues.uint(rpcText(header,"number")),
      "blockHash":hash,"parentHash":try EarnValues.hash(rpcText(header,"parentHash")),"tokenBalanceAtoms":try await uint(token,"0x70a08231" + ownerWord,pin),
      "tokenDecimals":decimals,"permitNonce":try await uint(token,Self.topic("nonces(address)").prefix(10) + ownerWord,pin),
      "domainSeparator":try EarnValues.hash(await call(token,"0x3644e515",pin)),"companion":companion,"companionCode":companionCode,
      "factoryImplementation":try abiAddress(await call(factory,String(Self.topic("ACCOUNT_IMPLEMENTATION()").prefix(10)),pin)),
      "contractCodeHashes":hashes]
    if companionCode != "0x" {
      state["companionImplementation"] = try abiAddress(await rpc.text("eth_getStorageAt",[companion,
        "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",pin]))
      state["validatorOwner"] = try abiAddress(await call(pins["validator"]!, Self.topic("getOwner(address)").prefix(10) + EarnValues.addressWord(companion),pin))
    }
    guard let quote = prepared["quote"] as? [String:Any], let ops = quote["userOps"] as? [[String:Any]], ops.count == 3 else { throw WalletFailure.invalid }
    var nonces = [String]()
    for op in ops {
      guard let u = op["userOp"] as? [String:Any] else { throw WalletFailure.invalid }
      let raw = try earnAmountWord(value:rpcText(u,"nonce"))
      let key = String(repeating:"0",count:16) + raw.prefix(48)
      nonces.append(try await uint(Self.permitEntryPoint,"0x35567e1a" + EarnValues.addressWord(companion) + key,pin))
    }
    state["userOperationNonces"] = nonces
    try await checkBlock(header)
    return state
  }

  static func operationLogs(_ logs: [[String:Any]], hash: String) throws -> [[String:Any]] {
    let before = try topic("BeforeExecution()"), event = try topic("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)")
    var start: Int?, result: [[String:Any]]?, seen = Set<String>()
    for (i,log) in logs.enumerated() {
      guard let address = log["address"] as? String else { throw WalletFailure.invalid }
      if address.lowercased() != entryPoint { continue }
      guard let topics = log["topics"] as? [String] else { throw WalletFailure.invalid }
      if topics.first?.lowercased() == before {
        try require(start == nil && topics.count == 1 && log["data"] as? String == "0x")
        start = i + 1
      } else if topics.first?.lowercased() == event {
        guard let from = start, topics.count == 4 else { throw WalletFailure.invalid }
        let id = try EarnValues.hash(topics[1])
        try require(seen.insert(id).inserted)
        if id == hash { result = Array(logs[from...i]) }
        start = i + 1
      }
    }
    guard let result else { throw WalletFailure.invalid }
    return result
  }

  static func effects(logs: [[String:Any]], hash: String, proposal: [String:Any], reported: [String:Any], paymasterData: String, sourceTransfer: Bool = true) throws -> (success: Bool, fee: String) {
    try require(logs.count <= 4096)
    let owner = try "0x" + EarnValues.addressWord(rpcText(proposal,"expectedFrom"))
    let recipient = try "0x" + EarnValues.addressWord(rpcText(proposal,"recipient"))
    let pm = try "0x" + EarnValues.addressWord(paymaster), token = try rpcText(proposal,"token").lowercased()
    guard paymasterData.hasPrefix("0x"), [366,368].contains(paymasterData.count) else { throw WalletFailure.invalid }
    let raw = paymasterData.dropFirst(2).lowercased()
    func bytes(_ start: Int, _ count: Int) -> String { "0x" + raw.dropFirst(2*start).prefix(2*count) }
    let rate = try decodePortfolioBalance(value:bytes(50,32))
    let treasury = try "0x" + EarnValues.addressWord(bytes(98,20))
    try require(["0x02","0x03"].contains(bytes(0,1)) && bytes(1,1) == "0x00" && bytes(14,20) == token && rate != "0" &&
      treasury != owner && treasury != recipient && treasury != "0x" + String(repeating:"0",count:64))
    let sponsored = try topic("UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)")
    var charged: String?
    let op = try topic("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"), transfer = try topic("Transfer(address,address,uint256)")
    func words(_ log: [String:Any], _ n: Int) throws -> [String] {
      let data = try rpcText(log,"data")
      try require(data.hasPrefix("0x") && data.count == 2 + n * 64 && log["removed"] as? Bool != true)
      return try (0..<n).map { try decodePortfolioBalance(value:"0x" + data.dropFirst(2 + $0 * 64).prefix(64)) }
    }
    var operation: [String]?, paid = [String](), delivered = [String]()
    for log in logs {
      guard let topics = (log["topics"] as? [String])?.map({ $0.lowercased() }) else { throw WalletFailure.invalid }
      let address = try rpcText(log,"address").lowercased()
      if address == entryPoint && topics.count == 4 && topics[0] == op && topics[2] == owner {
        try require(operation == nil && topics[1] == hash && topics[3] == pm)
        operation = try words(log,4)
      }
      if address == paymaster && topics.first == sponsored {
        guard topics.count == 3, topics[1] == hash, topics[2] == owner, charged == nil else { throw WalletFailure.invalid }
        let parts = try words(log,4)
        try require(try parts[0] == "1" && parts[1] == decodePortfolioBalance(value:"0x" + EarnValues.addressWord(token)) && parts[3] == rate)
        charged = parts[2]
      }
      if address == token && topics.count == 3 && topics[0] == transfer {
        let value = try words(log,1)[0]
        if topics[1] == owner && topics[2] == treasury { try require(charged == nil); paid.append(value) }
        else if topics[1] == owner && topics[2] == recipient { delivered.append(value) }
        else if sourceTransfer && topics[1] == owner { throw WalletFailure.invalid }
      }
    }
    guard let operation, ["0","1"].contains(operation[1]), let success = reported["success"] as? Bool,
      success == (operation[1] == "1"), operation[0] == (try earnQuantityValue(value:rpcText(proposal,"nonce"))),
      operation[2] == (try earnQuantityValue(value:rpcText(reported,"actualGasCost"))),
      operation[3] == (try earnQuantityValue(value:rpcText(reported,"actualGasUsed"))) else { throw WalletFailure.invalid }
    if success && sourceTransfer { try require(try delivered == [rpcText(proposal,"amountAtoms")]) }
    let fee = try earnAmountSum(values:paid)
    try require(fee != "0" && fee == charged)
    try require(try EarnValues.atLeast(rpcText(proposal,"maximumTokenFeeAtoms"),fee))
    return (success,fee)
  }
}

extension EarnSourceRPC {
  static func matchSigned(_ saved: [String:Any], _ received: [String:Any]) throws {
    func number(_ value: Any?) throws -> UInt64 {
      if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.int64Value >= 0 { return n.uint64Value }
      guard let s = value as? String, s.hasPrefix("0x"), let n = UInt64(s.dropFirst(2), radix:16) else { throw WalletFailure.invalid }
      return n
    }
    for (field,value) in saved {
      if field == "eip7702Auth" {
        guard let actual = received[field] else { continue }
        guard let want = value as? [String:Any], let got = actual as? [String:Any] else { throw WalletFailure.invalid }
        for key in want.keys {
          if ["nonce","chainId","yParity"].contains(key) { try require(try number(want[key]) == number(got[key])) }
          else { try require(try rpcText(want,key).lowercased() == rpcText(got,key).lowercased()) }
        }
      } else { try require(try rpcText(saved,field).lowercased() == rpcText(received,field).lowercased()) }
    }
  }

  func finalizedReceipt(_ tx: String) async throws -> [String:Any]? {
    guard let receipt = try await rpc.call("eth_getTransactionReceipt",[tx]) as? [String:Any] else { return nil }
    try require(try EarnValues.hash(rpcText(receipt,"transactionHash")) == tx)
    let height = try rpcText(receipt,"blockNumber"), hash = try EarnValues.hash(rpcText(receipt,"blockHash"))
    let block = try EarnValues.object(await rpc.call("eth_getBlockByNumber",[height,false]))
    let final = try EarnValues.object(await rpc.call("eth_getBlockByNumber",["finalized",false]))
    guard try EarnValues.hash(rpcText(block,"hash")) == hash, try EarnValues.uint(rpcText(final,"number")) >= EarnValues.uint(height),
      (block["transactions"] as? [String])?.contains(where:{ $0.lowercased() == tx }) == true else { return nil }
    return receipt
  }

  func reconcile(_ record: EarnSourceRecord, api: ConfidentialBalance) async throws -> [String:Any]? {
    guard let raw = record.signed, let id = record.operationHash else { throw WalletFailure.invalid }
    let hash = try EarnValues.hash(id), signed = try EarnFlowHost.object(raw), proposal = try EarnFlowHost.object(record.proposal)
    let actualChain = try earnQuantityValue(value:await rpc.text("eth_chainId",[]))
    try require(chain == record.chain && actualChain == String(chain))
    if chain == 43114 {
      let prepared = try EarnValues.object(signed["prepared"] as Any), unsigned = try EarnFlowHost.object(record.unsigned)
      try require(try EarnFlowHost.encode(prepared) == EarnFlowHost.encode(unsigned))
      var report = try EarnValues.object(await api.sourceRelay(chain:chain,method:"receipt",params:[["prepared":prepared,"quoteHash":hash]]))
      guard report["version"] as? Int == 3, report["transport"] as? String == "biconomy-permit", report["sourceChainId"] as? Int == chain,
        try EarnValues.hash(rpcText(report,"quoteHash")) == hash, let reported = report["receipts"] as? [[String:Any]],
        reported.count <= 3 else { throw WalletFailure.invalid }
      var receipts = [[String:Any]](), seen = Set<String>()
      for r in reported {
        let tx = try EarnValues.hash(rpcText(r,"transactionHash"))
        try require(seen.insert(tx).inserted)
        guard var actual = try await finalizedReceipt(tx) else { return nil }
        guard var logs = actual["logs"] as? [[String:Any]], logs.count <= 512 else { throw WalletFailure.invalid }
        for i in logs.indices { logs[i]["logIndex"] = try EarnValues.uint(rpcText(logs[i],"logIndex")) }
        actual["logs"] = logs
        receipts.append(actual)
      }
      report["receipts"] = receipts
      let proof = try EarnFlowHost.object(avalanchePermitReceipt(preparedJson:record.unsigned,receiptJson:EarnFlowHost.encode(report)))
      guard proof["cleanupComplete"] as? Bool == true, ["confirmed","refunded","failed"].contains(proof["status"] as? String ?? "") else { return nil }
      for r in receipts { try await checkBlock(["hash":rpcText(r,"blockHash"),"number":rpcText(r,"blockNumber")]) }
      return proof
    }
    guard let origin = try await userOperationOrigin(signed:signed,hash:hash,owner:rpcText(proposal,"expectedFrom"),
      nonce:rpcText(proposal,"nonce"),api:api) else { return nil }
    let (reported,scope,tx,block,height) = (origin.report,origin.logs,origin.tx,origin.block,origin.height)
    let effects = try Self.effects(logs:scope,hash:hash,proposal:proposal,reported:reported,paymasterData:rpcText(signed,"paymasterData"))
    if let authorization = record.authorization {
      let a = try EarnFlowHost.object(authorization), owner = try rpcText(proposal,"expectedFrom"), pin = try EarnValues.pinned(block)
      let code = try await rpc.text("eth_getCode",[owner,pin]).lowercased(), nonce = try await rpc.text("eth_getTransactionCount",[owner,pin])
      guard code == "0xef0100" + Self.implementation.dropFirst(2), let n = a["nonce"] as? UInt64,
        try EarnValues.uint(nonce) > n else { throw WalletFailure.invalid }
    }
    try await checkBlock(["hash":block,"number":height])
    return ["status":effects.success ? "confirmed" : "failed","transactionHash":tx,"blockHash":block,"blockNumber":height,
      "feeAtoms":effects.fee,"amountAtoms":try rpcText(proposal,"amountAtoms"),"userOperationHash":hash]
  }
  func userOperationOrigin(signed:[String:Any],hash:String,owner:String,nonce:String,api:ConfidentialBalance) async throws ->
    (report:[String:Any],logs:[[String:Any]],tx:String,block:String,height:String)? {
    guard let reported = try await api.sourceRelay(chain:chain,method:"eth_getUserOperationReceipt",params:[hash]) as? [String:Any],
      let known = try await api.sourceRelay(chain:chain,method:"eth_getUserOperationByHash",params:[hash]) as? [String:Any] else { return nil }
    try Self.matchSigned(signed,EarnValues.object(known["userOperation"] as Any))
    try require(try rpcText(known,"entryPoint").lowercased() == Self.entryPoint && rpcText(reported,"entryPoint").lowercased() == Self.entryPoint &&
      EarnValues.hash(rpcText(reported,"userOpHash")) == hash && rpcText(reported,"sender").lowercased() == owner.lowercased() &&
      earnQuantityValue(value:rpcText(reported,"nonce")) == earnQuantityValue(value:nonce))
    let reportedReceipt = try EarnValues.object(reported["receipt"] as Any), tx = try EarnValues.hash(rpcText(reportedReceipt,"transactionHash"))
    guard let receipt = try await finalizedReceipt(tx) else { return nil }
    let block = try EarnValues.hash(rpcText(receipt,"blockHash")), height = try rpcText(receipt,"blockNumber")
    guard let logs = receipt["logs"] as? [[String:Any]], try rpcText(receipt,"status") == "0x1",
      try EarnValues.hash(rpcText(reportedReceipt,"blockHash")) == block, try rpcText(reportedReceipt,"blockNumber") == height else { throw WalletFailure.invalid }
    let transaction = try EarnValues.object(await rpc.call("eth_getTransactionByHash",[tx]))
    try require(try rpcText(transaction,"to").lowercased() == Self.entryPoint && EarnValues.hash(rpcText(transaction,"blockHash")) == block &&
      EarnValues.hash(rpcText(transaction,"hash")) == tx && EarnValues.hash(rpcText(known,"transactionHash")) == tx)
    let scope = try Self.operationLogs(logs,hash:hash)
    return (reported,scope,tx,block,height)
  }

}
