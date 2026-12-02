import XCTest

@testable import GizuStoredSignerNative

private final class VaultStateRPC: StoredTransferRPC {
  var failure = ""
  let hash = "0x" + String(repeating: "11", count: 32)
  var pins: [[String: Any]] = []
  func call(_ method: String, _ params: [Any]) async throws -> Any {
    if method == "eth_getBlockByNumber" {
      return [
        "timestamp": failure == "stale" ? "0x1" : "0x3e8", "number": "0x64",
        "hash": failure == "reorg" && params[0] as? String != "latest"
          ? "0x" + String(repeating: "33", count: 32) : hash,
        "parentHash": "0x" + String(repeating: "22", count: 32), "baseFeePerGas": "0x1",
      ]
    }
    throw WalletFailure.invalid
  }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    if method == "eth_chainId" { return failure == "chain" ? "0x8f" : "0x1" }
    if params.count > 1, let pin = params[1] as? [String: Any] { pins.append(pin) }
    switch method {
    case "eth_getTransactionCount": return "0x4"
    case "eth_getBalance": return failure == "quantity" ? "0x00" : "0x1"
    case "eth_getCode":
      return params[0] as? String == EarnValues.router && failure == "code" ? "0x" : "0x6000"
    case "eth_call":
      let query = params[0] as! [String: String]
      if query["data"] == "0x38d52e0f" {
        return "0x" + (try EarnValues.addressWord(EarnValues.usdc))
      }
      return "0x" + (try earnAmountWord(value: query["data"] == "0x313ce567" ? "6" : "1000000"))
    default: throw WalletFailure.invalid
    }
  }
}
final class EarnVaultRPCTests: XCTestCase {
  func testCanonicalReviewReferenceChecksBothHeightsAndRejectsReorg() async throws {
    let base = VaultStateRPC()
    var current = try await EarnVaultStateLoader(rpc: base, now: { 1000 }).load(
      owner: EarnValues.router, kind: "vaultDeposit", amount: "1000000")
    current.blockNumber = 103
    current.blockHash = "0x" + String(repeating: "44", count: 32)
    let rpc = VaultReferenceRPC(reviewedHash: base.hash, currentHash: current.blockHash)
    let reference = try await loadEarnGasReference(
      rpc: rpc, reviewedNumber: 100, reviewedHash: base.hash, current: current,
      nowMillis: { 1_000_000 })
    XCTAssertEqual(rpc.heights, ["0x64", "0x67"])
    XCTAssertEqual(reference.reviewedBlockNumber, 100)
    XCTAssertEqual(reference.currentBlockNumber, 103)
    XCTAssertEqual(reference.observedAtMs, 1_000_000)
    for failure in ["chain", "height", "reviewed", "current"] {
      rpc.failure = failure
      do {
        _ = try await loadEarnGasReference(
          rpc: rpc, reviewedNumber: 100, reviewedHash: base.hash, current: current)
        XCTFail(failure)
      } catch {}
    }
  }
  func testStateUsesPinnedReadsAndRejectsBadChainStaleBlockMissingCodeAndReorg() async throws {
    let rpc = VaultStateRPC()
    let loader = EarnVaultStateLoader(rpc: rpc, now: { 1000 })
    let state = try await loader.load(
      owner: EarnValues.router, kind: "vaultDeposit", amount: "1000000")
    XCTAssertEqual(state.chainId, 1)
    XCTAssertEqual(state.tokenDecimals, 6)
    XCTAssertEqual(state.usdcBalanceAtoms, "1000000")
    XCTAssertGreaterThan(rpc.pins.count, 10)
    XCTAssertTrue(
      rpc.pins.allSatisfy {
        $0["blockHash"] as? String == rpc.hash && $0["requireCanonical"] as? Bool == true
      })
    for failure in ["chain", "stale", "code", "quantity", "reorg"] {
      rpc.failure = failure
      do {
        _ = try await loader.load(owner: EarnValues.router, kind: "vaultDeposit", amount: "1000000")
        XCTFail(failure)
      } catch {}
    }
  }
  func testNullOnlyAcceptedForMissingTransactionsAndReceipts() async throws {
    let transport = NativeMainnetPortfolioRPC(
      network: .ethereum,
      post: { _ in
        try JSONSerialization.data(withJSONObject: [
          ["jsonrpc": "2.0", "id": 1, "result": NSNull()]
        ])
      })
    for method in ["eth_getTransactionReceipt", "eth_getTransactionByHash"] {
      let result = try await transport.calls([PortfolioRequest(method: method, params: [])])
      XCTAssertTrue(result[0] is NSNull)
    }
    do {
      _ = try await transport.calls([PortfolioRequest(method: "eth_getBalance", params: [])])
      XCTFail()
    } catch {}
  }
}

private final class VaultReferenceRPC: StoredTransferRPC {
  let reviewedHash: String
  let currentHash: String
  var heights: [String] = []
  var failure = ""
  init(reviewedHash: String, currentHash: String) {
    self.reviewedHash = reviewedHash
    self.currentHash = currentHash
  }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    try require(method == "eth_chainId")
    return failure == "chain" ? "0x8f" : "0x1"
  }
  func call(_ method: String, _ params: [Any]) async throws -> Any {
    try require(method == "eth_getBlockByNumber")
    let height = params[0] as! String
    heights.append(height)
    var hash = height == "0x64" ? reviewedHash : currentHash
    if failure == "reviewed" && height == "0x64" || failure == "current" && height == "0x67" {
      hash = "0x" + String(repeating: "99", count: 32)
    }
    return ["number": failure == "height" ? "0x1" : height, "hash": hash]
  }
}

func controlledVaultRuntime() -> EarnVaultRuntimePolicy {
  let token = "0x" + String(repeating: "33", count: 20)
  let router = "0x" + String(repeating: "44", count: 20)
  let factory = "0x" + String(repeating: "55", count: 20)
  let hash = try! earnContractCodeHash(code: "0x6000")
  return EarnVaultRuntimePolicy(token: token, tokenDecimals: 6, shareDecimals: 18, router: router, gasSymbol: "ETH", gasDecimals: 18, gasContracts: [], factory: factory,
    factoryContainsSelector: "0x12345678", contractHashes: [token: hash, router: hash, factory: hash],
    allowedVaultRuntimeHashes: [hash])
}

