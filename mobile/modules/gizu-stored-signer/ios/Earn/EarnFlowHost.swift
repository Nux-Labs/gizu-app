import Foundation
import CryptoKit

internal enum EarnFlowFailure: Error { case unsupportedExecutor }

internal enum EarnFlowStatus: String, Codable {
  case prepared, signed, submitted, uncertain, complete, failed
}

internal struct EarnFlowChild: Codable {
  let childId: String
  let engine: String
  var status: EarnFlowStatus = .prepared
}

internal enum EarnFlowWork: Equatable {
  case execute(String), observe(String), recovery, complete
}

internal struct EarnFlowRecord: Codable {
  let id: String
  let chainId: Int
  var registry: String
  let reservation: String
  var review: String
  var snapshot: String
  var children: [EarnFlowChild]
  var withdrawalRequest: String?
  var approvalDigest: String?
  var delegatedReviews: [String: String]?
  var receivedAssets: [String: String]?
  var userOperationHashes: [String:String]?
  var baseDelegations: [String:String]?
  var canonicalHashes: [String: String]?
  var returnInputs: [String: String]?
  var sourceBlobs: [String:String]?
  var payoutBlob: String?
  var archivedReturns: [String: String]?
  var needsReturnRenewal: String?
  var settledRevisions: [String: Int]?
  var returnMinimums: [String: String]?
  var returnDestinations: [String: String]?
  var evidenceBlobs: [String: String]?
  var guardedTranscripts: [String: String]?
  var exitEnvelopes: [String: String]?
  var revision = 1
  var cancelled = false

  func next() throws -> EarnNextAction {
    struct State: Encodable {
      let earnContractVersion = 3
      let children: [EarnFlowChild]
    }
    try require(!children.isEmpty && children.count <= (withdrawalRequest == nil ? 128 : 768))
    try require(Set(children.map(\.childId)).count == children.count)
    var selected: EarnNextAction?
    for start in stride(from: 0, to: children.count, by: 126) {
      let chunk = Array(children[start..<min(start + 126, children.count)])
      if selected != nil { try require(chunk.allSatisfy { $0.status == .prepared }) }
      let action = try nextEarnAction(stateJson: String(decoding:
        JSONEncoder().encode(State(children: chunk)), as: UTF8.self))
      if case .complete = action { continue }
      if selected == nil { selected = action }
    }
    return selected ?? .complete
  }
}

/// Each mutation runs synchronously in the module's exclusive wallet ceremony.
/// A crash after claiming a child always resumes through its provider's read-only lookup.
internal final class EarnFlowJournal: EarnCatalogueJournal {
  let store: WalletStorage
  let generation: String
  let walletId: String
  let catalogueRemote: CatalogueObjects
  private var name: String { "gizu-earn-flow-\(generation).enc" }
  private var aad: Data { Data("gizu:earn-flow:v3:\(walletId):\(generation)".utf8) }

  init(store: WalletStorage, record: WalletRecord, catalogueRemote: CatalogueObjects = WalletCatalogueRemote()) {
    self.catalogueRemote = catalogueRemote
    self.store = store
    generation = record.journalId
    walletId = record.id
  }

  struct Admission: Codable, Equatable {
    let id: String
    let registry: String
    let ref: String
    let budget: String
  }
  private struct Pointer: Codable {
    let id, body, registry: String
    let withdrawal: Bool
  }
  private struct Archive: Codable { let row: Pointer; let previous: String? }
  private struct Contents: Codable {
    // Original encrypted journal representation. Converted during the next mutation.
    var records: [EarnFlowRecord] = []
    var admission: Admission?
    var active: [Pointer]?
    var archive: String?
    var waiting: [String: String]?
    var privateFundingBlob: String?
    var completedFunding: [String:String]?
  }
  private func load() throws -> Contents {
    let wallet = try store.load()
    defer { wallet.close() }
    try require(wallet.verified && wallet.id == walletId && wallet.journalId == generation)
    guard try store.files.exists(name) else { return Contents() }
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    var clear = try WalletEnvelope.decrypt(store.files.read(name), key: key, aad: aad)
    defer { clear.wipe() }
    return try JSONDecoder().decode(Contents.self, from: clear)
  }

