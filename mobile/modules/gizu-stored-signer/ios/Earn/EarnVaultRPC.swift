import Foundation

internal struct EarnVaultRPC: StoredTransferRPC {
  private let transport: NativeMainnetPortfolioRPC
  init(network: NativeMainnetPortfolioRPC.Network = .ethereum) {
    transport = NativeMainnetPortfolioRPC(network: network)
  }
  func call(_ method: String, _ params: [Any]) async throws -> Any {
    let values = try await transport.calls([PortfolioRequest(method: method, params: params)])
    try require(values.count == 1)
    return values[0]
  }
  func text(_ method: String, _ params: [Any]) async throws -> String {
    guard let value = try await call(method, params) as? String else { throw WalletFailure.invalid }
    return value
  }
}
internal struct EarnVaultStateLoader {
  let rpc: StoredTransferRPC
  var now: () -> UInt64 = { UInt64(Date().timeIntervalSince1970) }
  func load(owner: String, kind: String, amount: String) async throws -> EarnExecutionState {
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == "1")
    try require(["vaultDeposit", "vaultRedeemAll"].contains(kind))
    let ownerWord = try EarnValues.addressWord(owner)
    let amountWord = try earnAmountWord(value: amount)
    let block = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["latest", false]))
    let timestamp = try EarnValues.uint(rpcText(block, "timestamp"))
    let observed = now()
    try require(timestamp <= observed + 5 && observed <= timestamp + 60)
    let hash = try EarnValues.hash(rpcText(block, "hash"))
    let parent = try EarnValues.hash(rpcText(block, "parentHash"))
    let zero = "0x" + String(repeating: "0", count: 64)
    try require(hash != parent && hash != zero && parent != zero)
    let pinned = try EarnValues.pinned(hash)
    func text(_ method: String, _ first: Any) async throws -> String {
      try await rpc.text(method, [first, pinned])
    }
    func call(_ to: String, _ data: String) async throws -> String {
      try await text("eth_call", ["to": to, "data": data])
    }
    func uint(_ to: String, _ data: String) async throws -> String {
      try decodePortfolioBalance(value: await call(to, data))
    }
    let pending = try EarnValues.uint(
      await rpc.text("eth_getTransactionCount", [owner, "pending"]))
    let canonical = try EarnValues.uint(await text("eth_getTransactionCount", owner))
    try require(pending >= canonical && pending <= UInt64(Int64.max))
    let balance = try earnQuantityValue(value: await text("eth_getBalance", owner))
    let senderCode = try await text("eth_getCode", owner)
    let tokenCode = try await text("eth_getCode", EarnValues.usdc)
    let vaultCode = try await text("eth_getCode", EarnValues.vault)
    let routerCode = try await text("eth_getCode", EarnValues.router)
    try require(tokenCode != "0x" && vaultCode != "0x" && routerCode != "0x")
    let asset = try await call(EarnValues.vault, "0x38d52e0f")
    _ = try decodePortfolioBalance(value: asset)
    try require(asset.dropFirst(2).prefix(24) == String(repeating: "0", count: 24))
    guard let decimals = UInt32(try await uint(EarnValues.usdc, "0x313ce567")) else {
      throw WalletFailure.invalid
    }
    let usdc = try await uint(EarnValues.usdc, "0x70a08231" + ownerWord)
    let shares = try await uint(EarnValues.vault, "0x70a08231" + ownerWord)
    let allowance = try await uint(
      kind == "vaultDeposit" ? EarnValues.usdc : EarnValues.vault,
      "0xdd62ed3e" + ownerWord + EarnValues.addressWord(EarnValues.router))
    let preview = try await uint(EarnValues.vault, "0xef8b30f7" + amountWord)
    let maxRedeem = try await uint(EarnValues.vault, "0xd905777e" + ownerWord)
    let checked = try EarnValues.object(
      await rpc.call("eth_getBlockByNumber", [rpcText(block, "number"), false]))
    try require(try EarnValues.hash(rpcText(checked, "hash")) == hash)
    try require(now() <= timestamp + 60)
    return EarnExecutionState(
      chainId: 1, owner: owner, nonce: pending, observedAt: observed,
      blockNumber: try EarnValues.uint(rpcText(block, "number")), blockHash: hash,
      parentHash: parent,
      nativeBalanceWei: balance,
      baseFeeWei: try earnQuantityValue(value: rpcText(block, "baseFeePerGas")),
      usdcBalanceAtoms: usdc, shares: shares, allowanceAtoms: allowance,
      previewDepositShares: preview,
      maxRedeemShares: maxRedeem, vaultAsset: "0x" + asset.suffix(40), tokenDecimals: decimals,
      senderCode: senderCode, tokenCodeHash: try earnContractCodeHash(code: tokenCode),
      vaultCodeHash: try earnContractCodeHash(code: vaultCode),
      routerCodeHash: try earnContractCodeHash(code: routerCode))
  }
}

