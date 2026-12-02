import Foundation

/// The Android ordinary transfer journal uses native MON on chain 10143.
internal struct RestoredPayment: Equatable {
  let hash: String
  let from: String
  let to: String
  let valueWei: String
  let amountMON: String

  static func load(store: WalletStorage, wallet: WalletRecord) throws -> [Self] {
    guard let revision = wallet.catalogueRevision, let key = try store.keys.existing()
    else { throw WalletFailure.unavailable }
    let encrypted = try store.files.read("gizu-catalogue-\(wallet.journalId).enc", limit: WalletCatalogue.maxSize + 36)
    var bytes = try WalletEnvelope.decrypt(encrypted, key: key,
      aad: Data("gizu-catalogue:v1:\(wallet.id):\(wallet.journalId)".utf8))
    defer { bytes.wipe() }
    try require(bytes.count > 4 && bytes.prefix(4).reduce(0) { ($0 << 8) | Int($1) } == revision)
    let snapshot = try JSONDecoder().decode(WalletCatalogue.Snapshot.self, from: bytes.dropFirst(4))
    return try payments(in: snapshot, walletId: wallet.id)
  }

  static func payments(in snapshot: WalletCatalogue.Snapshot, walletId: String) throws -> [Self] {
    struct Journal: Decodable {
      struct Operation: Decodable {
        struct Step: Decodable {
          let status: String
          let raw, transactionHash, from, to, valueWei: String?
        }
        let steps: [Step]
      }
      let version: Int
      let walletId: String
      let operations: [Operation]
    }
    var pending: [String: Self] = [:]
    var terminal = Set<String>()
    for row in snapshot.history where row.domain == "gizu-stored-operations" {
      let journal = try JSONDecoder().decode(Journal.self, from: Data(row.data.utf8))
      try require(journal.version == 1 && journal.walletId.caseInsensitiveCompare(walletId) == .orderedSame)
      for operation in journal.operations {
        for step in operation.steps where step.raw != nil {
          guard let hash = step.transactionHash?.lowercased(),
            hash.range(of: #"^0x[0-9a-f]{64}$"#, options: .regularExpression) != nil,
            let from = step.from?.lowercased(), let to = step.to?.lowercased(),
            [from, to].allSatisfy({ $0.range(of: #"^0x[0-9a-f]{40}$"#, options: .regularExpression) != nil }),
            let amount = step.valueWei else { throw WalletFailure.invalid }
          let mon = decimalText(try decimalValue(amount) / 1_000_000_000_000_000_000)
          let payment = Self(hash: hash, from: from, to: to, valueWei: amount, amountMON: mon)
          if let existing = pending[hash] { try require(existing == payment) }
          pending[hash] = payment
          if ["finalized", "reverted"].contains(step.status) { terminal.insert(hash) }
        }
      }
    }
    return pending.values.filter { !terminal.contains($0.hash) }.sorted { $0.hash < $1.hash }
  }

  func check(rpc: StoredTransferRPC) async throws -> TransferStepStatus {
    try require(try quantity(await rpc.text("eth_chainId", [])) == Decimal(WalletLimits.chainID))
    let result = try await rpc.call("eth_getTransactionReceipt", [hash])
    if result is NSNull { return .pending }
    guard let receipt = result as? [String: Any],
      let tx = try await rpc.call("eth_getTransactionByHash", [hash]) as? [String: Any]
    else { throw WalletFailure.invalid }
    try require(try rpcText(tx, "hash").lowercased() == hash
      && rpcText(tx, "from").lowercased() == from && rpcText(tx, "to").lowercased() == to
      && quantity(rpcText(tx, "value")) == decimalValue(valueWei)
      && rpcText(tx, "blockHash").lowercased() == rpcText(receipt, "blockHash").lowercased())
    return try await finalizedTransferStatus(receipt, hash: hash, from: from, to: to, rpc: rpc)
  }
}


@available(iOS 18.0, *)
extension WalletCeremony {
  func reviewRestoredPayments(_ walletId: String) async throws {
    let record = try store.load()
    defer { record.close() }
    try require(record.id == walletId && record.catalogueRevision != nil)
    try checkPrivateRead(record)
    let payments = try RestoredPayment.load(store: store, wallet: record)
    record.close()
    let name = "gizu-payment-status-\(record.journalId).enc"
    let aad = Data("gizu-payment-status:v1:\(walletId):\(record.journalId)".utf8)
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    var results: [String: String] = [:]
    if try store.files.exists(name) {
      let clear = try WalletEnvelope.decrypt(store.files.read(name), key: key, aad: aad)
      results = try JSONDecoder().decode([String: String].self, from: clear)
    }
    let screen = try await presentWalletUI()
    var message = payments.isEmpty ? "No pending ordinary transfers in this catalogue." :
      "Checking a payment keeps the restored wallet read-only."
    while true {
      try checkPrivateRead(record)
      guard let hash = try await screen.choosePayment(payments, results: results, message: message),
        let payment = payments.first(where: { $0.hash == hash }) else { return }
      try checkPrivateRead(record)
      let status: TransferStepStatus
      do {
        status = try await payment.check(rpc: StoredMonadRPC())
      } catch {
        try checkPrivateRead(record)
        message = "Status could not be verified. The payment is still pending."
        continue
      }
      let current = try store.load()
      defer { current.close() }
      try require(current.id == walletId && current.journalId == record.journalId)
      try checkPrivateRead(current)
      if status == .pending {
        message = "The payment is still pending."
      } else {
        results[hash] = status == .finalized ? "Confirmed" : "Failed"
        try store.files.write(name, bytes: WalletEnvelope.encrypt(JSONEncoder().encode(results), key: key, aad: aad))
        message = "Payment status updated. The restored wallet is still read-only."
      }
    }
  }
}
