import Foundation

/// Stored only inside the encrypted private-funding journal. Public snapshots omit all authority.
internal struct EarnGasFunding: Codable, Equatable {
  let operationId, owner, account, input, minimum, overhead, gasPrice: String
  let deadline: UInt64
  let permitJSON: String
  var orderJSON: String?
  var orderHash: String?
  var orderMinimum: String?
  var baseline: String?
  var submitted = false
  var received: String?
  var pending: Bool { received == nil }
  var stage: String {
    if received != nil { return "filled" }
    if submitted { return "pending" }
    return orderJSON == nil ? "permit" : "signed"
  }
  var snapshot: [String: Any] { ["stage": stage, "inputAtoms": input] }

  static func validateTransition(from old: Self?, to next: Self?, expired: Bool) throws {
    guard let next else {
      try require(old == nil || (expired && old?.pending == true))
      return
    }
    try require(
      (next.orderJSON == nil) == (next.orderHash == nil)
        && (next.orderJSON == nil) == (next.baseline == nil)
        && (next.orderJSON == nil) == (next.orderMinimum == nil)
        && (!next.submitted || next.orderJSON != nil)
        && (next.received == nil || next.orderJSON != nil))
    guard var old else {
      try require(next.stage == "permit")
      return
    }
    if old.orderJSON == nil {
      old.orderJSON = next.orderJSON
      old.orderHash = next.orderHash
      old.baseline = next.baseline
      old.orderMinimum = next.orderMinimum
    }
    if !old.submitted { old.submitted = next.submitted }
    if old.received == nil { old.received = next.received }
    try require(old == next)
  }

  func permit() throws -> NativeSignedFusionPermit {
    let p = try CashoutJSON.object(permitJSON)
    return try NativeSignedFusionPermit(
      owner: owner, inputAtoms: input, nonce: rpcText(p, "nonce"), deadline: deadline,
      signature: rpcText(p, "signature"), signatureHash: rpcText(p, "signatureHash"),
      permitData: rpcText(p, "permitData"))
  }
}

internal struct EarnFusionRPC {
  let rpc: StoredTransferRPC
  static let weth = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
  static let router = "0x111111125421ca6dc452d289314280a0f8842a65"
  static let settlement = "0x399740157391a9f1bf4e9921a8834f9bc8f2678e"
  static let feeReceiver = "0x90cbe4bdd538d6e9b379bff5fe72c3d67a521de5"

