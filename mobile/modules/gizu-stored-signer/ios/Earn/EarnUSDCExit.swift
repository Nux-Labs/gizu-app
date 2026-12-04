import Foundation

/// Lives inside the encrypted redemption record. Only the stage and verified amounts cross the bridge.
internal struct EarnRedemptionReturn: Codable, Equatable {
  static let originAsset = "nep141:eth-" + EarnValues.usdc.lowercased() + ".omft.near"
  let operationId, owner, account, recipient, amount, minimum, maximum, baseline,
    quoteEnvelope: String
  let raw, hash: String
  let nonce, deadline: UInt64
  struct Sweep: Codable, Equatable {
    let balance, gasPrice: String
  }
  var sweep: Sweep?
  var stage = "signed"
  var ethRemaining: String?
  var credit: String?
  var outstanding: Bool { stage != "credited" && stage != "reverted" }

  var snapshot: [String: Any] {
    var result: [String: Any] = ["stage": stage, "amountAtoms": amount, "minimumAtoms": minimum]
    result["retryable"] = stage == "signed" && deadline > UInt64(Date().timeIntervalSince1970)
    result["ethWei"] = ethRemaining
    result["creditAtoms"] = credit
    return result
  }
  var expected: [String: Any] {
    [
      "operationId": operationId, "revision": 1, "sourceOwner": owner,
      "confidentialAccount": account,
      "depositAddress": recipient,
      "originAsset": sweep == nil ? Self.originAsset : "nep141:eth.omft.near",
      "amountAtoms": amount,
      "transactionHash": hash, "baselineEnvelope": baseline, "quoteEnvelope": quoteEnvelope,
      "minimumCreditAtoms": minimum, "maximumCreditAtoms": maximum,
    ]
  }
  mutating func acceptCredit(_ proof: [String: Any], now: Int64) throws {
    try require(stage == "awaitingSettlement")
    guard
      let verified = try verifiedEarnPrivateCredit(
        proof, expected: expected, id: operationId, account: account, now: now,
        allowHistorySurplus: true)
    else { return }
    credit = verified
    stage = "credited"
  }

  /// A successful transfer receipt proves public delivery. Only the private settlement proof completes this operation.
  mutating func observe(_ rpc: StoredTransferRPC) async throws {
    guard ["signed", "pending", "conflict"].contains(stage) else { return }
    try require(try EarnValues.uint(await rpc.text("eth_chainId", [])) == 1)
    let observed = try await rpc.call("eth_getTransactionReceipt", [hash])
    guard let receipt = observed as? [String: Any] else {
      try require(observed is NSNull)
      let transaction = try await rpc.call("eth_getTransactionByHash", [hash])
      if let tx = transaction as? [String: Any] {
        try require(try EarnValues.hash(rpcText(tx, "hash")) == hash)
        stage = "pending"
      } else {
        try require(transaction is NSNull)
        let latest = try EarnValues.uint(
          await rpc.text("eth_getTransactionCount", [owner, "latest"]))
        let pending = try EarnValues.uint(
          await rpc.text("eth_getTransactionCount", [owner, "pending"]))
        stage = latest == nonce && pending == nonce ? "signed" : "conflict"
      }
      return
    }
    try require(
      try EarnValues.hash(rpcText(receipt, "transactionHash")) == hash
        && rpcText(receipt, "from").lowercased() == owner.lowercased()
        && rpcText(receipt, "to").lowercased()
          == (sweep == nil ? EarnValues.usdc : recipient).lowercased()
    )
    let height = try rpcText(receipt, "blockNumber")
    let block = try EarnValues.hash(rpcText(receipt, "blockHash"))
    let canonical = try EarnValues.object(await rpc.call("eth_getBlockByNumber", [height, false]))
    let final = try EarnValues.object(await rpc.call("eth_getBlockByNumber", ["finalized", false]))
    guard try EarnValues.hash(rpcText(canonical, "hash")) == block,
      try EarnValues.uint(rpcText(final, "number")) >= EarnValues.uint(height)
    else {
      stage = "pending"
      return
    }
    let status = try rpcText(receipt, "status")
    if status == "0x0" {
      stage = "reverted"
      return
    }
    try require(status == "0x1")
    if let sweep {
      let tx = try EarnValues.object(await rpc.call("eth_getTransactionByHash", [hash]))
      try require(
        try EarnValues.hash(rpcText(tx, "hash")) == hash
          && EarnValues.hash(rpcText(tx, "blockHash")) == block
          && rpcText(tx, "from").lowercased() == owner.lowercased()
          && rpcText(tx, "to").lowercased() == recipient.lowercased()
          && rpcText(tx, "input") == "0x" && EarnValues.uint(rpcText(tx, "nonce")) == nonce
          && EarnValues.uint(rpcText(tx, "type")) == 0
          && EarnValues.uint(rpcText(tx, "gas")) == 21000
          && earnQuantityValue(value: rpcText(tx, "value")) == amount
          && earnQuantityValue(value: rpcText(tx, "gasPrice")) == sweep.gasPrice
          && EarnValues.uint(rpcText(receipt, "gasUsed")) == 21000
          && earnQuantityValue(value: rpcText(receipt, "effectiveGasPrice")) == sweep.gasPrice)
    } else {
      try verifyTokenTransfer(receipt)
    }
    ethRemaining = try earnQuantityValue(
      value: await rpc.text("eth_getBalance", [owner, EarnValues.pinned(block)]))
    stage = "awaitingSettlement"
  }

  private func verifyTokenTransfer(_ receipt: [String: Any]) throws {
    guard let logs = receipt["logs"] as? [[String: Any]] else {
      throw WalletFailure.invalid
    }
    let topics = try [
      cashoutHash("Transfer(address,address,uint256)"), "0x" + EarnValues.addressWord(owner),
      "0x" + EarnValues.addressWord(recipient),
    ]
    let transfers = logs.filter {
      ($0["address"] as? String)?.lowercased() == EarnValues.usdc.lowercased()
        && ($0["topics"] as? [String])?.map({ $0.lowercased() }) == topics
        && $0["removed"] as? Bool != true
    }
    try require(
      try transfers.count == 1
        && decodePortfolioBalance(value: rpcText(transfers[0], "data")) == amount)
  }
}

extension EarnVaultJournal {
  @MainActor func sendReturn(
    _ row: EarnVaultRecord, slot: WritableKeyPath<EarnVaultRecord, EarnRedemptionReturn?>,
    authorize: () throws -> Void,
    broadcast: (String) async throws -> String
  ) async throws -> EarnVaultRecord {
    try authorize()
    try await checkpointSignedActivity(authority: authorize)
    try authorize()
    let current = try get(row.operationId)
    guard current.revision == row.revision, let exit = current[keyPath: slot],
      exit.stage == "signed",
      exit.deadline > UInt64(Date().timeIntervalSince1970)
    else { throw WalletFailure.invalid }
    let hash = try await broadcast(exit.raw)
    try authorize()
    try require(try EarnValues.hash(hash) == exit.hash)
    return try update(current.operationId, revision: current.revision) {
      $0[keyPath: slot]?.stage = "pending"
    }
  }
}