  // Content-addressed immutable blobs are written and verified before the atomic manifest swap.
  // Distinct wallet generations have separate namespaces and associated data.
  private func blobName(_ digest: String) -> String { "gizu-earn-blob-\(generation)-\(digest).enc" }
  private func blob(_ digest: String) throws -> Data {
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    return try WalletEnvelope.decrypt(store.files.read(blobName(digest)), key: key, aad: aad + Data(digest.utf8))
  }
  private func put(_ data: Data) throws -> String {
    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    if try store.files.exists(blobName(digest)) {
      try require(try blob(digest) == data)
    } else {
      guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
      try store.files.write(blobName(digest), bytes: WalletEnvelope.encrypt(data, key: key, aad: aad + Data(digest.utf8)))
    }
    return digest
  }
  /// Carry the committed manifest and its reachable immutable bytes. Abandoned writes
  /// and superseded revisions can share this directory but are outside the manifest.
  func catalogueData() throws -> [String: Any] {
    let manifest = try load()
    var blobs: [String: String] = [:]
    var encodedSize = 0
    func include(_ id: String) throws -> Data {
      try require(id.utf8.count == 64 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) })
      let bytes = try blob(id)
      try require(SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() == id)
      if blobs[id] == nil {
        encodedSize += 4 * ((bytes.count + 2) / 3)
        try require(encodedSize <= WalletCatalogue.maxSize)
        blobs[id] = bytes.base64EncodedString()
      }
      return bytes
    }
    func includeRow(_ row: EarnFlowRecord) throws {
      for references in [row.sourceBlobs, row.evidenceBlobs, row.guardedTranscripts] {
        for id in (references ?? [:]).values where blobs[id] == nil { _ = try include(id) }
      }
      if let id = row.payoutBlob { _ = try include(id) }
      for first in (row.archivedReturns ?? [:]).values {
        var link: String? = first
        var visited = Set<String>()
        while let id = link {
          try require(visited.insert(id).inserted)
          let node = try JSONDecoder().decode(ReturnArchive.self, from: include(id))
          _ = try include(node.transcript)
          link = node.previous
        }
      }
    }
    func includePointer(_ pointer: Pointer) throws {
      let row = try JSONDecoder().decode(EarnFlowRecord.self, from: include(pointer.body))
      try require(row.id == pointer.id)
      if blobs[pointer.registry] == nil { _ = try include(pointer.registry) }
      try includeRow(row)
    }
    for row in manifest.records { try includeRow(row) }
    for pointer in manifest.active ?? [] { try includePointer(pointer) }
    var archive = manifest.archive
    var visited = Set<String>()
    while let id = archive {
      try require(visited.insert(id).inserted)
      let node = try JSONDecoder().decode(Archive.self, from: include(id))
      try includePointer(node.row)
      archive = node.previous
    }
    for references in [manifest.waiting, manifest.completedFunding] {
      for id in (references ?? [:]).values where blobs[id] == nil { _ = try include(id) }
    }
    if let id = manifest.privateFundingBlob { _ = try include(id) }
    return ["version": 1, "walletId": walletId, "generation": generation,
      "manifest": try JSONSerialization.jsonObject(with: JSONEncoder().encode(manifest)), "blobs": blobs]
  }

  func privateFunding() throws -> LegacyPrivateFunding? {
    guard let digest = try load().privateFundingBlob else { return nil }
    return try JSONDecoder().decode(LegacyPrivateFunding.self, from: blob(digest))
  }

  func privateFunding(forCycle cycle: Int) throws -> LegacyPrivateFunding? {
    if let latest = try privateFunding(), latest.reserved || latest.cycle == cycle { return latest }
    guard let digest = try load().completedFunding?[String(cycle)] else { return nil }
    return try JSONDecoder().decode(LegacyPrivateFunding.self, from:blob(digest))
  }

  func savePrivateFunding(_ next: LegacyPrivateFunding, replacing old: LegacyPrivateFunding?, expiredGas: Bool = false) throws {
    var contents = try mutable()
    let current = try contents.privateFundingBlob.map {
      try JSONDecoder().decode(LegacyPrivateFunding.self, from: blob($0))
    }
    if let current, next.cycle != current.cycle {
      try require(!current.reserved)
      var completed = contents.completedFunding ?? [:]
      let archived = try completed.removeValue(forKey: String(next.cycle)).map {
        try JSONDecoder().decode(LegacyPrivateFunding.self, from: blob($0))
      }
      try require(archived == old)
      completed[String(current.cycle)] = contents.privateFundingBlob
      contents.completedFunding = completed
    } else { try require(current == old) }
    try EarnGasFunding.validateTransition(from: old?.gas, to: next.gas, expired: expiredGas)
    try require(next.legs.count == (next.distribution?.count ?? 2) && (1...5).contains(next.legs.count) &&
      (next.gas == nil || (next.distribution == nil && next.complete)))
    if let weights = next.distribution {
      _ = try earnDistributionAllocations(distribution:EarnFlowHost.encode(["version":1,"weightsBps":weights]),
        creditedAtoms:next.budget,splitOffsetAtoms:"0")
    }
    for leg in next.legs {
      try require((leg.quote == nil) == (leg.signed == nil))
      try require(leg.signed != nil || (!leg.submitted && leg.received == nil && leg.scan == nil))
    }
    try require(next.legs.dropFirst(next.slot + 1).allSatisfy { $0 == LegacyPrivateFunding.Leg() })
    if let deposits = next.deposits {
      try require(next.distribution != nil && next.complete && deposits.count == next.legs.count)
      for d in deposits {
        try require((d.signed == nil) == (d.hash == nil) && (d.signed == nil) == (d.proposal == nil))
        try require(d.tx == nil || d.signed != nil)
        try require((d.shares == nil && d.reverted != true) == (d.tx == nil))
      }
      let before = old?.deposits ?? Array(repeating:LegacyPrivateFunding.Deposit(),count:deposits.count)
      try require(old?.complete == true && before.count == deposits.count)
      for (i,d) in deposits.enumerated() where d != before[i] {
        let prior = before[i]
        try require(i == old?.depositSlot && prior.tx == nil &&
          (prior.authorization == nil || prior.authorization == d.authorization) &&
          (prior.signed == nil || (prior.signed == d.signed && prior.hash == d.hash && prior.proposal == d.proposal)))
      }
    } else { try require(old?.deposits == nil) }
    if let old {
      try require(old.id == next.id && old.budget == next.budget && old.cycle == next.cycle && old.distribution == next.distribution)
      for (index, pair) in zip(old.legs, next.legs).enumerated() {
        let (before, after) = pair
        if index != old.slot { try require(before == after) }
        if before.submitted { try require(after.submitted) }
        if before.received != nil { try require(before == after) }
        if before.signed != nil {
          try require(before.signed == after.signed && before.quote == after.quote)
        }
      }
    }
    contents.privateFundingBlob = try put(JSONEncoder().encode(next))
    try write(contents)
  }

  private func pointer(_ row: EarnFlowRecord) throws -> Pointer {
    var slim = row
    let registry = try put(Data(row.registry.utf8))
    slim.registry = ""
    return try Pointer(id: row.id, body: put(JSONEncoder().encode(slim)), registry: registry, withdrawal: row.withdrawalRequest != nil)
  }
  private func read(_ ref: Pointer, registry: String? = nil) throws -> EarnFlowRecord {
    var row = try JSONDecoder().decode(EarnFlowRecord.self, from: blob(ref.body))
    try require(row.id == ref.id)
    row.registry = try registry ?? String(decoding: blob(ref.registry), as: UTF8.self)
    return row
  }
  private func save(_ row: EarnFlowRecord, to contents: inout Contents) throws {
    let ref = try pointer(row)
    contents.active?.removeAll { $0.id == row.id }
    if row.cancelled || row.children.allSatisfy({ $0.status == .complete }) {
      contents.archive = try put(JSONEncoder().encode(Archive(row: ref, previous: contents.archive)))
    } else {
      contents.active?.append(ref)
    }
  }
  private func mutable() throws -> Contents {
    var contents = try load()
    if contents.active == nil {
      contents.active = []
      for row in contents.records { try save(row, to: &contents) }
      contents.records = []
    }
    return contents
  }
  private func archived(_ contents: Contents, id: String? = nil) throws -> [Pointer] {
    var next = contents.archive
    var result = [Pointer]()
    while let digest = next {
      let node = try JSONDecoder().decode(Archive.self, from: blob(digest))
      if id == nil || node.row.id == id { result.append(node.row) }
      if id != nil && !result.isEmpty { break }
      next = node.previous
    }
    return result
  }
  func all() throws -> [EarnFlowRecord] {
    let contents = try load()
    var registries = [String: String]()
    return try contents.records + (archived(contents).reversed() + (contents.active ?? [])).map { ref in
      let row = try read(ref, registry: registries[ref.registry])
      registries[ref.registry] = row.registry
      return row
    }
  }
  func activeRows() throws -> [EarnFlowRecord] {
    let contents = try load()
    return try contents.records.filter { !$0.cancelled && !$0.children.allSatisfy { $0.status == .complete } } +
      (contents.active ?? []).map { try read($0) }
  }
  func identifiers() throws -> Set<String> {
    let contents = try load()
    return try Set(contents.records.map(\.id) + (contents.active ?? []).map(\.id) + archived(contents).map(\.id))
  }
  func withdrawalRows(requestId: String?) throws -> [EarnFlowRecord] {
    let contents = try load()
    var rows = try activeRows().filter { $0.withdrawalRequest != nil }
    if let requestId {
      func matches(_ row: EarnFlowRecord) throws -> Bool {
        guard let request = row.withdrawalRequest else { return false }
        let body = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any]
        return body?["requestId"] as? String == requestId
      }
      for row in contents.records where try matches(row) { rows.append(row) }
      for ref in try archived(contents) where ref.withdrawal {
        let row = try read(ref)
        if try matches(row) { rows.append(row); break }
      }
    }
    return rows
  }
  func pendingAdmission() throws -> Admission? { try load().admission }

  func reservedAdmissionIds() throws -> Set<String> {
    let contents = try load()
    return Set((contents.waiting ?? [:]).keys).union(contents.admission.map { [$0.id] } ?? [])
  }

  func admissionForRequest(_ ref: [String: Any], draftId: String?, reservedIds: Set<String>) throws -> Admission? {
    var contents = try mutable()
    func matches(_ admission: Admission) throws -> Bool {
      let saved = try JSONSerialization.jsonObject(with: Data(admission.ref.utf8)) as? [String: Any]
      return (draftId == nil || admission.id == draftId) &&
        saved?["vaultId"] as? String == ref["vaultId"] as? String &&
        saved?["descriptorHash"] as? String == ref["descriptorHash"] as? String
    }
    var waiting = contents.waiting ?? [:]
    if let current = contents.admission {
      if try matches(current) { return current }
      if reservedIds.contains(current.id) {
        try require(waiting.count < WalletLimits.activeOperations)
        waiting[current.id] = try put(JSONEncoder().encode(current))
      }
      contents.admission = nil
    }
    for (id, digest) in waiting {
      let parked = try JSONDecoder().decode(Admission.self, from: blob(digest))
      if try matches(parked) {
        contents.admission = parked
        waiting.removeValue(forKey: id)
        break
      }
    }
    contents.waiting = waiting
    try write(contents)
    return contents.admission
  }

  func beginAdmission(_ admission: Admission) throws {
    var contents = try mutable()
    if let previous = contents.admission {
      try require(previous == admission)
      return
    }
    try require(try !contains(admission.id, contents))
    contents.admission = admission
    try write(contents)
  }

  func discardUnreservedAdmission(_ admission: Admission) throws {
    var contents = try load()
    guard contents.admission == admission else { throw WalletFailure.invalid }
    let wallet = try store.load()
    defer { wallet.close() }
    guard let history = try JSONSerialization.jsonObject(with: Data(wallet.earnCycles.utf8)) as? [[String: Any]]
    else { throw WalletFailure.invalid }
    if history.contains(where: { $0["depositJourneyId"] as? String == admission.id }) { return }
    contents.admission = nil
    try write(contents)
  }

  func get(_ id: String) throws -> EarnFlowRecord {
    let contents = try load()
    if let row = contents.records.first(where: { $0.id == id }) { return row }
    if let ref = contents.active?.first(where: { $0.id == id }) { return try read(ref) }
    guard let ref = try archived(contents, id: id).first else { throw WalletFailure.invalid }
    return try read(ref)
  }
  private func contains(_ id: String, _ contents: Contents) throws -> Bool {
    try contents.active?.contains { $0.id == id } == true || !archived(contents, id: id).isEmpty
  }

  private func write(_ contents: Contents) throws {
    guard let key = try store.keys.existing() else { throw WalletFailure.unavailable }
    var data = try JSONEncoder().encode(contents)
    defer { data.wipe() }
    try store.files.write(name, bytes: WalletEnvelope.encrypt(data, key: key, aad: aad))
  }

  func insert(_ row: EarnFlowRecord) throws {
    var contents = try mutable()
    let withdrawal = row.withdrawalRequest != nil
    try require(try !contains(row.id, contents))
    try require((contents.active ?? []).filter { $0.withdrawal == withdrawal }.count < WalletLimits.activeOperations)
    _ = try row.next()
    if let admission = contents.admission, row.withdrawalRequest == nil {
      try require(admission.id == row.id && admission.registry == row.registry)
      contents.admission = nil
    }
    try save(row, to: &contents)
    try write(contents)
  }

  private func update(_ id: String, revision: Int, _ change: (inout EarnFlowRecord) throws -> Void) throws {
    var contents = try mutable()
    guard let ref = contents.active?.first(where: { $0.id == id }) else { throw WalletFailure.invalid }
    var row = try read(ref)
    try require(row.revision == revision && revision < Int.max)
    try change(&row)
    row.revision += 1
    _ = try row.next()
    try save(row, to: &contents)
    try write(contents)
  }

  func source(_ row: EarnFlowRecord, operationId: String) throws -> EarnSourceRecord? {
    guard let digest = row.sourceBlobs?[operationId] else { return nil }
    return try JSONDecoder().decode(EarnSourceRecord.self, from:blob(digest))
  }
  func saveSource(_ row: EarnFlowRecord, child: EarnFlowChild, record: EarnSourceRecord) throws -> EarnFlowRecord {
    try update(row.id, revision:row.revision) { saved in
      switch try saved.next() {
      case .runPrepared(let id, .sourceFunding), .reconcile(let id, .sourceFunding),
        .runPrepared(let id, .privateCredit), .reconcile(let id, .privateCredit): try require(id == child.childId)
      default: throw WalletFailure.invalid
      }
      guard let i = saved.children.firstIndex(where: { $0.childId == child.childId }) else { throw WalletFailure.invalid }
      if let old = try source(saved, operationId:record.operationId) {
        try require(old.chain == record.chain && (old.authorization == nil || old.authorization == record.authorization) &&
          (old.signed == nil || old.signed == record.signed) && (old.operationHash == nil || old.operationHash == record.operationHash) &&
          (old.transactionHash == nil || old.transactionHash == record.transactionHash) &&
          (old.sourceReceipt == nil || (old.sourceReceipt == record.sourceReceipt && old.reverted == record.reverted)) &&
          (old.settlement == nil || old.settlement == record.settlement) && (!old.handedOff || record.handedOff))
        if old.revision == record.revision {
          try require(old.proposal == record.proposal && old.quote == record.quote && old.unsigned == record.unsigned &&
            (old.baseline == nil || old.baseline == record.baseline))
        } else {
          try require(old.signed == nil && record.revision > old.revision)
        }
      }
      var records = saved.sourceBlobs ?? [:]
      records[record.operationId] = try put(JSONEncoder().encode(record))
      saved.sourceBlobs = records
      var snapshot = try EarnFlowHost.object(saved.snapshot)
      snapshot["phase"] = record.reverted ? "paused" : child.engine == "private-credit" || record.sourceReceipt != nil ? "settlingCredit" : "funding"
      if record.reverted { snapshot["pauseReason"] = "recoveryRequired" }
      saved.snapshot = try EarnFlowHost.encode(snapshot)
      saved.children[i].status = .uncertain
    }
    return try get(row.id)
  }

  func payout(_ row: EarnFlowRecord) throws -> [EarnFlowPayoutLeg] {
    guard let digest = row.payoutBlob else { return [] }
    return try JSONDecoder().decode([EarnFlowPayoutLeg].self, from: blob(digest))
  }

  func savePayout(_ row: EarnFlowRecord, legs: [EarnFlowPayoutLeg], child: String, refreshUnsignedSlot: Int? = nil) throws {
    try update(row.id, revision: row.revision) { saved in
      switch try saved.next() {
      case .runPrepared(let id, .privatePayout), .reconcile(let id, .privatePayout): try require(id == child)
      default: throw WalletFailure.invalid
      }
      guard let index = saved.children.firstIndex(where: { $0.childId == child }) else { throw WalletFailure.invalid }
      let before = try payout(saved)
      try require((1...10).contains(legs.count) && (before.count...before.count + 1).contains(legs.count) &&
        Set(legs.map(\.nonce)).count == legs.count && legs.enumerated().allSatisfy { $0.offset == $0.element.slot })
      for (old, new) in zip(before, legs) {
        if refreshUnsignedSlot == old.slot {
          guard old.signed == nil, new.signed == nil, !old.submitted, !new.submitted,
            let expiry = try EarnFlowHost.object(old.prepared)["expiresAtMs"] as? UInt64,
            expiry <= UInt64(Date().timeIntervalSince1970 * 1000) else { throw WalletFailure.invalid }
          continue
        }
        try require(old.prepared == new.prepared && old.evidence == new.evidence && old.nonce == new.nonce &&
          old.proposal == new.proposal && (old.signed == nil || old.signed == new.signed) &&
          (old.intentHash == nil || old.intentHash == new.intentHash) && (old.confirmedReceipt == nil || old.confirmedReceipt == new.confirmedReceipt) && (!old.submitted || new.submitted))
      }
      if saved.payoutBlob == nil {
        try require(try activeRows().allSatisfy { $0.id == saved.id || $0.payoutBlob == nil })
      }
      saved.payoutBlob = try put(JSONEncoder().encode(legs))
      saved.children[index].status = .uncertain
    }
  }

  func verifiedEvidence(_ row: EarnFlowRecord, childId: String) throws -> [String: Any] {
    guard let digest = row.evidenceBlobs?[childId],
      let value = try JSONSerialization.jsonObject(with: blob(digest)) as? [String: Any] else { throw WalletFailure.invalid }
    return value
  }

  private struct ReturnArchive: Codable { let transcript: String; let previous: String? }

  func priorReturnCalls(_ row: EarnFlowRecord, childId: String) throws -> [EarnGuardedSignedCall] {
    var head = row.archivedReturns?[childId]
    var result = [EarnGuardedSignedCall]()
    while let digest = head {
      let node = try JSONDecoder().decode(ReturnArchive.self, from: blob(digest))
      let calls = try JSONDecoder().decode([EarnGuardedSignedCall].self, from: blob(node.transcript))
      guard calls.count == 1, let call = calls.first, call.action == "private-return" else { throw WalletFailure.invalid }
      result.append(call)
      head = node.previous
    }
    return result
  }

  func archiveExpiredReturn(_ row: EarnFlowRecord, childId: String, now: UInt64) throws {
    try update(row.id, revision: row.revision) { saved in
      guard case .reconcile(let id, .privateReturn) = try saved.next(), id == childId,
        let index = saved.children.firstIndex(where: { $0.childId == id }),
        let digest = saved.guardedTranscripts?[id], let call = try guardedTranscript(saved, childId: id).last,
        call.action == "private-return", let expiry = call.expiresAtMs, expiry <= now else { throw WalletFailure.invalid }
      var archive = saved.archivedReturns ?? [:]
      archive[id] = try put(JSONEncoder().encode(ReturnArchive(transcript:digest, previous:archive[id])))
      saved.archivedReturns = archive
      saved.guardedTranscripts?[id] = nil
      saved.needsReturnRenewal = id
      saved.approvalDigest = nil
      saved.children[index].status = .prepared
    }
  }

  func selectReturnWinner(_ row: EarnFlowRecord, childId: String, call: EarnGuardedSignedCall) throws -> EarnFlowRecord {
    guard let hash = call.sponsor?.userOperationHash ?? call.step.transactionHash else { throw WalletFailure.invalid }
    try update(row.id, revision: row.revision) { saved in
      guard let index = saved.children.firstIndex(where: { $0.childId == childId }),
        try priorReturnCalls(saved, childId:childId).contains(where: { ($0.sponsor?.userOperationHash ?? $0.step.transactionHash) == hash })
      else { throw WalletFailure.invalid }
      var archive = saved.archivedReturns ?? [:]
      var current = saved.guardedTranscripts ?? [:]
      if let digest = current[childId] {
        archive[childId] = try put(JSONEncoder().encode(ReturnArchive(transcript:digest, previous:archive[childId])))
        saved.archivedReturns = archive
      }
      current[childId] = try put(JSONEncoder().encode([call]))
      saved.guardedTranscripts = current
      saved.children[index].status = .uncertain
      saved.needsReturnRenewal = nil
    }
    return try get(row.id)
  }

  func saveBaseDelegation(_ row: EarnFlowRecord, child: String, revision: Int, authorization: String) throws -> EarnFlowRecord {
    let key = child + "_" + String(revision)
    try update(row.id,revision:row.revision) { saved in
      switch try saved.next() {
      case .runPrepared(let id,_), .reconcile(let id,_): try require(id == child)
      default: throw WalletFailure.invalid
      }
      var all = saved.baseDelegations ?? [:]
      if let previous = all[key] { try require(previous == authorization) }
      all[key] = authorization
      saved.baseDelegations = all
    }
    return try get(row.id)
  }

  func guardedTranscript(_ row: EarnFlowRecord, childId: String) throws -> [EarnGuardedSignedCall] {
    guard let digest = row.guardedTranscripts?[childId] else { return [] }
    return try JSONDecoder().decode([EarnGuardedSignedCall].self, from: blob(digest))
  }
  func persistGuarded(_ row: EarnFlowRecord, childId: String, transcript: [EarnGuardedSignedCall]) throws {
    try update(row.id, revision: row.revision) { current in
      switch try current.next() {
      case .runPrepared(let id, _), .reconcile(let id, _): try require(id == childId)
      default: throw WalletFailure.invalid
      }
      guard let i = current.children.firstIndex(where: { $0.childId == childId }) else { throw WalletFailure.invalid }
      let previous = try guardedTranscript(current, childId: childId)
      try require(!transcript.isEmpty && transcript.count <= 3 && transcript.count >= previous.count &&
        transcript.count <= previous.count + 1)
      for (new, old) in zip(transcript, previous) {
        try require(new.step.raw == old.step.raw && (new.step.transactionHash == old.step.transactionHash || (old.sponsor != nil && old.step.transactionHash == nil)) &&
          new.sponsor == old.sponsor &&
          new.receiptEnvelope == old.receiptEnvelope && new.reviewHash == old.reviewHash)
      }
      if transcript.count > previous.count { try require(previous.allSatisfy { $0.step.status == "finalized" }) }
      if let last = transcript.last, last.step.status == "finalized" && !last.routerCall {
        current.children[i].status = .prepared
      } else { current.children[i].status = .uncertain }
      var transcripts = current.guardedTranscripts ?? [:]
      transcripts[childId] = try put(JSONEncoder().encode(transcript))
      current.guardedTranscripts = transcripts
    }
  }

  func claim(_ id: String, revision: Int, authorize: () throws -> Void) throws -> EarnFlowWork {
    let row = try get(id)
    try require(row.revision == revision && !row.cancelled)
    switch try row.next() {
    case .runPrepared(let childId, _):
      try authorize()
      try update(id, revision: revision) {
        guard let index = $0.children.firstIndex(where: { $0.childId == childId }) else { throw WalletFailure.invalid }
        $0.children[index].status = .uncertain
      }
      return .execute(childId)
    case .reconcile(let childId, _): return .observe(childId)
    case .recoveryRequired: return .recovery
    case .complete: return .complete
    }
  }

  func observe(_ id: String, revision: Int, childId: String, status: EarnFlowStatus, userOperationHash: String? = nil, snapshot: String? = nil, receivedAssets: String? = nil, canonicalHash: String? = nil, returnInput: String? = nil, evidence: Data? = nil, exitEnvelope: String? = nil, returnDestination: String? = nil, returnMinimum: String? = nil, returnRevision: Int? = nil) throws {
    try update(id, revision: revision) { row in
      guard case .reconcile(let expected, _) = try row.next(), expected == childId,
        status != .prepared, let index = row.children.firstIndex(where: { $0.childId == expected })
      else { throw WalletFailure.invalid }
      row.children[index].status = status
      if let userOperationHash {
        var hashes = row.userOperationHashes ?? [:]
        hashes[childId] = try EarnValues.hash(userOperationHash)
        row.userOperationHashes = hashes
      }
      if let snapshot { row.snapshot = snapshot }
      if let returnRevision {
        var revisions = row.settledRevisions ?? [:]
        revisions[childId] = returnRevision
        row.settledRevisions = revisions
      }
      if let returnMinimum {
        var minimums = row.returnMinimums ?? [:]
        minimums[childId] = returnMinimum
        row.returnMinimums = minimums
      }
      if let returnDestination {
        var destinations = row.returnDestinations ?? [:]
        destinations[childId] = returnDestination
        row.returnDestinations = destinations
      }
      if let exitEnvelope {
        var envelopes = row.exitEnvelopes ?? [:]
        envelopes[childId] = exitEnvelope
        row.exitEnvelopes = envelopes
      }
      if let evidence {
        var blobs = row.evidenceBlobs ?? [:]
        blobs[childId] = try put(evidence)
        row.evidenceBlobs = blobs
      }
      if let canonicalHash {
        var hashes = row.canonicalHashes ?? [:]
        hashes[childId] = canonicalHash
        row.canonicalHashes = hashes
      }
      if let returnInput {
        var inputs = row.returnInputs ?? [:]
        inputs[childId] = returnInput
        row.returnInputs = inputs
      }
      if let receivedAssets {
        var amounts = row.receivedAssets ?? [:]
        amounts[childId] = receivedAssets
        row.receivedAssets = amounts
      }
    }
  }

  func storeRenewal(_ row: EarnFlowRecord, snapshot: String, review: String) throws {
    try update(row.id, revision: row.revision) { saved in
      try require(!saved.cancelled)
      saved.snapshot = snapshot
      saved.review = review
      saved.approvalDigest = nil
      saved.needsReturnRenewal = nil
    }
  }

  func bindPreparedReview(_ row: EarnFlowRecord, childId: String, hash: String, grant: String) throws -> EarnFlowRecord {
    _ = try EarnValues.hash(hash)
    try update(row.id, revision: row.revision) { saved in
      try require(saved.approvalDigest == grant && !saved.cancelled)
      switch try saved.next() {
      case .runPrepared(let id, _), .reconcile(let id, _): try require(id == childId)
      default: throw WalletFailure.invalid
      }
      var reviews = saved.delegatedReviews ?? [:]
      reviews[childId] = hash
      saved.delegatedReviews = reviews
    }
    return try get(row.id)
  }

  func approveWithdrawal(_ id: String, revision: Int, digest: String) throws {
    try update(id, revision: revision) { row in
      try require(!row.cancelled)
      row.delegatedReviews = nil
      row.approvalDigest = digest
    }
  }

  func cancel(_ id: String, revision: Int) throws {
    try update(id, revision: revision) {
      try require(!$0.cancelled && ($0.sourceBlobs ?? [:]).isEmpty && ($0.archivedReturns ?? [:]).isEmpty && $0.payoutBlob == nil && ($0.guardedTranscripts ?? [:]).isEmpty && ($0.baseDelegations ?? [:]).isEmpty && $0.children.allSatisfy { $0.status == .prepared })
      $0.cancelled = true
    }
  }
}