  func state(
    owner: String, order: [String: Any]?, returnRecipient: String? = nil, nativeReturn: Bool = false,
    batch: MainnetPortfolioRPC = NativeMainnetPortfolioRPC(network: .ethereum)
  ) async throws -> NativeEthereumLiquidityState {
    let headers = try await batch.calls([
      PortfolioRequest(method: "eth_chainId", params: []),
      PortfolioRequest(method: "eth_getBlockByNumber", params: ["latest", false]),
    ])
    guard headers.count == 2, headers[0] as? String == "0x1" else { throw WalletFailure.invalid }
    let block = try EarnValues.object(headers[1])
    let hash = try EarnValues.hash(rpcText(block, "hash"))
    let pinned = try EarnValues.pinned(hash)
    let height = try rpcText(block, "number")
    let word = try EarnValues.addressWord(owner)
    let balance = "0x70a08231" + word
    var slot = "0"
    if let order {
      // Maker traits encode the 40-bit order nonce at bit 120. Its upper 32 bits select the word.
      let traits = try earnAmountWord(value: rpcText(order, "makerTraits"))
      guard let value = UInt32(traits.dropLast(32).suffix(8), radix: 16) else {
        throw WalletFailure.invalid
      }
      slot = String(value)
    }
    var keys = [String]()
    var requests = [PortfolioRequest]()
    func read(_ key: String, _ method: String, _ first: Any, _ reference: Any) {
      keys.append(key)
      requests.append(PortfolioRequest(method: method, params: [first, reference]))
    }
    func call(_ key: String, _ token: String, _ data: String) {
      read(key, "eth_call", ["to": token, "data": data], pinned)
    }
    read("pending", "eth_getTransactionCount", owner, "pending")
    read("nonce", "eth_getTransactionCount", owner, pinned)
    read("native", "eth_getBalance", owner, pinned)
    read("sender", "eth_getCode", owner, pinned)
    if let recipient = returnRecipient {
      read("returnCode","eth_getCode",recipient,pinned)
      if nativeReturn {
        read("returnBalance", "eth_getBalance", recipient, pinned)
      } else {
        call("returnBalance",EarnValues.usdc,try "0x70a08231"+EarnValues.addressWord(recipient))
      }
    }
    call("usdcDecimals", EarnValues.usdc, "0x313ce567")
    call("wethDecimals", Self.weth, "0x313ce567")
    call("asset", EarnValues.vault, "0x38d52e0f")
    call("usdc", EarnValues.usdc, balance)
    call("weth", Self.weth, balance)
    call("shares", EarnValues.vault, balance)
    call(
      "allowance", EarnValues.usdc, try "0xdd62ed3e" + word + EarnValues.addressWord(Self.router))
    call("permitNonce", EarnValues.usdc, "0x7ecebe00" + word)
    call("domain", EarnValues.usdc, "0x3644e515")
    call("invalidator", Self.router, try "0x143e86a7" + word + earnAmountWord(value: slot))
    for address in [
      EarnValues.usdc, Self.weth, Self.router, Self.settlement, Self.feeReceiver, EarnValues.vault,
    ] {
      read(address, "eth_getCode", address, pinned)
    }
    let values = try await batch.calls(requests)
    try require(values.count == keys.count)
    let rows = Dictionary(uniqueKeysWithValues: zip(keys, values))
    func text(_ key: String) throws -> String { try rpcText(rows, key) }
    func uint(_ key: String) throws -> String { try decodePortfolioBalance(value: text(key)) }
    func code(_ key: String) throws -> String {
      let bytes = try text(key)
      try require(bytes != "0x")
      return try earnContractCodeHash(code: bytes)
    }
    let checked = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [height, false]))
    let now = UInt64(Date().timeIntervalSince1970)
    let timestamp = try EarnValues.uint(rpcText(block, "timestamp"))
    try require(
      try rpcText(checked, "hash").lowercased() == hash && timestamp <= now + 5
        && now <= timestamp + 60)
    try require(
      try text("pending") == text("nonce") && uint("usdcDecimals") == "6"
        && uint("wethDecimals") == "18"
        && text("asset").lowercased() == "0x" + EarnValues.addressWord(EarnValues.usdc))
    return try NativeEthereumLiquidityState(
      chainId: 1, owner: owner, observedAt: now,
      blockNumber: EarnValues.uint(height), blockHash: hash,
      parentHash: EarnValues.hash(rpcText(block, "parentHash")),
      nonce: EarnValues.uint(text("nonce")),
      nativeBalanceWei: earnQuantityValue(value: text("native")), usdcBalanceAtoms: uint("usdc"),
      wethBalanceAtoms: uint("weth"), shares: uint("shares"),
      fusionAllowanceAtoms: uint("allowance"),
      permitNonce: uint("permitNonce"), usdcDomainSeparator: EarnValues.hash(text("domain")),
      fusionNonceSlot: slot,
      fusionInvalidatorWord: uint("invalidator"), senderCode: text("sender"), recipientCode: returnRecipient == nil ? "0x" : text("returnCode"),
      recipientAssetBalanceAtoms: returnRecipient == nil ? "0" : (nativeReturn ? earnQuantityValue(value: text("returnBalance")) : uint("returnBalance")),
      baseFeeWei: earnQuantityValue(value: rpcText(block, "baseFeePerGas")),
      usdcCodeHash: code(EarnValues.usdc),
      wethCodeHash: code(Self.weth), routerCodeHash: code(Self.router),
      settlementCodeHash: code(Self.settlement),
      feeReceiverCodeHash: code(Self.feeReceiver), vaultCodeHash: code(EarnValues.vault))
  }

  static func verifyLogs(_ logs: [[String: Any]], gas: EarnGasFunding) throws {
    guard let hash = gas.orderHash else { throw WalletFailure.invalid }
    let fill = try cashoutHash("OrderFilled(bytes32,uint256)")
    let transfer = try cashoutHash("Transfer(address,address,uint256)")
    let owner = try "0x" + EarnValues.addressWord(gas.owner)
    var count = 0
    var amounts = [String]()
    for log in logs {
      let address = try rpcText(log, "address").lowercased()
      guard let topics = (log["topics"] as? [String])?.map({ $0.lowercased() }),
        log["removed"] as? Bool != true
      else { throw WalletFailure.invalid }
      if address == router && topics == [fill]
        && (log["data"] as? String)?.lowercased() == hash + String(repeating: "0", count: 64)
      {
        count += 1
      }
      if address == EarnValues.usdc.lowercased(), topics.count == 3, topics[0] == transfer,
        topics[1] == owner
      {
        amounts.append(try decodePortfolioBalance(value: rpcText(log, "data")))
      }
    }
    try require(count == 1 && !amounts.isEmpty && (try earnAmountSum(values: amounts)) == gas.input)
  }

  func received(_ gas: EarnGasFunding, tx: String) async throws -> String? {
    guard let receipt = try await rpc.call("eth_getTransactionReceipt", [tx]) as? [String: Any]
    else { return nil }
    let height = try rpcText(receipt, "blockNumber")
    let hash = try EarnValues.hash(rpcText(receipt, "blockHash"))
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [height, false]))
    let final = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["finalized", false]))
    guard try rpcText(canonical, "hash").lowercased() == hash,
      try EarnValues.uint(rpcText(final, "number")) >= EarnValues.uint(height)
    else { return nil }
    try require(
      try EarnValues.uint(await rpc.text("eth_chainId", [])) == 1
        && rpcText(receipt, "transactionHash").lowercased() == tx
        && EarnValues.uint(rpcText(receipt, "status")) == 1)
    guard let logs = receipt["logs"] as? [[String: Any]], let baseline = gas.baseline,
      let minimum = gas.orderMinimum
    else { throw WalletFailure.invalid }
    try Self.verifyLogs(logs, gas: gas)
    let balance = try earnQuantityValue(
      value: await rpc.text("eth_getBalance", [gas.owner, EarnValues.pinned(hash)]))
    try require(try EarnValues.atLeast(balance, earnAmountSum(values: [baseline, minimum])))
    return FundingAtoms.subtract(balance, baseline)
  }
}