private final class ControlledRuntimeRPC: StoredTransferRPC {
  let chain: Int
  let blockHash = "0x" + String(repeating: "11", count: 32)
  var reorg = false
  var replacedRouter = false
  var member = true
  var implementation: String?
  init(_ chain: Int) { self.chain = chain }
  func call(_ method: String, _ params: [Any]) async throws -> Any {
    guard method == "eth_getBlockByNumber" else { throw WalletFailure.invalid }
    let hash = reorg && params[0] as? String != "latest" ? "0x" + String(repeating: "22", count: 32) : blockHash
    return ["number": "0x20", "hash": hash]
  }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    if method == "eth_chainId" { return "0x" + String(chain, radix: 16) }
    if method == "eth_getStorageAt" {
      guard let implementation, let pin = params[2] as? [String: Any], pin["blockHash"] as? String == blockHash else { throw WalletFailure.invalid }
      return "0x" + (try EarnValues.addressWord(implementation))
    }
    guard let pin = params[1] as? [String: Any],
      pin["blockHash"] as? String == blockHash, pin["requireCanonical"] as? Bool == true
    else { throw WalletFailure.invalid }
    let policy = controlledVaultRuntime()
    if method == "eth_getCode" {
      return replacedRouter && params[0] as? String == policy.router ? "0x1234" : "0x6000"
    }
    guard method == "eth_call", let query = params[0] as? [String: String] else { throw WalletFailure.invalid }
    if query["data"] == "0x38d52e0f" { return "0x" + (try EarnValues.addressWord(policy.token)) }
    if query["data"] == "0x313ce567" {
      return "0x" + (try earnAmountWord(value: query["to"] == policy.token ? "6" : "18"))
    }
    guard query["to"] == policy.factory, query["data"]?.hasPrefix(policy.factoryContainsSelector) == true
    else { throw WalletFailure.invalid }
    return "0x" + (try earnAmountWord(value: member ? "1" : "0"))

  }
}

extension EarnVaultRPCTests {
  func testRuntimeAdmissionPinsAllChainsAndRejectsReorgOrSubstitution() async throws {
    let address = "0x" + String(repeating: "11", count: 20)
    let policy = controlledVaultRuntime()
    for chain in [1, 143, 4663, 8453, 42161, 43114] {
      let rpc = ControlledRuntimeRPC(chain)
      let verifier = EarnVaultRuntimeVerifier(rpc: rpc)
      _ = try EarnVaultRuntimeVerifier.network(chain)
      try await verifier.verify(chain: chain, vault: address, policy: policy)
      try await verifier.verify(chain: chain, vault: "0x" + String(repeating: "22", count: 20), policy: policy)
      rpc.replacedRouter = true
      do {
        try await verifier.verify(chain: chain, vault: address, policy: policy)
        XCTFail("Changed runtime accepted")
      } catch WalletFailure.invalid {}
      rpc.replacedRouter = false
      rpc.member = false
      do {
        try await verifier.verify(chain: chain, vault: address, policy: policy)
        XCTFail("Unregistered factory target accepted")
      } catch WalletFailure.invalid {}
      rpc.member = true
      rpc.reorg = true
      do {
        try await verifier.verify(chain: chain, vault: address, policy: policy)
        XCTFail("Reorg accepted")
      } catch WalletFailure.invalid {}
    }
  }
}

extension EarnVaultRPCTests {
  func testWithdrawableCapacityUsesCanonicalShareAndAssetLimits() async throws {
    final class CapacityRPC: StoredTransferRPC {
      let hash = "0x" + String(repeating: "ab", count: 32)
      func call(_ method: String, _ params: [Any]) async throws -> Any { ["number": "0x44", "hash": hash] }
      func text(_ method: String, _ params: [Any]) async throws -> String {
        if method == "eth_chainId" { return "0x2105" }
        guard let query = params[0] as? [String: String], let data = query["data"],
          let pin = params[1] as? [String: Any], pin["blockHash"] as? String == hash else { throw WalletFailure.invalid }
        let amount: String
        switch String(data.prefix(10)) {
        case "0x70a08231": amount = "200"
        case "0xd905777e": amount = "120"
        case "0x4cdad506": amount = "80"
        case "0xce96cb77": amount = "80"
        default: throw WalletFailure.invalid
        }
        return "0x" + (try earnAmountWord(value: amount))
      }
    }
    let descriptor: [String: Any] = ["family": "erc4626", "chainId": 8453, "address": "0x" + String(repeating: "11", count: 20)]
    let result = try await EarnVaultRuntimeVerifier(rpc: CapacityRPC()).capacity(descriptor: descriptor, owner: "0x" + String(repeating: "22", count: 20))
    XCTAssertEqual(result.assets, "80")
    XCTAssertEqual(result.shares, "120")
  }
}

extension EarnVaultRPCTests {
  func testGuardedExitReceiptRequiresExactIndexedOwnerUnderlyingAndBounds() throws {
    func address(_ c: String) -> String { "0x" + String(repeating: c, count: 40) }
    let owner = address("1"), vault = address("2"), token = address("3"), router = address("4")
    let hash = "0x" + String(repeating: "ab", count: 32)
    let step = EarnVaultStep(EarnExecutionCall(to: router, data: "0x", valueWei: "0", nonce: 7, gasLimit: 100000,
      maxFeePerGasWei: "2", priorityFeePerGasWei: "1"), index: 0)
    let call = EarnGuardedSignedCall(step: step, action: "withdraw", owner: owner, vault: vault, token: token, router: router,
      reviewHash: hash, operationId: "exit_0", planRevision: 1, receiptEnvelope: "opaque", exact: "100", bound: "110", routerCall: true)
    func event(_ target: String, _ signature: String, _ parties: [String], _ amounts: [String]) throws -> [String: Any] {
      let topic = try earnContractCodeHash(code: "0x" + Data(signature.utf8).map { String(format: "%02x", $0) }.joined())
      return ["address": target, "topics": try [topic] + parties.map { "0x" + (try EarnValues.addressWord($0)) },
        "data": try "0x" + amounts.map { try earnAmountWord(value: $0) }.joined()]
    }
    func receipt(_ receiver: String, shares: String = "105", transfer: String = "100") throws -> [String: Any] {
      ["transactionHash": hash, "logs": [
        try event(vault, "Withdraw(address,address,address,uint256,uint256)", [router, owner, owner], ["100", shares]),
        try event(token, "Transfer(address,address,uint256)", [vault, receiver], [transfer])]]
    }
    for chain in [1, 143, 4663, 8453, 42161, 43114] {
      let evidence = try XCTUnwrap(EarnGuardedVaultRPC.events(call, receipt: receipt(owner), chainId: chain))
      XCTAssertEqual(evidence["receivedAssetsAtoms"] as? String, "100")
      XCTAssertEqual(evidence["burnedSharesAtoms"] as? String, "105")
      XCTAssertEqual(evidence["receiptEnvelope"] as? String, "opaque")
      XCTAssertThrowsError(try EarnGuardedVaultRPC.events(call, receipt: receipt(router), chainId: chain))
      XCTAssertThrowsError(try EarnGuardedVaultRPC.events(call, receipt: receipt(owner, shares: "111"), chainId: chain))
      XCTAssertThrowsError(try EarnGuardedVaultRPC.events(call, receipt: receipt(owner, transfer: "99"), chainId: chain))
    }
  }
}

