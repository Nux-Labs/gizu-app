import Foundation

internal protocol EarnCatalogueJournal {
  var store: WalletStorage { get }
  var walletId: String { get }
  var generation: String { get }
  var catalogueRemote: CatalogueObjects { get }
}

extension EarnCatalogueJournal {
  @MainActor func checkpointSignedActivity(authority: () throws -> Void) async throws {
    do {
      try await WalletCatalogueWriter.syncIfEnrolled(store: store, walletId: walletId, generation: generation,
        remote: catalogueRemote, authority: authority)
    } catch {
      try authority()
      throw WalletCatalogueWriter.ActivityFailure.syncPending
    }
  }
}

/// The checkpoint lives under the device key and original wallet generation. A restored
/// backup must never adopt a remote revision as its own starting point.
@MainActor internal struct WalletCatalogueWriter {
  struct Pending: Codable {
    let root: WalletCatalogue.Object
    let pages: [String]
    let digest: String
    var publishing = false
  }
  struct State: Codable {
    var revision = 0
    var root: String?
    var digest: String?
    var pending: Pending?
    var cleanup: [String] = []
  }

  let store: WalletStorage
  let wallet: WalletRecord
  let remote: CatalogueObjects
  private var file: String { "gizu-sync-\(wallet.journalId).enc" }
  private var aad: Data { Data("gizu-sync:v1:\(wallet.id):\(wallet.journalId)".utf8) }

  static func eligible(_ wallet: WalletRecord) -> Bool {
    wallet.verified && wallet.id == wallet.journalId && wallet.catalogueRevision == nil && !wallet.earnRecoveryRequired
  }

  func enrolled() throws -> Bool { try store.files.exists(file) }

  static func syncIfEnrolled(store: WalletStorage, walletId: String, generation: String,
    remote: CatalogueObjects, authority: () throws -> Void) async throws {
    let current = try store.load()
    defer { current.close() }
    try require(current.id == walletId && current.journalId == generation)
    let writer = Self(store: store, wallet: current, remote: remote)
    guard try writer.enrolled() else { return }
    _ = try await writer.sync(authority: authority)
    try authority()
  }

  enum ActivityFailure: Error { case syncPending }
  enum ActivitySync { case command, observation }

  /// The command can persist progress even when its provider returns an error.
  /// Never replay the command merely to retry publishing its latest journal.
  static func trackingActivity<T>(store: WalletStorage, remote: CatalogueObjects,
    mode: ActivitySync = .command, authority: () throws -> Void, action: () async throws -> T) async throws -> T {
    let original = try store.load()
    original.close() // Only its identity and journal location are needed across the command.
    let enrolled = try Self(store: store, wallet: original, remote: remote).enrolled()
    guard enrolled else { return try await action() }

    func publish() async throws {
      try authority()
      let latest = try store.load()
      defer { latest.close() }
      try require(latest.id == original.id && latest.journalId == original.journalId)
      _ = try await Self(store: store, wallet: latest, remote: remote).sync(onlyIfChanged: true, authority: authority)
    }
    let result: T
    do { result = try await action() }
    catch {
      try? await publish()
      throw error
    }
    do { try await publish() }
    catch {
      try authority()
      if mode == .command { throw ActivityFailure.syncPending }
    }
    return result
  }

  func state() throws -> State {
    guard try store.files.exists(file) else { return State() }
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    let bytes = try WalletEnvelope.decrypt(store.files.read(file), key: key, aad: aad)
    return try JSONDecoder().decode(State.self, from: bytes)
  }

  private func save(_ state: State) throws {
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    try store.files.write(file, bytes: WalletEnvelope.encrypt(JSONEncoder().encode(state), key: key, aad: aad))
  }