extension EarnFusionRPC {
  /// A finalized unused invalidator bit after expiry proves the signed single-fill order cannot spend.
  func expiredUnused(_ gas: EarnGasFunding) async throws -> Bool {
    try require(try EarnValues.uint(await rpc.text("eth_chainId", [])) == 1)
    let final = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["finalized", false]))
    guard try EarnValues.uint(rpcText(final, "timestamp")) > gas.deadline else { return false }
    guard let saved = gas.orderJSON else { return true }
    let order = try EarnValues.object(CashoutJSON.object(saved)["order"] as Any)
    let traits = try earnAmountWord(value: rpcText(order, "makerTraits"))
    guard let nonce = UInt64(traits.dropLast(30).suffix(10), radix: 16) else {
      throw WalletFailure.invalid
    }
    let data =
      try "0x143e86a7" + EarnValues.addressWord(gas.owner)
      + earnAmountWord(value: String(nonce >> 8))
    let result = try await rpc.text(
      "eth_call", [["to": Self.router, "data": data], EarnValues.pinned(rpcText(final, "hash"))])
    let word = try EarnValues.hash(result).dropFirst(2)
    let bit = Int(nonce & 255)
    guard let nibble = UInt8(String(word.dropLast(bit / 4).suffix(1)), radix: 16) else {
      throw WalletFailure.invalid
    }
    return nibble & (1 << (bit % 4)) == 0
  }
}

extension EarnFlowJournal {
  /// Both the initial send and a retry read back the same signed payload from disk.
  @MainActor func submitGasFunding(
    _ row: LegacyPrivateFunding, authorize: () throws -> Void,
    send: ([String: Any]) async throws -> [String: Any]
  ) async throws -> LegacyPrivateFunding {
    try authorize()
    guard var saved = try privateFunding(), saved == row, var gas = saved.gas,
      let json = gas.orderJSON, let hash = gas.orderHash
    else { throw WalletFailure.invalid }
    if gas.submitted || !gas.pending { return saved }
    try await checkpointSignedActivity(authority: authorize)
    try authorize()
    let response = try await send(CashoutJSON.object(json))
    try authorize()
    try require(try EarnValues.hash(rpcText(response, "orderHash")) == hash)
    gas.submitted = true
    saved.gas = gas
    try savePrivateFunding(saved, replacing: row)
    return saved
  }
}