/// Recheck both canonical heights through fixed native RPC; no Expo/provider proof is accepted.
internal func loadEarnGasReference(
  rpc: StoredTransferRPC, reviewedNumber: UInt64, reviewedHash: String,
  current: EarnExecutionState,
  nowMillis: () -> UInt64 = { UInt64(Date().timeIntervalSince1970 * 1000) }
) async throws -> NativeGasReference {
  try require(current.chainId == 1 && current.blockNumber >= reviewedNumber)
  try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == "1")
  func canonical(_ number: UInt64, _ hash: String) async throws {
    let block = try EarnValues.object(
      await rpc.call("eth_getBlockByNumber", ["0x" + String(number, radix: 16), false]))
    try require(try EarnValues.uint(rpcText(block, "number")) == number)
    try require(try EarnValues.hash(rpcText(block, "hash")) == EarnValues.hash(hash))
  }
  try await canonical(reviewedNumber, reviewedHash)
  try await canonical(current.blockNumber, current.blockHash)
  return NativeGasReference(
    chainId: 1, reviewedBlockNumber: reviewedNumber,
    canonicalReviewedBlockHash: try EarnValues.hash(reviewedHash),
    currentBlockNumber: current.blockNumber, currentBlockHash: try EarnValues.hash(current.blockHash),
    observedAtMs: nowMillis())
}

/// Admission verifies a policy's locally compiled contract identities at one canonical
/// block using the existing fixed-chain RPC transport. The signed registry cannot supply pins.
internal struct EarnGuardedGasPolicy: Decodable {
  let approvalGas, vaultGas: UInt64
  let zeroReset: Bool

  func limits(allowance: String, required: String) throws -> [UInt64] {
    let current = try FundingAtoms.validate(allowance), exact = try FundingAtoms.validate(required)
    if current == exact { return [vaultGas] }
    if zeroReset && current != "0" { return [approvalGas,approvalGas,vaultGas] }
    return [approvalGas,vaultGas]
  }
}

internal struct EarnPayoutAssetPolicy: Decodable {
  let assetId, symbol, feeRoute: String
}

internal struct EarnVaultGasAsset {
  let chain: Int
  let address, assetId, symbol, feeRoute: String
  let decimals: Int
  let kind, delivery, slotGasInputUsdcAtoms: String
  func reserve() throws -> [String:Any] {
    _ = try EarnValues.addressWord(address)
    let native = kind == "native" && delivery == "direct-native" && decimals == 18 && address == "0x"+String(repeating:"0",count:40)
    let token = kind == "erc20" && delivery == "erc20-transfer" && address != "0x"+String(repeating:"0",count:40)
    try require((native || token) && feeRoute == "gasReserve"+String(chain) && !assetId.isEmpty && !symbol.isEmpty)
    try require(try FundingAtoms.validate(slotGasInputUsdcAtoms) != "0")
    return ["slotGasInputUsdcAtoms":slotGasInputUsdcAtoms,"gasAsset":fields]
  }
  var fields: [String:Any] {
    ["chainId":chain,"address":address,"assetId":assetId,"symbol":symbol,"decimals":decimals,"kind":kind,"delivery":delivery,"feeRoute":feeRoute]
  }
}