  private func snapshot() throws -> [String: Any] {
    let directory = try store.files.url("wallet.enc").deletingLastPathComponent()
    let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    let generation = wallet.journalId
    let active = "operations-\(generation).enc"
    let swap = StoredSwapFile(store: store, record: wallet)
    var history: [[String: Any]] = []
    for name in names.sorted() where name.hasSuffix("-\(generation).enc") && name != active && name != file {
      var domain = String(name.dropLast("-\(generation).enc".count))
      let payload: [String: Any]
      switch domain {
      case "gizu-swap":
        guard let saved = try swap.load() else { throw WalletFailure.invalid }
        _ = try StoredSwapFile.cataloguePhase(saved, walletId: wallet.id, generation: generation)
        payload = saved
      case "gizu-confidential-withdrawal":
        payload = try CashoutJournal(store: store, record: wallet).catalogueData()
      case "gizu-earn-flow":
        payload = try EarnFlowJournal(store: store, record: wallet).catalogueData()
      case _ where domain == "gizu-earn-vault" || domain.hasPrefix("gizu-earn-child-"):
        payload = try EarnVaultJournal.catalogueData(store: store, record: wallet, namespace: domain)
        // These Swift execution journals have a different schema from Android vault journals.
        domain = "ios-" + domain
      case "gizu-holdings":
        payload = try swap.portfolio.catalogueData()
      case "gizu-funding-reservations":
        guard let saved = try FundingReservations(store: store, record: wallet).catalogueData() else { continue }
        payload = saved
      default:
        throw WalletCatalogueRemote.Failure.incompatibleHistory
      }
      history.append(["domain": domain, "generation": generation, "name": name,
        "data": String(decoding: try Self.json(payload), as: UTF8.self)])
    }
    return ["version": 1, "history": history, "scanned": -1, "target": -1, "count": 0,
      "metadata": ["roleRegistry": wallet.roleRegistry, "earnChain": wallet.earnChain,
        "earnCycleIndex": wallet.earnCycleIndex, "earnCycles": wallet.earnCycles,
        "discoveryHighWater": -1, "discoveryRecoveryRequired": false] as [String: Any]]
  }

  private static func json(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
  }

  private func checkWallet() throws {
    try Task.checkCancellation()
    let current = try store.load()
    defer { current.close() }
    try require(Self.eligible(current) && current.id == wallet.id && current.journalId == wallet.journalId)
  }

