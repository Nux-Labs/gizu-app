import CryptoKit
import Foundation

/// Terms are recovered from the authenticated parent flow, never accepted over the Expo bridge.
internal struct EarnEthereumDepositBinding {
  let flowId: String
  let operationId: String
  let registry: String
  let catalogueRow: String
  let generation: String
  let cycle: Int
  let slot: Int
  let recipient: String
  let minimumAssets, maximumAssets, receivedAssets, assetCost, minimumShares, gasCap, reserve: String
  let runtime: EarnVaultRuntimePolicy

  @MainActor init(row: EarnFlowRecord, child: EarnFlowChild, runtime: EarnVaultRuntimePolicy) throws {
    let saved = try EarnFlowHost.object(row.reservation)
    let descriptor = try EarnValues.object(saved["descriptor"] as Any)
    let asset = try EarnValues.object(descriptor["asset"] as Any)
    try require(row.withdrawalRequest == nil && child.engine == "vault-deposit" && row.chainId == 1 &&
      descriptor["executionPolicyId"] as? String == "ethereum-morpho-v2-deposit-v1" &&
      descriptor["family"] as? String == "morpho-v2" &&
      (descriptor["address"] as? String)?.lowercased() == EarnValues.vault.lowercased() &&
      (asset["address"] as? String)?.lowercased() == EarnValues.usdc.lowercased() &&
      runtime.router.lowercased() == EarnValues.router.lowercased() && runtime.token.lowercased() == EarnValues.usdc.lowercased())
    let publicRow = try EarnFlowHost.object(row.snapshot)
    let review = try EarnValues.object(publicRow["review"] as Any)
    let depositChildren = row.children.filter { $0.engine == "vault-deposit" }
    guard let index = depositChildren.firstIndex(where: { $0.childId == child.childId }),
      let reviewed = review["deposits"] as? [[String: Any]], let investments = publicRow["investments"] as? [[String: Any]],
      reviewed.count == depositChildren.count, investments.count == reviewed.count, reviewed.indices.contains(index),
      reviewed[index]["slot"] as? Int == index, investments[index]["slot"] as? Int == index,
      let cycleIndex = saved["cycleIndex"] as? Int else { throw WalletFailure.invalid }
    let bounds = reviewed[index], investment = investments[index]
    recipient = try rpcText(bounds, "recipient")
    try require(try recipient.lowercased() == rpcText(investment, "recipient").lowercased())
    flowId = row.id
    operationId = "deposit_" + SHA256.hash(data: Data("\(row.id):\(child.childId)".utf8)).map { String(format: "%02x", $0) }.joined()
    generation = try rpcText(saved, "walletGeneration")
    registry = row.registry
    catalogueRow = row.reservation
    cycle = cycleIndex
    slot = index
    minimumAssets = try rpcText(bounds, "minimumAssetsAtoms")
    maximumAssets = try rpcText(bounds, "estimatedAssetsAtoms")
    minimumShares = try rpcText(bounds, "minimumSharesAtoms")
    gasCap = try rpcText(bounds, "maximumFeeAtoms")
    reserve = try rpcText(bounds, "withdrawalReserveAtoms")
    assetCost = try rpcText(bounds, "assetCostAtoms")
    receivedAssets = try rpcText(investment, "receivedAtoms")
    self.runtime = runtime
  }