/// A compiled policy must verify route/runtime identities, live capabilities, the review
/// expiry and the child-specific signing bounds. The stable childId locates its signed journal.
@MainActor internal protocol EarnFlowPolicy {
  var policyId: String { get }
  var chainId: Int { get }
  var family: String { get }
  var actions: Set<String> { get }
  var runtime: EarnVaultRuntimePolicy { get }
  func verifyReadiness(descriptor: [String: Any]) async throws
  func prepare(record: WalletRecord, reservation: String) async throws -> EarnFlowPlan
  func execute(_ child: EarnFlowChild, row: EarnFlowRecord,
    checkAuthorization: @MainActor () throws -> Void) async throws -> EarnFlowObservation
  func reconcile(_ child: EarnFlowChild, row: EarnFlowRecord) async throws -> EarnFlowObservation
}

internal struct EarnFlowPlan {
  let review: String
  let snapshot: String
  let children: [EarnFlowChild]
}

internal struct EarnFlowObservation {
  let status: EarnFlowStatus
  let snapshot: String
  var verifiedReceipt: [String: Any]?
  var verifiedPrivateCredit: [String: Any]?
}

@MainActor internal enum EarnFlowHost {
  // The shared signer owns the immutable release manifest. An invalid or empty manifest cannot admit spending.
  static let qualifiedPolicies: [EarnFlowPolicy] = (try? releasePolicies(object(earnExecutionPolicies()))) ?? []