extension EarnVaultRPCTests {
  func testStandaloneVaultAndEIP1967ImplementationUseSignedCanonicalEvidence() async throws {
    let rpc = ControlledRuntimeRPC(143), verifier = EarnVaultRuntimeVerifier(rpc: rpc)
    let policy = controlledVaultRuntime(), vault = "0x" + String(repeating:"11", count:20)
    let hash = try earnContractCodeHash(code:"0x6000"), implementation = "0x" + String(repeating:"bb", count:20)
    let standard: [String: Any] = ["address":vault,"chainId":143,"shareDecimals":18,"family":"erc4626","runtime":["codeHash":hash]]
    rpc.member = false
    try await verifier.verify(chain: 143, vault: vault, policy: policy, descriptor: standard)
    var proxy = standard
    proxy["runtime"] = ["codeHash":hash,"implementation":["kind":"eip1967","address":implementation,"codeHash":hash]]
    rpc.implementation = implementation
    try await verifier.verify(chain:143,vault:vault,policy:policy,descriptor:proxy)
    rpc.implementation = policy.router
    do { try await verifier.verify(chain:143,vault:vault,policy:policy,descriptor:proxy); XCTFail("Changed implementation accepted") }
    catch WalletFailure.invalid {}
    var other = standard
    other["runtime"] = ["codeHash":"0x" + String(repeating:"cc",count:32)]
    do { try await verifier.verify(chain:143,vault:vault,policy:policy,descriptor:other); XCTFail("Changed runtime accepted") }
    catch WalletFailure.invalid {}
  }
}

extension EarnVaultRPCTests {
  func testSponsoredSourceCreditsRequireExactFinalOriginAndBoundedUnderlyingFee() throws {
    let owner = "0x" + String(repeating:"1",count:40), recipient = "0x" + String(repeating:"2",count:40)
    let token = try fundingUsdc(143), hash = "0x" + String(repeating:"a",count:64)
    func event(_ address: String, _ sig: String, _ topics: [String], _ values: [String]) throws -> [String:Any] {
      ["address":address,"topics":try [EarnSourceRPC.topic(sig)] + topics,
       "data":try "0x" + values.map { try earnAmountWord(value:$0) }.joined()]
    }
    let ownerTopic = try "0x" + EarnValues.addressWord(owner), recipientTopic = try "0x" + EarnValues.addressWord(recipient)
    let paymaster = try "0x" + EarnValues.addressWord(EarnSourceRPC.paymaster)
    let operation = try event(EarnSourceRPC.entryPoint,"UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)",
      [hash,ownerTopic,paymaster],["7","1","12","6"])
    let transfer = try event(token,"Transfer(address,address,uint256)",[ownerTopic,recipientTopic],["500"])
    let treasury = "0x" + String(repeating:"3",count:40)
    var raw = [UInt8](repeating:0,count:182)
    raw[0] = 2
    for (start,hex) in [(14,token),(98,treasury)] {
      for i in 0..<20 { raw[start+i] = UInt8(hex.dropFirst(2+2*i).prefix(2),radix:16)! }
    }
    raw[81] = 1
    let paymasterData = "0x" + raw.map { String(format:"%02x",$0) }.joined()
    let fee = try event(token,"Transfer(address,address,uint256)",[ownerTopic,"0x" + EarnValues.addressWord(treasury)],["2"])
    let charged = try event(EarnSourceRPC.paymaster,"UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)",
      [hash,ownerTopic],["1",try decodePortfolioBalance(value:"0x"+EarnValues.addressWord(token)),"2","1"])
    let proposal: [String:Any] = ["expectedFrom":owner,"recipient":recipient,"token":token,"amountAtoms":"500","maximumTokenFeeAtoms":"2","nonce":"0x7"]
    let report: [String:Any] = ["success":true,"actualGasCost":"0xc","actualGasUsed":"0x6"]
    let before = try event(EarnSourceRPC.entryPoint,"BeforeExecution()",[],[])
    let scoped = try EarnSourceRPC.operationLogs([before,transfer,fee,charged,operation],hash:hash)
    XCTAssertThrowsError(try EarnSourceRPC.operationLogs([transfer,operation],hash:hash))
    let outside = try EarnSourceRPC.operationLogs([before,fee,charged,operation,transfer],hash:hash)
    XCTAssertThrowsError(try EarnSourceRPC.effects(logs:outside,hash:hash,proposal:proposal,reported:report,paymasterData:paymasterData))
    let result = try EarnSourceRPC.effects(logs:scoped, hash:hash, proposal:proposal, reported:report,paymasterData:paymasterData)
    XCTAssertTrue(result.success)
    XCTAssertEqual(result.fee,"2")
    XCTAssertThrowsError(try EarnSourceRPC.effects(logs:[operation,fee,charged],hash:hash,proposal:proposal,reported:report,paymasterData:paymasterData))
    XCTAssertThrowsError(try EarnSourceRPC.effects(logs:[operation,transfer,fee],hash:hash,proposal:proposal,reported:report,paymasterData:paymasterData))
    XCTAssertThrowsError(try EarnSourceRPC.effects(logs:[operation,operation,transfer,fee,charged],hash:hash,proposal:proposal,reported:report,paymasterData:paymasterData))
  }
}