  func checkWallet(_ wallet: WalletRecord, walletId: String) throws {
    try require(wallet.verified && wallet.id == walletId && wallet.journalId == generation &&
      !wallet.earnRecoveryRequired && !wallet.discoveryRecoveryRequired)
    let saved = try EarnValues.object(JSONSerialization.jsonObject(with: Data(catalogueRow.utf8)))
    let ref = try EarnValues.object(saved["vaultRef"] as Any)
    guard let history = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]],
      let record = history.first(where: { $0["cycleIndex"] as? Int == cycle }),
      let localRef = record["vaultRef"] as? [String: Any],
      NSDictionary(dictionary: localRef).isEqual(to: ref), record["depositJourneyId"] as? String == flowId,
      record["walletGeneration"] as? String == generation,
      saved["registryBodyHash"] as? String == record["registryBodyHash"] as? String,
      let distribution = record["distribution"] as? [String: Any], let weights = distribution["weightsBps"] as? [Int],
      weights.indices.contains(slot) else { throw WalletFailure.invalid }
    let owners = try deriveEarnDistributionAddresses(entropy: wallet.entropy, chainId: 1, cycleIndex: UInt32(cycle), count: UInt32(weights.count))
    try require(owners[slot].lowercased() == recipient.lowercased())
  }

  func checkState(_ state: EarnExecutionState) throws {
    try require(state.owner.lowercased() == recipient.lowercased() && state.chainId == 1 &&
      state.vaultAsset.lowercased() == runtime.token && state.tokenDecimals == 6 &&
      runtime.allowedVaultRuntimeHashes.contains(state.vaultCodeHash) &&
      runtime.contractHashes[runtime.token] == state.tokenCodeHash &&
      runtime.contractHashes[runtime.router] == state.routerCodeHash)
  }

  func checkCalls(_ calls: [EarnExecutionCall], proposal: EarnVaultProposal, previouslySigned: [EarnVaultStep]) throws {
    guard let router = calls.last, router.to.lowercased() == EarnValues.router.lowercased(),
      router.data.utf8.count >= 10 + 64 * 3 else { throw WalletFailure.invalid }
    // The immutable Rust-constructed Morpho router call carries the 1e27-scaled maximum
    // share price as its third ABI word. Cross multiplication checks the frozen share floor.
    let word = String(router.data.dropFirst(10 + 64 * 2).prefix(64))
    let price = try decodePortfolioBalance(value: "0x" + word)
    let cap = try earnAmountProduct(left: proposal.amountAtoms, right: "1000000000000000000000000000")
    try require(price != "0" && (try EarnValues.atLeast(cap, earnAmountProduct(left: price, right: minimumShares))))
    let signedCaps = try previouslySigned.map { try earnAmountProduct(left: $0.gasLimit, right: $0.maxFeePerGasWei) }
    let newCaps = try calls.map { try earnAmountProduct(left: String($0.gasLimit), right: $0.maxFeePerGasWei) }
    try require(try EarnValues.atLeast(gasCap, earnAmountSum(values: signedCaps + newCaps)))
  }

  func proposal(_ plan: [String: Any], now: UInt64) throws -> EarnVaultProposal {
    let fees = try EarnValues.object(plan["fees"] as Any), simulation = try EarnValues.object(plan["simulation"] as Any)
    let assets = try EarnValues.object(plan["assets"] as Any)
    let token = try EarnValues.object(assets["usdc"] as Any)
    guard plan["operationId"] as? String == operationId, plan["revision"] as? Int == 1,
      plan["profileId"] as? String == "ethereum-usdc", plan["chainId"] as? Int == 1,
      (plan["owner"] as? String)?.lowercased() == recipient.lowercased(),
      (plan["vault"] as? String)?.lowercased() == EarnValues.vault.lowercased(),
      (plan["router"] as? String)?.lowercased() == runtime.router,
      (token["address"] as? String)?.lowercased() == runtime.token, token["decimals"] as? Int == 6,
      plan["fusion"] is NSNull, let expires = plan["expiresAtMs"] as? UInt64, expires > now,
      let nonce = UInt64(try rpcText(plan, "nonce")), let deadline = UInt64(try rpcText(plan, "deadline")),
      let calls = simulation["deposit"] as? [[String: Any]], (1...2).contains(calls.count) else { throw WalletFailure.invalid }
    let amount = try rpcText(plan, "depositAmount"), gas = try rpcText(plan, "depositGasBudgetWei")
    let retained = try rpcText(plan, "withdrawalReserveWei")
    try require(try EarnValues.atLeast(amount, minimumAssets) && EarnValues.atLeast(maximumAssets, amount) &&
      EarnValues.atLeast(receivedAssets, earnAmountSum(values: [amount, assetCost])) &&
      EarnValues.atLeast(gasCap, gas) && EarnValues.atLeast(retained, reserve))
    let limits = try calls.map { call -> UInt64 in
      guard let value = UInt64(try rpcText(call, "gasLimit")) else { throw WalletFailure.invalid }
      return value
    }
    return try EarnVaultProposal(kind: "vaultDeposit", operationId: operationId, revision: 1, chainId: 1,
      expectedFrom: recipient, vault: EarnValues.vault, token: EarnValues.usdc, router: EarnValues.router,
      amountAtoms: amount, deadline: deadline, slippageBps: 10, nonce: nonce, gasLimits: limits,
      maxFeePerGasWei: rpcText(fees, "maximumDepositFeeWei"), priorityFeePerGasWei: rpcText(fees, "priorityFeeWei"),
      maximumGasCostWei: gas, withdrawalReserveWei: retained, cycleIndex: UInt32(cycle), investmentSlot: UInt32(slot))
  }
}