  nonisolated static func object(_ json: String) throws -> [String: Any] {
    guard let value = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
    else { throw WalletFailure.invalid }
    return value
  }

  nonisolated static func encode(_ value: [String: Any]) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
  }

  static func policy(_ descriptor: [String: Any], registration: [String: Any],
    policies: [EarnFlowPolicy]) throws -> EarnFlowPolicy {
    guard let id = registration["executionPolicyId"] as? String, let chain = registration["chainId"] as? Int,
      let family = registration["family"] as? String, let actions = registration["actions"] as? [String],
      Set(actions).count == actions.count, descriptor["executionPolicyId"] as? String == id,
      descriptor["family"] as? String == family, descriptor["chainId"] as? Int == chain,
      let asset = descriptor["asset"] as? [String: Any] else { throw WalletFailure.invalid }
    let matches = policies.filter { $0.policyId == id && $0.chainId == chain && $0.family == family &&
      $0.actions == Set(actions) && $0.runtime.token == (asset["address"] as? String)?.lowercased() && $0.runtime.tokenDecimals == asset["decimals"] as? Int }
    guard matches.count == 1, let policy = matches.first,
      (asset["address"] as? String)?.lowercased() == policy.runtime.token,
      asset["decimals"] as? Int == policy.runtime.tokenDecimals,
      let shareDecimals = descriptor["shareDecimals"] as? Int, (0...36).contains(shareDecimals)
    else { throw EarnFlowFailure.unsupportedExecutor }
    return policy
  }

  /// Current admission uses the newest signed revision without rewriting the saved journey reference.
  static func currentRegistration(_ ref: [String: Any], capabilities: [String: Any], allowNewRevision: Bool,
    policies: [EarnFlowPolicy]) throws -> (String, [String: Any], EarnFlowPolicy) {
    guard capabilities["earnVaultContractVersion"] as? Int == 3,
      let artifact = capabilities["registry"] as? [String: Any],
      let entries = capabilities["entries"] as? [[String: Any]],
      let supported = capabilities["executionPolicies"] as? [[String: Any]] else { throw WalletFailure.invalid }
    let registry = try EarnFlowHost.encode(artifact)
    var activeRef = ref
    if allowNewRevision {
      guard let body = artifact["body"] as? [String: Any], let revision = body["revision"] as? String else { throw WalletFailure.invalid }
      let currentRevision = try FundingAtoms.validate(revision)
      let savedRevision = try FundingAtoms.validate(rpcText(ref,"registryRevision"))
      try require(currentRevision.count <= 20 && savedRevision.count <= 20 && !FundingAtoms.less(currentRevision,savedRevision))
      activeRef["registryRevision"] = currentRevision
    }
    let refJSON = try EarnFlowHost.encode(activeRef)
    let descriptor = try EarnFlowHost.object(validateEarnVaultDescriptor(registryJson: registry, refJson: refJSON))
    let verified = try EarnFlowHost.object(resolveSealedEarnVault(registryJson: registry, refJson: refJSON))
    guard let registration = verified["policy"] as? [String: Any],
      entries.contains(where: { entry in
        guard let actual = entry["descriptor"] as? [String: Any] else { return false }
        return entry["depositEnabled"] as? Bool == true && NSDictionary(dictionary: actual).isEqual(to: descriptor)
      }), supported.contains(where: { NSDictionary(dictionary: $0).isEqual(to: registration) })
    else { throw EarnFlowFailure.unsupportedExecutor }
    let policy = try EarnFlowHost.policy(descriptor, registration: registration, policies: policies)
    return (registry, descriptor, policy)
  }

  static func grantDigest(_ row: EarnFlowRecord) throws -> String {
    let value = try object(row.snapshot)
    let fixed = value.filter { ["walletId", "budgetAtoms", "intentId", "review", "destinations", "distribution",
      "portions", "amountAtoms", "minimumPrivateCreditAtoms", "gasAsset", "transportKind", "gasToken", "expiresAtMs"].contains($0.key) }
    let binding: [String: Any] = ["domain": "gizu:earn-guided-grant:v3", "operationId": row.id,
      "reservation": try object(row.reservation), "selection": fixed, "review": row.review,
      "children": row.children.map { ["childId": $0.childId, "engine": $0.engine] }]
    return try SHA256.hash(data: Data(encode(binding).utf8)).map { String(format: "%02x", $0) }.joined()
  }

  // Mirrors the Android guided grant. A live foreground grant is never reconstructed from disk.
  private struct LiveGrant {
    let id, generation, digest: String
    let expiresAt: UInt64
    let uptimeDeadline: TimeInterval
  }
  private static var liveGrant: LiveGrant?
  static func revokeGrant() { liveGrant = nil; EarnForegroundContinuation.shared.stop() }

  static func activateGrant(_ row: EarnFlowRecord, now: UInt64) throws {
    let digest = try grantDigest(row)
    let snapshot = try object(row.snapshot)
    let terms = row.withdrawalRequest == nil ? try EarnValues.object(snapshot["review"] as Any) : snapshot
    guard let quoteExpiry = terms["expiresAtMs"] as? UInt64, quoteExpiry > now, now <= UInt64.max - 900_000,
      row.approvalDigest == digest, !row.cancelled else { throw WalletFailure.invalid }
    let expires = row.withdrawalRequest == nil ? now + 900_000 : min(quoteExpiry, now + 900_000)
    liveGrant = try LiveGrant(id: row.id, generation: rpcText(object(row.reservation), "walletGeneration"), digest: digest,
      expiresAt: expires, uptimeDeadline: ProcessInfo.processInfo.systemUptime + Double(expires - now) / 1000)
  }

  static func liveDeadline(_ row: EarnFlowRecord, now: UInt64) throws -> UInt64 {
    let generation = try rpcText(object(row.reservation), "walletGeneration")
    guard !row.cancelled, let grant = liveGrant, grant.id == row.id, grant.generation == generation,
      grant.digest == row.approvalDigest, grant.digest == (try grantDigest(row)), grant.expiresAt > now,
      ProcessInfo.processInfo.systemUptime < grant.uptimeDeadline else { throw WalletFailure.unavailable }
    return grant.expiresAt
  }

  static func requireSpendGrant(_ row: EarnFlowRecord, now: UInt64) throws -> String {
    _ = try liveDeadline(row, now: now)
    return try grantDigest(row)
  }

  static func validateReview(_ review: [String: Any], recipients: [String]) throws {
    guard let slots = review["deposits"] as? [[String: Any]], slots.count == recipients.count,
      let aggregate = review["deposit"] as? [String: Any] else { throw WalletFailure.invalid }
    if review["version"] != nil {
      try require(review["version"] as? Int == 2 && review["combinedSourceId"] is String &&
        review["fundingSources"] is [[String: Any]])
    } else {
      try require(review["combinedSourceId"] == nil && review["fundingSources"] == nil)
    }
    for (index, slot) in slots.enumerated() {
      try require(slot["slot"] as? Int == index &&
        (slot["recipient"] as? String)?.lowercased() == recipients[index].lowercased())
    }
    for field in ["assetCostAtoms", "maximumFeeAtoms", "withdrawalReserveAtoms"] {
      let amounts = try slots.map { slot -> String in
        guard let amount = slot[field] as? String else { throw WalletFailure.invalid }
        return amount
      }
      try require(try earnAmountSum(values: amounts) == aggregate[field] as? String)
    }
  }

  static func bindDepositPlan(_ plan: EarnFlowPlan, wallet: WalletRecord, reservation: String, policy: EarnFlowPolicy) throws -> String {
    let saved = try object(reservation)
    guard let distribution = saved["distribution"] as? [String: Any],
      let weights = distribution["weightsBps"] as? [Int],
      let ref = saved["vaultRef"] as? [String: Any] else { throw WalletFailure.invalid }
    var snapshot = try object(plan.snapshot)
    guard let review = snapshot["review"] as? [String: Any],
      let gas = snapshot["gasAsset"] as? [String: Any], gas["symbol"] as? String == policy.runtime.gasSymbol,
      gas["decimals"] as? Int == policy.runtime.gasDecimals, !plan.review.isEmpty else { throw WalletFailure.invalid }
    let addresses = try deriveEarnDistributionAddresses(entropy: wallet.entropy,
      chainId: UInt64(wallet.earnChain), cycleIndex: UInt32(wallet.earnCycleIndex), count: UInt32(weights.count))
    try validateReview(review, recipients: addresses)
    snapshot["walletId"] = wallet.id
    snapshot["intentId"] = saved["intentId"]
    snapshot["profileId"] = ref["vaultId"]
    snapshot["budgetAtoms"] = saved["distributionBudgetAtoms"]
    snapshot["distribution"] = distribution
    snapshot["destinations"] = addresses.enumerated().map {
      ["role": "invest", "slot": $0.offset, "chainId": wallet.earnChain, "address": $0.element] as [String: Any]
    }
    return try encode(snapshot)
  }

  static func snapshot(_ row: EarnFlowRecord) throws -> [String: Any] {
    var value = try object(row.snapshot)
    let reservation = try object(row.reservation)
    value["version"] = 3
    value[row.withdrawalRequest == nil ? "journeyId" : "withdrawalId"] = row.id
    value["revision"] = row.revision
    value["vault"] = reservation["vaultRef"]
    value["descriptor"] = reservation["descriptor"]
    if row.withdrawalRequest != nil {
      switch try row.next() {
      case .reconcile(_, let engine): value["phase"] = engine == .vaultWithdraw ? "withdrawing" : "returning"
      case .complete: value["phase"] = "completed"
      case .recoveryRequired: value["phase"] = "paused"; value["pauseReason"] = "recoveryRequired"
      case .runPrepared: break
      }
    }
    if row.withdrawalRequest == nil, case .complete = try row.next() { value["phase"] = "invested" }
    if row.cancelled {
      value["phase"] = row.withdrawalRequest == nil ? "paused" : "cancelled"
      value["pauseReason"] = "cancelled"
    }
    return value
  }

  static func advance(_ journal: EarnFlowJournal, row: EarnFlowRecord, policy: EarnFlowPolicy,
    allowExecution: Bool, checkAuthorization: @MainActor () throws -> Void) async throws {
    let action = try row.next()
    if case .runPrepared = action, !allowExecution { return }
    try checkAuthorization()
    let work = try journal.claim(row.id, revision: row.revision, authorize: checkAuthorization)
    let childId: String
    let execute: Bool
    switch work {
    case .execute(let id): childId = id; execute = true
    case .observe(let id): childId = id; execute = false
    case .complete, .recovery: return
    }
    let saved = try journal.get(row.id)
    guard let child = saved.children.first(where: { $0.childId == childId }) else { throw WalletFailure.invalid }
    if saved.withdrawalRequest != nil, child.engine == "private-return" {
      let redeem = child.childId.replacingOccurrences(of: ":private-return", with: ":vault-withdraw")
      guard saved.receivedAssets?[redeem] != nil else { throw WalletFailure.invalid }
    }
    let outcome: EarnFlowObservation
    if execute {
      try checkAuthorization()
      outcome = try await policy.execute(child, row: saved, checkAuthorization: checkAuthorization)
    } else {
      outcome = try await policy.reconcile(child, row: saved)
    }
    try recordOutcome(journal, saved: saved, child: child, outcome: outcome)
  }

  static func recordOutcome(_ journal: EarnFlowJournal, saved: EarnFlowRecord, child: EarnFlowChild, outcome: EarnFlowObservation) throws {
    let childId = child.childId
    var snapshot = try object(saved.snapshot)
    let changes = try object(outcome.snapshot)
    let mutableFields: Set<String> = ["phase", "creditedAtoms", "holdReceivedAtoms", "investReceivedAtoms",
      "depositedAtoms", "sharesAtoms", "completedSteps", "pauseReason", "message", "investments", "depositTransactionHash"]
    let allowed = saved.withdrawalRequest == nil ? mutableFields : Set(["phase", "pauseReason", "message"])
    try require(Set(changes.keys).isSubset(of: allowed))
    for (key, value) in changes { snapshot[key] = value }
    var receivedAssets: String?
    var canonicalHash: String?
    var returnRevision: Int?
    var returnMinimum: String?
    var returnDestination: String?
    var returnInput: String?
    if saved.withdrawalRequest != nil {
      guard let index = saved.children.firstIndex(where: { $0.childId == childId }),
        let portions = snapshot["portions"] as? [[String: Any]], portions.indices.contains(index / 3)
      else { throw WalletFailure.invalid }
      let portion = portions[index / 3]
      if outcome.status == .complete {
        if child.engine == "vault-withdraw" {
          guard let receipt = outcome.verifiedReceipt else { throw WalletFailure.invalid }
          receivedAssets = try EarnFlowWithdrawal.returnBudget(portion, receipt: receipt)
          canonicalHash = try EarnValues.hash(rpcText(receipt, "transactionHash"))
        }
        if child.engine == "private-return" {
          guard let receipt = outcome.verifiedReceipt,
            let proceeds = saved.receivedAssets?[saved.children[index - 1].childId],
            receipt["chainId"] as? Int == portion["chainId"] as? Int else { throw WalletFailure.invalid }
          for (field, expected) in [("sender", "recipient"), ("assetAddress", "assetAddress")] {
            try require(try rpcText(receipt, field).lowercased() == rpcText(portion, expected).lowercased())
          }
          let transcript = try journal.guardedTranscript(saved, childId: childId)
          let expectedDestination = try transcript.last?.returnDestination ?? rpcText(portion, "depositAddress")
          try require(try rpcText(receipt, "depositAddress").lowercased() == expectedDestination.lowercased())
          returnDestination = expectedDestination
          if let minimum = transcript.last?.minimumCreditAtoms {
            try require(try EarnValues.atLeast(minimum, transcript.last?.approvedMinimumCredit ?? rpcText(portion, "minimumPrivateCreditAtoms")))
            returnRevision = transcript.last?.planRevision
            returnMinimum = minimum
          }
          let amount = try EarnFlowWithdrawal.positive(rpcText(receipt, "amountAtoms"))
          try require(try EarnValues.atLeast(amount,transcript.last?.approvedMinimumTransfer ?? rpcText(portion,"conversionInputAtoms")))
          _ = try EarnFlowWithdrawal.returnAssetFee(received:proceeds,sent:amount,maximum:transcript.last?.approvedMaximumAssetFee ?? rpcText(portion,"maximumAssetFeeAtoms"),
            token:rpcText(portion,"assetAddress"),sponsorCap:transcript.last?.sponsor?.maximumFeeAtoms)
          canonicalHash = try EarnValues.hash(rpcText(receipt, "transactionHash"))
          returnInput = amount
        }
        if child.engine == "verify-credit" {
          guard let credit = outcome.verifiedPrivateCredit else { throw WalletFailure.invalid }
          let scope = try EarnFlowWithdrawal.expectedScope(saved, index: index / 3, portion: portion)
          _ = try validateEarnVaultReturnScope(expectedScopeJson: encode(scope), authenticatedEvidenceJson: encode(credit))
        }
      }
      switch outcome.status {
      case .failed: snapshot["phase"] = "paused"; snapshot["pauseReason"] = "recoveryRequired"
      case .complete where index == saved.children.count - 1: snapshot["phase"] = "completed"
      default: snapshot["phase"] = child.engine == "vault-withdraw" && outcome.status != .complete ? "withdrawing" : "returning"
      }
    }
    let evidence = saved.withdrawalRequest != nil && outcome.status == .complete
      ? (child.engine == "verify-credit" ? outcome.verifiedPrivateCredit : outcome.verifiedReceipt) : nil
    try journal.observe(saved.id, revision: saved.revision, childId: childId,
      status: outcome.status, userOperationHash:outcome.verifiedReceipt?["userOperationHash"] as? String, snapshot: encode(snapshot), receivedAssets: receivedAssets, canonicalHash: canonicalHash, returnInput: returnInput,
      evidence: try evidence.map { try JSONSerialization.data(withJSONObject: $0, options: [.sortedKeys]) },
      exitEnvelope: child.engine == "vault-withdraw" ? evidence?["receiptEnvelope"] as? String : nil, returnDestination: returnDestination, returnMinimum: returnMinimum, returnRevision: returnRevision)
  }
}