internal struct EarnBaseSponsorPolicy: Decodable {
  let tokenHash, entryPointHash, implementationHash, paymasterHash: String
  let maximumFeeAtoms: String
  var gasToken: String { get throws { try fundingUsdc(8453) } }
  func returnLimit(total: String, exitFee: String, reviewed: String? = nil) throws -> String {
    let budget = try FundingAtoms.validate(total), spent = try FundingAtoms.validate(exitFee)
    let release = try FundingAtoms.validate(maximumFeeAtoms)
    let approved = try FundingAtoms.validate(reviewed ?? release)
    let ceiling = FundingAtoms.less(approved,release) ? approved : release
    try require(ceiling != "0" && FundingAtoms.less(spent,budget))
    let remaining = FundingAtoms.subtract(budget,spent)
    return FundingAtoms.less(remaining,ceiling) ? remaining : ceiling
  }
  func runtime() throws -> [String:Any] {
    for hash in [tokenHash,entryPointHash,implementationHash,paymasterHash] { _ = try EarnValues.hash(hash) }
    try require(try FundingAtoms.validate(maximumFeeAtoms) != "0")
    return ["chainId":8453,"gasToken":try gasToken,"tokenCodeHash":tokenHash,"entryPointCodeHash":entryPointHash,
      "implementationCodeHash":implementationHash,"paymasterCodeHash":paymasterHash]
  }
  func checkPins(_ value: Any?) throws {
    guard let p = value as? [String:Any], let hashes = p["codeHashes"] as? [String:String] else { throw WalletFailure.invalid }
    try require(try rpcText(p,"entryPoint") == EarnSourceRPC.entryPoint && rpcText(p,"implementation") == EarnSourceRPC.implementation &&
      rpcText(p,"paymaster") == EarnSourceRPC.paymaster && rpcText(p,"gasToken") == gasToken &&
      hashes == ["entryPoint":entryPointHash,"implementation":implementationHash,"paymaster":paymasterHash,"gasToken":tokenHash])
  }
}

internal struct EarnVaultRuntimePolicy {
  let token: String
  let tokenDecimals: Int
  let shareDecimals: Int
  let router: String
  let gasSymbol: String
  let gasDecimals: Int
  // Empty for a native-coin gas payment. Contract-based gas requires every mechanism pinned.
  let gasContracts: Set<String>
  let factory: String?
  // Compiled selector for this family's factory membership check (vault address -> bool).
  let factoryContainsSelector: String
  let contractHashes: [String: String]
  let allowedVaultRuntimeHashes: Set<String>
  // A deployment's independently qualified gas ceilings and allowance-reset convention.
  var guardedGas: EarnGuardedGasPolicy? = nil
  var privateReturnFeeRoute: String? = nil
  var privatePayoutFeeBps: Int? = nil
  var privatePayoutAsset: EarnPayoutAssetPolicy? = nil
  var gasPayout: EarnVaultGasAsset? = nil
  var baseSponsor: EarnBaseSponsorPolicy? = nil
  var existingNativeGasOnly = false
}

internal struct EarnVaultRuntimeVerifier {
  let rpc: StoredTransferRPC

  static func network(_ chain: Int) throws -> NativeMainnetPortfolioRPC.Network {
    switch chain {
    case 1: return .ethereum
    case 4663: return .robinhood
    default: return try .funding(chain)
    }
  }

  func verifyVaultRuntime(descriptor: [String: Any], policy: EarnVaultRuntimePolicy, vault: String, vaultHash: String,
    pin: [String: Any]) async throws {
    let plain = descriptor["family"] as? String == "erc4626"
    let evidence = descriptor["runtime"] as? [String: Any]
    if let evidence {
      try require(try EarnValues.hash(rpcText(evidence, "codeHash")) == vaultHash)
      if let implementation = evidence["implementation"] as? [String: Any] {
        try require(implementation["kind"] as? String == "eip1967")
        let address = try rpcText(implementation, "address")
        let slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
        let pointer = try await rpc.text("eth_getStorageAt", [vault,slot,pin])
        try require(try pointer.lowercased() == "0x" + EarnValues.addressWord(address))
        let code = try await rpc.text("eth_getCode", [address,pin])
        try require(try code != "0x" && earnContractCodeHash(code: code) == EarnValues.hash(rpcText(implementation,"codeHash")))
      }
    } else {
      try require(policy.allowedVaultRuntimeHashes.contains(vaultHash))
    }
    if !plain || evidence == nil {
      if let factory = policy.factory {
        guard let expected = policy.contractHashes[factory] else { throw WalletFailure.invalid }
        let code = try await rpc.text("eth_getCode", [factory,pin])
        try require(try code != "0x" && earnContractCodeHash(code: code) == EarnValues.hash(expected))
        try require(policy.factoryContainsSelector.range(of: "^0x[0-9a-f]{8}$", options: .regularExpression) != nil)
        if let family = descriptor["family"] as? String, ["morpho-v1","morpho-v2"].contains(family) {
          try require(try policy.factoryContainsSelector == EarnMorpho.selector(family == "morpho-v1" ? "isMetaMorpho(address)" : "isVaultV2(address)"))
        }
        let data = try policy.factoryContainsSelector + EarnValues.addressWord(vault)
        let word = try await rpc.text("eth_call", [["to":factory,"data":data],pin])
        try require(try word.lowercased() == "0x" + earnAmountWord(value:"1"))
      } else { try require(plain) }
    }
  }