/// Adapter to the existing transaction engine. Only the canonical-reference signing entry
/// is implemented. JS has no access to either the signer or the saved child proposal.
internal final class EarnEthereumDepositSigner: EarnExecutionOperationProtocol, @unchecked Sendable {
  private let core: EarnVaultOperationV3Protocol
  private let binding: EarnEthereumDepositBinding
  private let revision: UInt64
  private var hash: String?
  init(_ core: EarnVaultOperationV3Protocol, binding: EarnEthereumDepositBinding, revision: UInt64) {
    self.core = core
    self.binding = binding
    self.revision = revision
  }
  func prepare(revision: UInt64, current: EarnExecutionState) throws -> String {
    try require(revision == self.revision)
    try binding.checkState(current)
    let result = try EarnValues.object(JSONSerialization.jsonObject(with: Data(core.prepare(snapshotJson: Self.json(current)).utf8)))
    hash = try EarnValues.hash(rpcText(result, "reviewHash"))
    return try rpcText(result, "review")
  }
  func approve(revision: UInt64, reviewHash: String) throws {
    try require(self.revision == revision && hash == reviewHash)
    try core.approve(reviewHash: reviewHash, nowMs: UInt64(Date().timeIntervalSince1970 * 1000))
  }
  func preparedCalls() throws -> [EarnExecutionCall] { try core.preparedCalls() }
  func reviewHash() throws -> String { guard let hash else { throw WalletFailure.invalid }; return hash }
  func invalidate() { hash = nil; core.invalidate() }
  func signNext(revision: UInt64, current: EarnExecutionState) throws -> NativeSignedEarnTransaction { throw WalletFailure.invalid }
  func signNextWithCanonicalReference(revision: UInt64, current: EarnExecutionState, reference: NativeGasReference) throws -> NativeSignedEarnTransaction {
    try require(self.revision == revision)
    try binding.checkState(current)
    try core.observeForSigning(state: current, reference: reference)
    return try core.sign(expectedRevision: revision)
  }
  private static func json(_ s: EarnExecutionState) throws -> String {
    let value: [String: Any] = ["chainId": s.chainId, "owner": s.owner, "nonce": s.nonce, "observedAt": s.observedAt,
      "blockNumber": s.blockNumber, "blockHash": s.blockHash, "parentHash": s.parentHash, "nativeBalanceWei": s.nativeBalanceWei,
      "baseFeeWei": s.baseFeeWei, "usdcBalanceAtoms": s.usdcBalanceAtoms, "shares": s.shares, "allowanceAtoms": s.allowanceAtoms,
      "previewDepositShares": s.previewDepositShares, "maxRedeemShares": s.maxRedeemShares, "vaultAsset": s.vaultAsset,
      "tokenDecimals": s.tokenDecimals, "senderCode": s.senderCode, "tokenCodeHash": s.tokenCodeHash, "vaultCodeHash": s.vaultCodeHash,
      "routerCodeHash": s.routerCodeHash]
    return String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
  }
}