extension EarnFlowHost {
  /// Only the shared signer's compiled release manifest may enter through the production caller.
  static func releasePolicies(_ manifest: [String:Any]) throws -> [EarnFlowPolicy] {
    guard manifest["version"] as? Int == 1, let rows = manifest["policies"] as? [[String:Any]], rows.count <= 256 else { throw WalletFailure.invalid }
    func decode<T:Decodable>(_ value:Any?, _ type:T.Type) throws -> T {
      guard let object = value as? [String:Any] else { throw WalletFailure.invalid }
      return try JSONDecoder().decode(type,from:JSONSerialization.data(withJSONObject:object))
    }
    var seen = Set<String>()
    return try rows.map { row in
      guard let id = row["executionPolicyId"] as? String, !id.isEmpty, let chain = row["chainId"] as? Int,
        let family = row["family"] as? String, let actions = row["actions"] as? [String], Set(actions).count == actions.count,
        Set(actions) == Set(["deposit","withdraw","redeem","private-payout","private-return","gas-bootstrap"]),
        let r = row["runtime"] as? [String:Any], let decimals = r["tokenDecimals"] as? Int, (0...36).contains(decimals),
        let gasDecimals = r["gasDecimals"] as? Int, (0...36).contains(gasDecimals), let hashes = r["contractHashes"] as? [String:String],
        let contracts = r["gasContracts"] as? [String], let vaultHashes = r["allowedVaultRuntimeHashes"] as? [String],
        let fee = r["privatePayoutFeeBps"] as? Int, (0...100).contains(fee), let existing = r["existingNativeGasOnly"] as? Bool, !existing
      else { throw WalletFailure.invalid }
      _ = try EarnVaultRuntimeVerifier.network(chain)
      let token = try rpcText(r,"token"), router = try rpcText(r,"router"), factory = r["factory"] as? String
      for (address,hash) in hashes { _ = try EarnValues.addressWord(address); _ = try EarnValues.hash(hash) }
      for hash in vaultHashes { _ = try EarnValues.hash(hash) }
      try require(([token,router]+contracts+(factory.map{[$0]} ?? [])).allSatisfy{hashes[$0] != nil})
      try require(seen.insert([id,String(chain),family,token].joined(separator:"|")).inserted)
      let selector = r["factoryContainsSelector"] as? String ?? ""
      if family != "erc4626" { try require(try factory != nil && selector == EarnMorpho.selector(family == "morpho-v1" ? "isMetaMorpho(address)" : "isVaultV2(address)")) }
      var runtime = try EarnVaultRuntimePolicy(token:token,tokenDecimals:decimals,shareDecimals:0,router:router,gasSymbol:rpcText(r,"gasSymbol"),gasDecimals:gasDecimals,
        gasContracts:Set(contracts),factory:factory,factoryContainsSelector:selector,contractHashes:hashes,allowedVaultRuntimeHashes:Set(vaultHashes))
      runtime.guardedGas = try decode(r["guardedGas"],EarnGuardedGasPolicy.self)
      runtime.privateReturnFeeRoute = try rpcText(r,"privateReturnFeeRoute")
      runtime.privatePayoutFeeBps = fee
      runtime.privatePayoutAsset = try decode(r["privatePayoutAsset"],EarnPayoutAssetPolicy.self)
      runtime.existingNativeGasOnly = existing
      if let b = r["baseSponsor"] { runtime.baseSponsor = try decode(b,EarnBaseSponsorPolicy.self) }
      if let reserve = r["gasPayout"] as? [String:Any] {
        guard let g = reserve["gasAsset"] as? [String:Any], g["chainId"] as? Int == chain, let gd = g["decimals"] as? Int else { throw WalletFailure.invalid }
        runtime.gasPayout = try EarnVaultGasAsset(chain:chain,address:rpcText(g,"address"),assetId:rpcText(g,"assetId"),symbol:rpcText(g,"symbol"),
          feeRoute:rpcText(g,"feeRoute"),decimals:gd,kind:rpcText(g,"kind"),delivery:rpcText(g,"delivery"),slotGasInputUsdcAtoms:rpcText(reserve,"slotGasInputUsdcAtoms"))
      }
      return try EarnGuardedPrivatePolicy(policyId:id,chain:chain,actions:Set(actions),runtime:runtime,withdrawalReserveAtoms:rpcText(row,"withdrawalReserveAtoms"),family:family)
    }
  }
}

@MainActor internal final class EarnForegroundContinuation {
  static let shared = EarnForegroundContinuation()
  private var running: (key:String, token:UUID, task:Task<Void,Never>)?

  func contains(_ key: String) -> Bool { running?.key == key }
  func stop() { running?.task.cancel(); running = nil }

  func start(key: String, delay: UInt64 = 3_000_000_000, authorized: @escaping @MainActor () throws -> Void,
    step: @escaping @MainActor () async throws -> Bool, finish: @escaping @MainActor () -> Void = {}) {
    if contains(key) { return }
    stop()
    let token = UUID()
    let task = Task { @MainActor [weak self] in
      defer { finish(); if self?.running?.token == token { self?.running = nil } }
      do {
        while true {
          try await Task.sleep(nanoseconds:delay)
          try Task.checkCancellation()
          try authorized()
          if try await !step() { return }
        }
      } catch {
        // A stopped runner leaves its last durable financial checkpoint for status or explicit resume.
      }
    }
    running = (key,token,task)
  }
}