  func verify(chain: Int, vault: String, policy: EarnVaultRuntimePolicy, descriptor: [String: Any]? = nil) async throws {
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(chain))
    try require(Set([policy.token, policy.router]).union(policy.gasContracts).allSatisfy { policy.contractHashes[$0] != nil })
    let latest = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["latest", false]))
    let block = try EarnValues.hash(rpcText(latest, "hash"))
    let pin = try EarnValues.pinned(block)
    func runtimeHash(_ address: String) async throws -> String {
      _ = try EarnValues.addressWord(address)
      let code = try await rpc.text("eth_getCode", [address, pin])
      try require(code.count > 2)
      return try earnContractCodeHash(code: code)
    }
    for (address, hash) in policy.contractHashes {
      try require(try await runtimeHash(address) == EarnValues.hash(hash))
    }
    let selected = descriptor ?? ["family":"legacy","shareDecimals":policy.shareDecimals]
    guard let shareDecimals = selected["shareDecimals"] as? Int, (0...36).contains(shareDecimals) else { throw WalletFailure.invalid }
    try await verifyVaultRuntime(descriptor:selected, policy:policy, vault:vault, vaultHash:runtimeHash(vault), pin:pin)
    func word(_ to: String, _ data: String) async throws -> String {
      let result = try await rpc.text("eth_call", [["to": to, "data": data], pin])
      try require(result.range(of: "^0x[0-9a-fA-F]{64}$", options: .regularExpression) != nil)
      return String(result.dropFirst(2)).lowercased()
    }
    try require(try await word(vault, "0x38d52e0f") == EarnValues.addressWord(policy.token))
    try require(try await word(vault, "0x313ce567") == earnAmountWord(value: String(shareDecimals)))
    try require(try await word(policy.token, "0x313ce567") == earnAmountWord(value: String(policy.tokenDecimals)))
    let number = try rpcText(latest, "number")
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [number, false]))
    try require(try EarnValues.hash(rpcText(canonical, "hash")) == block)
  }
}

extension EarnVaultRuntimeVerifier {
  /// Do not present shares outside the owner's ERC-4626 redeem limit as liquid.
  func capacity(descriptor: [String: Any], owner: String) async throws -> (assets: String, shares: String) {
    guard ["erc4626","morpho-v1"].contains(descriptor["family"] as? String ?? ""), let chain = descriptor["chainId"] as? Int, let vault = descriptor["address"] as? String else { throw WalletFailure.invalid }
    try require(try earnQuantityValue(value: await rpc.text("eth_chainId", [])) == String(chain))
    _ = try EarnValues.addressWord(vault)
    let ownerWord = try EarnValues.addressWord(owner)
    let latest = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["latest", false]))
    let block = try EarnValues.hash(rpcText(latest, "hash"))
    let pin = try EarnValues.pinned(block)
    func call(_ data: String) async throws -> String {
      try decodePortfolioBalance(value: await rpc.text("eth_call", [["to": vault, "data": data], pin]))
    }
    let balance = try await call("0x70a08231" + ownerWord)
    let shares = try await call("0xd905777e" + ownerWord)
    try require(try EarnValues.atLeast(balance, shares))
    let assets = shares == "0" ? "0" : try await call("0x4cdad506" + earnAmountWord(value: shares))
    let assetLimit = try await call("0xce96cb77" + ownerWord)
    // A disagreeing limit requires provider-specific liquidity semantics.
    try require(try EarnValues.atLeast(assetLimit, assets))
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [rpcText(latest, "number"), false]))
    try require(try EarnValues.hash(rpcText(canonical, "hash")) == block)
    return (assets, shares)
  }
}

extension EarnWithdrawalPolicy {
  func capacity(descriptor: [String: Any], owner: String) async throws -> (assets: String, shares: String) {
    let provider = try EarnVaultRuntimeVerifier.network(chainId)
    return try await EarnVaultRuntimeVerifier(rpc: EarnVaultRPC(network: provider)).capacity(descriptor: descriptor, owner: owner)
  }
}