extension EarnVaultRPCTests {
  func testSourceLookupComparesAllSignedFieldsAndOptionalDelegation() throws {
    let auth: [String:Any] = ["nonce":"0x2","chainId":"0x8f","yParity":"0x00","r":"0xa","s":"0xb","address":"0xc"]
    let saved: [String:Any] = ["sender":"0xAB","signature":"0xcd","eip7702Auth":auth]
    XCTAssertNoThrow(try EarnSourceRPC.matchSigned(saved,["sender":"0xab","signature":"0xCD"]))
    var received = saved, numeric = auth
    numeric["yParity"] = 0
    received["eip7702Auth"] = numeric
    XCTAssertNoThrow(try EarnSourceRPC.matchSigned(saved,received))
    numeric["chainId"] = 1
    received["eip7702Auth"] = numeric
    XCTAssertThrowsError(try EarnSourceRPC.matchSigned(saved,received))
    XCTAssertThrowsError(try EarnSourceRPC.matchSigned(saved,["sender":"0xab","signature":"0xce"]))
  }
}

private struct BaseReceiptRPC: StoredTransferRPC {
  let tx, block, owner: String
  let logs: [[String:Any]]
  func text(_ method:String,_ params:[Any]) async throws -> String {
    if method == "eth_chainId" { return "0x2105" }
    if method == "eth_getCode" { return "0xef0100" + EarnSourceRPC.implementation.dropFirst(2) }
    throw WalletFailure.invalid
  }
  func call(_ method:String,_ params:[Any]) async throws -> Any {
    switch method {
    case "eth_getTransactionByHash": return ["hash":tx,"blockHash":block,"to":EarnSourceRPC.entryPoint]
    case "eth_getTransactionReceipt": return ["transactionHash":tx,"blockNumber":"0x64","blockHash":block,"status":"0x1","logs":logs] as [String:Any]
    case "eth_getBlockByNumber": return ["number":"0x64","hash":block,"transactions":[tx]] as [String:Any]
    default: throw WalletFailure.invalid
    }
  }
}

extension EarnVaultRPCTests {
  func testBaseSponsoredReturnRequiresOriginalOperationWindowDestinationAndActualFee() async throws {
    let tx = "0x"+String(repeating:"1",count:64), hash = "0x"+String(repeating:"2",count:64), block = "0x"+String(repeating:"3",count:64)
    let token = try fundingUsdc(8453), owner = "0x"+String(repeating:"1",count:40), target = "0x"+String(repeating:"2",count:40)
    let treasury = "0x"+String(repeating:"3",count:40)
    var pm = [UInt8](repeating:0,count:182)
    pm[0] = 2; pm[81] = 1
    for (start,hex) in [(14,token),(98,treasury)] {
      for i in 0..<20 { pm[start+i] = UInt8(hex.dropFirst(2+2*i).prefix(2),radix:16)! }
    }
    let data = "0x"+pm.map { String(format:"%02x",$0) }.joined()
    let s: [String:Any] = ["paymasterData":data,"sender":owner,"nonce":"0x4","signature":"0xab","callData":"0x12"]
    func address(_ a:String) throws -> String { try "0x"+EarnValues.addressWord(a) }
    func event(_ a:String,_ sig:String,_ topics:[String],_ words:[String]) throws -> [String:Any] {
      ["address":a,"topics":try [EarnSourceRPC.topic(sig)]+topics,"data":try "0x"+words.map{try earnAmountWord(value:$0)}.joined()]
    }
    let before = try event(EarnSourceRPC.entryPoint,"BeforeExecution()",[],[])
    let transfer = try event(token,"Transfer(address,address,uint256)",[address(owner),address(target)],["99"])
    let fee = try event(token,"Transfer(address,address,uint256)",[address(owner),address(treasury)],["1"])
    let charge = try event(EarnSourceRPC.paymaster,"UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)",[hash,address(owner)],
      ["1",decodePortfolioBalance(value:address(token)),"1","1"])
    let op = try event(EarnSourceRPC.entryPoint,"UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)",
      [hash,address(owner),address(EarnSourceRPC.paymaster)],["4","1","12","6"])
    let api = ConfidentialBalance(transport:{ _,body in
      let method = body?["method"] as? String
      let result: [String:Any]
      if method == "eth_getUserOperationByHash" { result = ["transactionHash":tx,"entryPoint":EarnSourceRPC.entryPoint,"userOperation":s] }
      else if method == "eth_getUserOperationReceipt" {
        result = ["userOpHash":hash,"sender":owner,"nonce":"0x4","entryPoint":EarnSourceRPC.entryPoint,"success":true,"actualGasCost":"0xc",
          "actualGasUsed":"0x6","receipt":["transactionHash":tx,"blockHash":block,"blockNumber":"0x64"]]
      } else { throw WalletFailure.invalid }
      return ["jsonrpc":"2.0","id":"earn-source","result":result]
    })
    let economic = EarnExecutionCall(to:token,data:"0xab",valueWei:"0",nonce:4,gasLimit:99999,maxFeePerGasWei:"1",priorityFeePerGasWei:"1")
    var step = EarnVaultStep(economic,index:0)
    step.raw = try EarnFlowHost.encode(s)
    step.status = "signed"
    let call = EarnGuardedSignedCall(step:step,action:"private-return",owner:owner,vault:treasury,token:token,router:treasury,
      reviewHash:hash,operationId:"return",planRevision:3,receiptEnvelope:nil,exact:"99",bound:"95",routerCall:true,returnDestination:target,
      sponsor:.init(userOperationHash:hash,maximumFeeAtoms:"1",retainedGasTokenAtoms:"0",sponsorEnvelope:nil))
    let good = EarnGuardedVaultRPC(rpc:BaseReceiptRPC(tx:tx,block:block,owner:owner,logs:[before,transfer,fee,charge,op]))
    let result = try await good.baseReceipt(call,api:api)
    XCTAssertEqual(result.status,"finalized")
    XCTAssertEqual(result.evidence?["actualGasFeeTokenAtoms"] as? String,"1")
    XCTAssertEqual(result.evidence?["transactionHash"] as? String,tx)
    XCTAssertEqual(result.evidence?["userOperationHash"] as? String,hash)
    for altered in [[before,fee,charge,op,transfer],[before,transfer,op,fee,charge]] {
      do {
        _ = try await EarnGuardedVaultRPC(rpc:BaseReceiptRPC(tx:tx,block:block,owner:owner,logs:altered)).baseReceipt(call,api:api)
        XCTFail("Accepted a neighboring UserOp's transfer or fee")
      } catch WalletFailure.invalid {}
    }
  }
}