  func sync(onlyIfChanged: Bool = false, authority: () throws -> Void) async throws -> Int {
    try checkWallet()
    try authority()
    let crypto = try WalletCatalogue(entropy: wallet.entropy)
    var state = try state()
    var value = try snapshot()
    let fingerprint = digest(try Self.json(value)).base64URL
    if onlyIfChanged && state.pending == nil && state.cleanup.isEmpty && state.digest == fingerprint { return state.revision }
    var root = try await remote.get(crypto.locator, token: crypto.token)
    try authority()
    // The previous CAS may still be in flight. Never retire its pages until we know
    // which root won. Replay only the identical manifest after every page was acknowledged.
    if let pending = state.pending, pending.publishing,
      (root?.revision ?? 0) == state.revision, root?.ciphertext == state.root {
      try authority()
      do {
        root = try await remote.put(crypto.locator, token: crypto.token, expected: state.revision,
          ciphertext: pending.root.ciphertext)
      } catch WalletCatalogueRemote.Failure.conflict {
        root = try await remote.get(crypto.locator, token: crypto.token)
      }
      guard root?.revision == pending.root.revision, root?.ciphertext == pending.root.ciphertext
      else { throw WalletCatalogueRemote.Failure.conflict }
    }
    if let pending = state.pending, root?.revision == pending.root.revision,
      root?.ciphertext == pending.root.ciphertext {
      state.root = pending.root.ciphertext
      state.revision = pending.root.revision
      state.digest = pending.digest
      state.pending = nil
      try save(state)
    }
    guard (root?.revision ?? 0) == state.revision, root?.ciphertext == state.root
    else { throw WalletCatalogueRemote.Failure.conflict }
    let prior: [[String]]
    if let root {
      let manifest = try JSONDecoder().decode(WalletCatalogue.Manifest.self, from: crypto.open(root, id: crypto.locator))
      prior = [manifest.pages] + manifest.previousPages
    } else { prior = [] }
    // Never delete a referenced page. An interrupted PUT can have succeeded even if no ACK arrived.
    if let abandoned = state.pending {
      state.cleanup += abandoned.pages
      state.pending = nil
    }
    let retained = Set(prior.flatMap { $0 })
    state.cleanup = Array(Set(state.cleanup).subtracting(retained)).sorted()
    try save(state)
    while let id = state.cleanup.last {
      try authority()
      try await remote.delete(id, token: crypto.token)
      state.cleanup.removeLast()
      try save(state)
    }
    if state.digest == fingerprint { return state.revision }
    try require(state.revision < Int(Int32.max))
    let next = state.revision + 1
    guard var history = value["history"] as? [[String: Any]] else { throw WalletFailure.invalid }
    for i in history.indices { history[i]["snapshotRevision"] = next }
    value["history"] = history
    let bytes = try Self.json(value)
    try require(bytes.count <= WalletCatalogue.maxSize)
    var ids: [String] = []
    for _ in stride(from: 0, to: bytes.count, by: WalletCatalogue.pageSize) {
      ids.append(try crypto.pageID(random: randomBytes()))
    }
    let manifest = WalletCatalogue.Manifest(version: 1, size: bytes.count,
      digest: digest(bytes).map { String(format: "%02x", $0) }.joined(),
      pages: ids, previousPages: Array(prior.prefix(2)))
    let object = try crypto.seal(JSONEncoder().encode(manifest), id: crypto.locator, revision: next)
    state.pending = Pending(root: object, pages: ids, digest: fingerprint)
    state.cleanup = Array(prior.dropFirst(2).flatMap { $0 })
    try save(state)
    for (index, id) in ids.enumerated() {
      try authority()
      try Task.checkCancellation()
      let start = index * WalletCatalogue.pageSize
      let page = try crypto.seal(bytes.subdata(in: start..<min(start + WalletCatalogue.pageSize, bytes.count)),
        id: id, revision: 1)
      let ack = try await remote.put(id, token: crypto.token, expected: 0, ciphertext: page.ciphertext)
      try require(ack.version == 1 && ack.revision == 1 && ack.ciphertext == page.ciphertext)
    }
    try checkWallet()
    try authority()
    state.pending?.publishing = true
    try save(state)
    let ack = try await remote.put(crypto.locator, token: crypto.token, expected: state.revision, ciphertext: object.ciphertext)
    try require(ack.version == 1 && ack.revision == next && ack.ciphertext == object.ciphertext)
    state.root = object.ciphertext
    state.digest = fingerprint
    state.revision = next
    state.pending = nil
    try save(state)
    return next
  }
}


@available(iOS 18.0, *)
extension WalletCeremony {
  func syncWalletCatalogue(_ walletId: String) async throws -> [String: Any] {
    let wallet = try store.load()
    defer { wallet.close() }
    try require(wallet.id == walletId && WalletCatalogueWriter.eligible(wallet))
    let screen = try await presentWalletUI()
    try await screen.confirm("Sync encrypted wallet activity",
      "Save wallet activity and automatically sync Swap, private withdrawal and Earn activity. Submissions wait if sync is unavailable. Keep your exported backup and original passkey.",
      action: "Authorize sync")
    _ = try await authorize(wallet.credential, walletId: walletId, purpose: "wallet-catalogue-sync:v1")
    try checkAuthorization()
    let writer = WalletCatalogueWriter(store: store, wallet: wallet, remote: WalletCatalogueRemote())
    var status = WalletDiscoveryState().status(recoveryRequired: false)
    status["canSyncCatalogue"] = true
    do {
      status["revision"] = try await writer.sync(authority: checkAuthorization)
      status["phase"] = "ready"
      status["synced"] = true
    } catch WalletCatalogueRemote.Failure.incompatibleHistory {
      status["phase"] = "error"
      status["messageCode"] = "incompatibleHistory"
    } catch WalletCatalogueRemote.Failure.conflict {
      status["phase"] = "error"
      status["messageCode"] = "catalogueChanged"
    }
    status["revision"] = try writer.state().revision
    return status
  }
}
