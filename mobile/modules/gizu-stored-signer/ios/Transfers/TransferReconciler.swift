import Foundation

internal func reconcile(_ journal: StoredOperationJournal, rpc: StoredTransferRPC) async throws {
  let operations = try journal.all()
  if operations.allSatisfy({ $0.unresolved.isEmpty }) { return }
  try require(try quantity(await rpc.text("eth_chainId", [])) == Decimal(WalletLimits.chainID))
  for operation in operations {
    var steps = operation.steps
    for index in steps.indices where steps[index].raw != nil && !steps[index].terminal {
      var step = steps[index]
      guard let hash = step.transactionHash, let nonce = step.nonce else {
        throw WalletFailure.invalid
      }

      let receipt = try await rpc.call("eth_getTransactionReceipt", [hash])
      step.conflict = false
      if let receipt = receipt as? [String: Any] {
        step.status = try await finalizedTransferStatus(receipt, hash: hash, from: step.from, to: step.to, rpc: rpc)
      } else {
        try require(receipt is NSNull)
        let transaction = try await rpc.call("eth_getTransactionByHash", [hash])
        if let tx = transaction as? [String: Any] {
          try require(
            try rpcText(tx, "hash").lowercased() == hash.lowercased()
              && rpcText(tx, "from").lowercased() == step.from.lowercased()
              && quantity(rpcText(tx, "nonce")) == decimalValue(nonce))
          step.status = .pending
        } else {
          try require(transaction is NSNull)
          let latest = try quantity(
            await rpc.text("eth_getTransactionCount", [step.from, "latest"]))
          let pending = try quantity(
            await rpc.text("eth_getTransactionCount", [step.from, "pending"]))
          let expected = try decimalValue(nonce)
          try require(pending >= latest)
          step.conflict = latest > expected || pending > expected
          step.status =
            !step.conflict && latest == expected && pending == expected ? .signed : .unknown
        }
      }

      steps[index] = step
    }

    if steps != operation.steps {
      try journal.update(operation.operationId, revision: operation.revision) { value in
        value.steps = steps
        if steps.contains(where: { $0.status == .reverted }) { value.cancelled = true }
      }
    }
  }
}


internal func finalizedTransferStatus(_ receipt: [String: Any], hash: String, from: String,
  to: String, rpc: StoredTransferRPC) async throws -> TransferStepStatus {
  try require(
    try rpcText(receipt, "transactionHash").lowercased() == hash.lowercased()
      && rpcText(receipt, "from").lowercased() == from.lowercased()
      && rpcText(receipt, "to").lowercased() == to.lowercased())
  let block = try rpcText(receipt, "blockNumber")
  let blockHash = try rpcText(receipt, "blockHash").lowercased()
  try require(blockHash.range(of: #"^0x[0-9a-f]{64}$"#, options: .regularExpression) != nil)
  guard
    let canonical = try await rpc.call("eth_getBlockByNumber", [block, false])
      as? [String: Any],
    let final = try await rpc.call("eth_getBlockByNumber", ["finalized", false])
      as? [String: Any]
  else { throw WalletFailure.invalid }
  let status = try rpcText(receipt, "status")
  try require(["0x0", "0x1"].contains(status))
  let finalized =
    try rpcText(canonical, "hash").lowercased() == blockHash
    && quantity(rpcText(canonical, "number")) == quantity(block)
    && quantity(rpcText(final, "number")) >= quantity(block)
  return finalized ? (status == "0x1" ? .finalized : .reverted) : .pending
}