extension EarnVaultRPCTests {
  func testSignedRegistryBaseReturnUsesInvestmentOwnerAndFrozenEntryPointNonce() throws {
    try signBaseReturn(separateGas:false)
  }

  func testSponsoredBaseReturnOfDifferentAssetKeepsAllProceedsAndSeparateUsdcGas() throws {
    try signBaseReturn(separateGas:true)
  }

  private func signBaseReturn(separateGas: Bool) throws {
    guard ProcessInfo.processInfo.environment["GIZU_TEST_FIXTURE_REGISTRY_PIN"] == "1" else {
      throw XCTSkip("Fixture-pinned core required")
    }
    func fixture(_ name: String) throws -> String {
      let url = try XCTUnwrap(Bundle.module.url(forResource:name,withExtension:"json",subdirectory:"Fixtures"))
      return try String(contentsOf:url,encoding:.utf8)
    }
    func hash(_ digit: String) -> String { "0x" + String(repeating:digit,count:64) }
    func word(_ digits: String) -> String { String(repeating:"0",count:64-digits.count) + digits }
    let registry = try fixture(separateGas ? "portfolio-vault-registry" : "base-usdc-vault-registry")
    let raw: String
    if separateGas {
      let bytes = try fixture("portfolio-vault-cycles")
      let rows = try XCTUnwrap(JSONSerialization.jsonObject(with:Data(bytes.utf8)) as? [[String:Any]])
      raw = try EarnFlowHost.encode(XCTUnwrap(rows.first(where:{$0["chainId"] as? Int == 8453})))
    } else { raw = try fixture("base-usdc-vault-cycle") }
    let row = try EarnFlowHost.object(raw)
    let descriptor = try XCTUnwrap(row["descriptor"] as? [String:Any])
    let now = UInt64(Date().timeIntervalSince1970*1000), entropy = Data(repeating:0,count:32)
    let cycle = try XCTUnwrap(row["cycleIndex"] as? UInt32), asset = try XCTUnwrap(descriptor["asset"] as? [String:Any])
    let owner = try deriveEarnDistributionAddresses(entropy:entropy,chainId:8453,cycleIndex:cycle,count:1)[0]
    let account = try deriveAccountAddresses(entropy:entropy)[2]
    let gasToken = try fundingUsdc(8453), token = try rpcText(EarnValues.object(descriptor["asset"] as Any),"address"), destination = "0x"+String(repeating:"22",count:20)
    let runtime: [String:Any] = ["executionPolicyId":try rpcText(descriptor,"executionPolicyId"),"chainId":8453,
      "family":"erc4626","router":"0x"+String(repeating:"ee",count:20),"tokenCodeHash":hash("a"),"routerCodeHash":hash("b"),"zeroReset":false]
    let terms: [String:Any] = ["operationId":"child_1","revision":1,"action":"private-return","assetsAtoms":"1000000","sharesAtoms":"0",
      "minimumSharesAtoms":"0","minimumAssetsAtoms":"0","maximumSharesAtoms":"0","nonce":7,"gasLimits":[55000],
      "maxFeePerGasWei":"1000000000","priorityFeePerGasWei":"1000000","maximumGasCostWei":"55000000000000","withdrawalReserveWei":"0","expiresAtMs":now+45000]
    let policy = EarnBaseSponsorPolicy(tokenHash:hash("a"),entryPointHash:hash("d"),implementationHash:hash("c"),paymasterHash:hash("b"),maximumFeeAtoms:"100")
    let cap = try policy.returnLimit(total:"200",exitFee:"20")
    XCTAssertEqual(cap,"100")
    XCTAssertEqual(try policy.returnLimit(total:"200",exitFee:"20",reviewed:"70"),"70")
    XCTAssertEqual(try policy.returnLimit(total:"80",exitFee:"20"),"60")
    XCTAssertThrowsError(try policy.returnLimit(total:"20",exitFee:"20"))
    let scope: [String:Any] = ["vault":try XCTUnwrap(row["vaultRef"]),"walletGeneration":try rpcText(row,"walletGeneration"),
      "intentId":try rpcText(row,"intentId"),"cycleIndex":cycle,"investmentSlot":0,"exitTransactionHash":hash("e"),"exitBlockHash":hash("f"),"sourceOwner":owner,
      "receivedAssetsAtoms":separateGas ? "1000000":"1000100","transferAtoms":"1000000","assetFeeAtoms":"0","maximumAssetFeeAtoms":separateGas ? "0":"1","minimumPrivateCreditAtoms":"990000",
      "originalNonce":"7","privateAssetId":ConfidentialBalance.assetId,"transferTransport":"entrypoint-v0.8","maximumGasFeeUsdcAtoms":cap]
    let quote = NativeEarnQuoteBinding(operationId:"child_1",revision:1,quoteId:"quote_1",chainId:8453,token:token,recipient:destination,
      amountAtoms:"1000000",confidentialAccount:account,refundOwner:owner,expiresAt:now/1000+120,authenticatedBodyHash:hash("9"),feePolicy:nil)
    let guardCore = try EarnGuardedVaultOperationV3.newReturn(registryJson:registry,savedRowJson:raw,
      runtimeJson:EarnFlowHost.encode(runtime),proposalJson:EarnFlowHost.encode(terms),authenticatedScopeJson:EarnFlowHost.encode(scope),authenticatedQuote:quote,entropy:entropy)
    let code = "0xef0100"+EarnSourceRPC.implementation.dropFirst(2)
    let guarded = EarnGuardedVaultState(chainId:8453,owner:owner,nonce:4,observedAtMs:now,blockNumber:100,blockHash:hash("1"),parentHash:hash("2"),
      nativeBalanceWei:"0",baseFeeWei:"1000000",assetBalanceAtoms:"1000101",sharesAtoms:"0",allowanceAtoms:"0",previewAtoms:"0",depositCapacityAssets:"0",
      withdrawCapacityAssets:"0",redeemCapacityShares:"0",vaultAsset:token,tokenDecimals:try XCTUnwrap(asset["decimals"] as? UInt32),shareDecimals:try XCTUnwrap(descriptor["shareDecimals"] as? UInt32),senderCode:code,tokenCodeHash:hash("a"),vaultCodeHash:"",routerCodeHash:"")
    let state = NativeSponsoredState(chainId:8453,owner:owner,observedAt:now/1000,blockNumber:100,blockHash:hash("1"),parentHash:hash("2"),entryPointNonce:"0x7",
      transactionNonce:4,latestTransactionNonce:4,tokenBalanceAtoms:separateGas ? "101":"1000101",paymasterAllowanceAtoms:"5",shares:"0",previewDepositShares:"0",maxRedeemShares:"0",
      vaultAsset:gasToken,tokenDecimals:6,senderCode:code,recipientCode:"0x",baseFeeWei:"1000000",tokenCodeHash:hash("a"),paymasterCodeHash:hash("b"),
      implementationCodeHash:hash("c"),entryPointCodeHash:hash("d"),vaultCodeHash:"",routerCodeHash:"")
    let fees: [String:Any] = ["operationId":"child_1","revision":1,"walletGeneration":try rpcText(row,"walletGeneration"),"intentId":try rpcText(row,"intentId"),
      "cycleIndex":cycle,"investmentSlot":0,"maximumFeeAtoms":cap,"retainedGasTokenAtoms":"1"]
    let signer = try SponsoredVaultOperationV3(guard:guardCore,runtimeJson:EarnFlowHost.encode(policy.runtime()),feeTermsJson:EarnFlowHost.encode(fees),
      observed:guarded,sponsored:state,entropy:entropy)
    let transfer = "a9059cbb"+word(String(destination.dropFirst(2)))+word("f4240")
    let call = "0xb61d27f6"+word(String(token.dropFirst(2)))+word("0")+word("60")+word("44")+transfer+String(repeating:"0",count:56)
    var pm = [UInt8](repeating:0,count:182)
    pm[0] = 3; pm[49] = 1; pm[81] = 1; pm[181] = 27
    for i in 0..<20 { pm[14+i] = try XCTUnwrap(UInt8(gasToken.dropFirst(2+i*2).prefix(2),radix:16)) }
    let op = ["sender":owner,"nonce":"0x7","callData":call,"callGasLimit":"0x186a0","verificationGasLimit":"0xc350","preVerificationGas":"0x7530",
      "paymasterPostOpGasLimit":"0x2710","paymasterVerificationGasLimit":"0x4e20","maxFeePerGas":"0x3b9aca00","maxPriorityFeePerGas":"0xf4240",
      "paymaster":EarnSourceRPC.paymaster,"paymasterData":"0x"+pm.map{String(format:"%02x",$0)}.joined(),"signature":"0x"]
    let reference = NativeGasReference(chainId:8453,reviewedBlockNumber:100,canonicalReviewedBlockHash:hash("1"),currentBlockNumber:100,currentBlockHash:hash("1"),observedAtMs:now)
    var switched = state
    switched.entryPointNonce = "0x8"
    let bytes = try EarnFlowHost.encode(op)
    XCTAssertThrowsError(try signer.prepareFinal(userOperation:bytes,authorization:nil,current:switched,guarded:guarded,reference:reference))
    _ = try signer.prepareFinal(userOperation:bytes,authorization:nil,current:state,guarded:guarded,reference:reference)
    try signer.approve(hash:signer.reviewHash())
    let signed = try signer.sign(current:state,guarded:guarded,reference:reference)
    let result = try EarnFlowHost.object(signed.rpcUserOperation)
    XCTAssertEqual(result["callData"] as? String,call.lowercased())
    XCTAssertEqual(result["nonce"] as? String,"0x7")
    XCTAssertEqual((result["sender"] as? String)?.lowercased(),owner.lowercased())
    XCTAssertEqual(signed.signature.count,132)
  }
}

extension EarnVaultRPCTests {
  func testMorphoSimulationRequiresEveryApprovalAndEconomicBound() throws {
    let calls = [ ["status":"0x1","returnData":"0x"+(try earnAmountWord(value:"1"))], ["status":"0x1","returnData":"0x"+(try earnAmountWord(value:"99"))] ]
    XCTAssertNoThrow(try EarnMorpho.validateSimulation([["calls":calls]],count:2,action:"deposit",bound:"99"))
    XCTAssertThrowsError(try EarnMorpho.validateSimulation([["calls":calls]],count:2,action:"deposit",bound:"100"))
    XCTAssertThrowsError(try EarnMorpho.validateSimulation([["calls":calls]],count:2,action:"withdraw",bound:"98"))
    XCTAssertThrowsError(try EarnMorpho.validateSimulation([["calls":Array(calls.suffix(1))]],count:2,action:"redeem",bound:"1"))
    var failed = calls
    failed[0]["status"] = "0x0"
    XCTAssertThrowsError(try EarnMorpho.validateSimulation([["calls":failed]],count:2,action:"redeem",bound:"1"))
  }
}

extension EarnVaultRPCTests {
  func testMorphoV2ReserveOnlyCapacityHonorsGatesLiquidityAndAdapterPin() async throws {
    final class RPC: StoredTransferRPC {
      var gated = false, foreign = false
      let block = "0x"+String(repeating:"12",count:32)
      func call(_ method:String,_ params:[Any]) async throws -> Any { throw WalletFailure.invalid }
      func text(_ method:String,_ params:[Any]) async throws -> String {
        guard method == "eth_call", let pin = params.last as? [String:Any], pin["blockHash"] as? String == block,
          let query = params[0] as? [String:String], let selector = query["data"]?.prefix(10) else { throw WalletFailure.invalid }
        let values = ["canSendAssets(address)":"1","canReceiveShares(address)":"1","canSendShares(address)":gated ? "0":"1",
          "canReceiveAssets(address)":"1","previewRedeem(uint256)":"130","convertToShares(uint256)":"36","balanceOf(address)":"50",
          "liquidityAdapter()":foreign ? "1":"0"]
        for (sig,value) in values where try EarnMorpho.selector(sig) == selector { return "0x"+(try earnAmountWord(value:value)) }
        throw WalletFailure.invalid
      }
    }
    let rpc = RPC(), owner = "0x"+String(repeating:"11",count:20), runtime = controlledVaultRuntime()
    func caps() async throws -> (String,String,String) {
      try await EarnMorpho.capacity(rpc:rpc,vault:"0x"+String(repeating:"22",count:20),owner:owner,runtime:runtime,
        pin:EarnValues.pinned(rpc.block),shares:"100",action:"deposit",amount:"12")
    }
    let open = try await caps()
    XCTAssertEqual(open.0,"12"); XCTAssertEqual(open.1,"50"); XCTAssertEqual(open.2,"36")
    rpc.gated = true
    let blocked = try await caps()
    XCTAssertEqual(blocked.1,"0"); XCTAssertEqual(blocked.2,"0")
    rpc.foreign = true
    do { _ = try await caps(); XCTFail("Unqualified adapter accepted") } catch EarnFlowFailure.unsupportedExecutor {}
  }
}

extension EarnVaultRPCTests {
  func testNativeGasDeliveryBindsDirectRecipientValueAndCanonicalBlock() async throws {
    final class DeliveryRPC: StoredTransferRPC {
      let tx = "0x"+String(repeating:"aa",count:32), block = "0x"+String(repeating:"bb",count:32)
      let sender = "0x"+String(repeating:"12",count:20), recipient = "0x"+String(repeating:"23",count:20)
      var value = "0x64", input = "0x", fork = false, code = "0x", nested = false
      func call(_ method:String,_ p:[Any]) async throws -> Any {
        switch method {
        case "eth_getTransactionByHash": return ["hash":tx,"blockHash":block,"blockNumber":"0x20","from":sender,"to":recipient,"input":input,"value":value]
        case "eth_getTransactionReceipt": return ["transactionHash":tx,"blockHash":block,"blockNumber":"0x20","from":sender,"to":recipient,"status":"0x1"]
        case "debug_traceTransaction": return ["type":"CALL","from":sender,"to":recipient,"input":input,"value":value,"calls":nested ? [["type":"CALL"]]:[]] as [String:Any]
        case "eth_getBlockByNumber": return ["hash":fork ? tx:block,"number":p.first as? String == "0x1f" ? "0x1f":"0x20","timestamp":"0x64","transactions":[tx]] as [String:Any]
        default: throw WalletFailure.invalid
        }
      }
      func text(_ method:String,_ p:[Any]) async throws -> String {
        switch method { case "eth_chainId":return "0x1"; case "eth_getCode":return code; default:throw WalletFailure.invalid }
      }
    }
    let rpc = DeliveryRPC(), reader = EarnGuardedVaultRPC(rpc:rpc,now:{100_000})
    func verify() async throws -> String {
      try await reader.directGasDelivery(chain:1,owner:rpc.recipient,hash:rpc.tx,minimum:"100",blockHash:rpc.block,blockNumber:"32",
        quote:["referenceBlock":"31","referenceHash":rpc.block,"quoteCreatedAtMs":UInt64(99500),"quoteResponse":["quote":["amountOut":"100"]]] as [String:Any])
    }
    let valid = try await verify()
    XCTAssertEqual(valid,"100")
    for kind in ["short","data","reorg","contract","trace"] {
      rpc.value = kind == "short" ? "0x63":"0x64"; rpc.input = kind == "data" ? "0x12":"0x"
      rpc.nested = kind == "trace"; rpc.fork = kind == "reorg"; rpc.code = kind == "contract" ? "0x6000":"0x"
      do { _ = try await verify(); XCTFail("Invalid gas delivery accepted") } catch WalletFailure.invalid {}
    }
  }
}

extension EarnVaultRPCTests {
  @MainActor func testReleaseManifestRejectsAmbiguousPoliciesAndUnpinnedGas() throws {
    let runtime = controlledVaultRuntime()
    let gas = EarnVaultGasAsset(chain:1,address:"0x"+String(repeating:"0",count:40),assetId:"native",symbol:"ETH",feeRoute:"gasReserve1",decimals:18,kind:"native",delivery:"direct-native",slotGasInputUsdcAtoms:"10")
    let fields: [String:Any] = ["token":runtime.token,"tokenDecimals":6,"router":runtime.router,
      "gasSymbol":"ETH","gasDecimals":18,"gasContracts":[],"contractHashes":runtime.contractHashes,"allowedVaultRuntimeHashes":[],
      "guardedGas":["approvalGas":70000,"vaultGas":400000,"zeroReset":false] as [String:Any],"privateReturnFeeRoute":"return",
      "privatePayoutFeeBps":10,"privatePayoutAsset":["assetId":"asset","symbol":"USDC","feeRoute":"payout"],"existingNativeGasOnly":false,"gasPayout":try gas.reserve()]
    let entry: [String:Any] = ["executionPolicyId":"fixture","chainId":1,"family":"erc4626","actions":["deposit","withdraw","redeem","private-payout","private-return","gas-bootstrap"],
      "runtime":fields,"withdrawalReserveAtoms":"100"]
    func decode(_ entries:[[String:Any]]) throws -> [EarnFlowPolicy] {
      try EarnFlowHost.releasePolicies(["version":1,"policies":entries])
    }
    XCTAssertEqual(try decode([entry]).count,1)
    XCTAssertThrowsError(try decode([entry,entry]))
    var missing = fields, broken = entry
    missing["contractHashes"] = [String:String]()
    broken["runtime"] = missing
    XCTAssertThrowsError(try decode([broken]))
  }
}

extension EarnVaultRPCTests {
  func testMorphoSimulationUsesExactOwnerBatchAndRejectsChangedParent() async throws {
    final class RPC: StoredTransferRPC {
      let block = "0x"+String(repeating:"ab",count:32)
      var simulated = false, change = false
      func text(_ method:String,_ p:[Any]) async throws -> String { throw WalletFailure.invalid }
      func call(_ method:String,_ params:[Any]) async throws -> Any {
        if method == "eth_getBlockByNumber" { return ["number":"0x64","hash":change && simulated ? "0x"+String(repeating:"cc",count:32):block] }
        guard method == "eth_simulateV1", params.count == 2, params[1] as? String == "0x64", let request = params[0] as? [String:Any],
          Set(request.keys) == Set(["validation","blockStateCalls"]), request["validation"] as? Bool == false,
          let bundles = request["blockStateCalls"] as? [[String:Any]], bundles.count == 1, Set(bundles[0].keys) == Set(["calls"]),
          let calls = bundles[0]["calls"] as? [[String:String]], calls.count == 2,
          calls[0]["data"] == "0xa1", calls[1]["data"] == "0xb2", calls.allSatisfy({$0["from"] == "owner" && $0["value"] == "0x0"})
        else { throw WalletFailure.invalid }
        simulated = true
        return [["calls":[["status":"0x1","returnData":"0x"],["status":"0x1","returnData":"0x"+(try earnAmountWord(value:"87"))]]]]
      }
    }
    let rpc = RPC(), reader = EarnGuardedVaultRPC(rpc:rpc)
    let observed = EarnGuardedVaultState(chainId:1,owner:"owner",nonce:1,observedAtMs:1000,blockNumber:100,blockHash:rpc.block,parentHash:rpc.block,
      nativeBalanceWei:"0",baseFeeWei:"1",assetBalanceAtoms:"100",sharesAtoms:"0",allowanceAtoms:"0",previewAtoms:"87",depositCapacityAssets:"100",
      withdrawCapacityAssets:"0",redeemCapacityShares:"0",vaultAsset:"token",tokenDecimals:6,shareDecimals:6,senderCode:"0x",tokenCodeHash:"",vaultCodeHash:"",routerCodeHash:"")
    let calls = ["0xa1","0xb2"].map { EarnExecutionCall(to:"router",data:$0,valueWei:"0",nonce:1,gasLimit:60000,maxFeePerGasWei:"2",priorityFeePerGasWei:"1") }
    func run() async throws { try await reader.simulateMorpho(descriptor:["family":"morpho-v2"],calls:calls,owner:"owner",action:"deposit",bound:"87",state:observed) }
    try await run()
    rpc.simulated = false; rpc.change = true
    do { try await run(); XCTFail("Changed simulation parent accepted") } catch WalletFailure.invalid {}
  }
}


extension EarnVaultRPCTests {
  @MainActor func testReturnUnderlyingFeeExcludesSameTokenSponsorReserve() throws {
    let usdc = try fundingUsdc(8453)
    func fee(_ sent:String,_ token:String) throws -> String {
      try EarnFlowWithdrawal.returnAssetFee(received:"100",sent:sent,maximum:"1",token:token,sponsorCap:"5")
    }
    let review = EarnWithdrawalQuote(shares:"1",minimumAssets:"100",maximumAssetFee:"1",maximumGasFee:"5",minimumPrivateCredit:"90",expiresAtMs:1000,
      conversion:.init(originAsset:"usdc",inputAtoms:"94",outputAsset:"privateUSDC",minimumOutputAtoms:"90",privateRecipient:"owner",revision:1),maximumGasFromProceedsAtoms:"5")
    XCTAssertEqual(try EarnFlowWithdrawal.conversionInput(gross:"100",quote:review),"94")
    XCTAssertEqual(try fee("95",usdc),"0")
    XCTAssertEqual(try fee("94",usdc),"1")
    XCTAssertThrowsError(try fee("93",usdc))
    XCTAssertThrowsError(try fee("96",usdc))
    let other = "0x"+String(repeating:"ab",count:20)
    XCTAssertEqual(try fee("100",other),"0")
    XCTAssertThrowsError(try fee("95",other))
  }
}

extension EarnVaultRPCTests {
  func testPartialWithdrawalReplacesLargerShareAllowanceAtExactReviewedAmount() throws {
    let reset = EarnGuardedGasPolicy(approvalGas:25,vaultGas:100,zeroReset:true)
    let simple = EarnGuardedGasPolicy(approvalGas:25,vaultGas:100,zeroReset:false)
    XCTAssertEqual(try reset.limits(allowance:"200",required:"100"),[25,25,100])
    XCTAssertEqual(try simple.limits(allowance:"200",required:"100"),[25,100])
    XCTAssertEqual(try reset.limits(allowance:"0",required:"100"),[25,100])
    XCTAssertEqual(try reset.limits(allowance:"100",required:"100"),[100])
  }
}

extension EarnVaultRPCTests {
  @MainActor func testBaseReturnBudgetCapsEachOperationAndRetainsOnlyOneSponsorMaximum() throws {
    let policy = EarnBaseSponsorPolicy(tokenHash:"",entryPointHash:"",implementationHash:"",paymasterHash:"",maximumFeeAtoms:"100")
    let cap = try policy.returnLimit(total:"200",exitFee:"20")
    XCTAssertEqual(cap,"100")
    XCTAssertEqual(try policy.returnLimit(total:"200",exitFee:"20",reviewed:"70"),"70")
    XCTAssertEqual(try policy.returnLimit(total:"80",exitFee:"20"),"60")
    XCTAssertThrowsError(try policy.returnLimit(total:"20",exitFee:"20"))
    XCTAssertThrowsError(try policy.returnLimit(total:"200",exitFee:"20",reviewed:"0"))
    let usdc = try fundingUsdc(8453), other = "0x"+String(repeating:"ab",count:20)
    XCTAssertEqual(try EarnFlowWithdrawal.returnAssetFee(received:"1000",sent:"900",maximum:"0",token:usdc,sponsorCap:cap),"0")
    XCTAssertEqual(try EarnFlowWithdrawal.returnAssetFee(received:"1000",sent:"1000",maximum:"0",token:other,sponsorCap:cap),"0")
    XCTAssertThrowsError(try EarnFlowWithdrawal.returnAssetFee(received:"1000",sent:"820",maximum:"0",token:usdc,sponsorCap:cap))
    XCTAssertThrowsError(try EarnFlowWithdrawal.returnAssetFee(received:"1000",sent:"900",maximum:"0",token:other,sponsorCap:cap))
  }
}
