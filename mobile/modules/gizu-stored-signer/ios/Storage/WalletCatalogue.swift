import CryptoKit
import Foundation

/// The native recovery v1 wire format shared with Android's WalletRecoveryEngine.
internal struct WalletCatalogue {
  struct Object: Codable {
    let version: Int
    let revision: Int
    let ciphertext: String
  }

  struct Manifest: Codable {
    let version: Int
    let size: Int
    let digest: String
    let pages: [String]
    let previousPages: [[String]]
  }

  struct Snapshot: Decodable {
    struct Metadata: Decodable {
      let roleRegistry: String
      let earnChain: Int
      let earnCycleIndex: Int
      let earnCycles: String
    }

    struct HistoryRow: Decodable {
      let generation: String?
      let domain: String
      let data: String
      let snapshotRevision: Int
    }

    let version: Int
    let metadata: Metadata
    let history: [HistoryRow]
  }

  struct Archive {
    let revision: Int
    let snapshot: Data
    let metadata: Snapshot.Metadata

    /// Accept additional cycles and identical overlapping records. Divergent histories
    /// require domain-specific reconciliation before either record can become active.
    func mergeCycles(with wallet: WalletRecord) throws -> (chain: Int, index: Int, json: String) {
      var rows = [Int: NSDictionary]()
      for source in [wallet.earnCycles, metadata.earnCycles] {
        guard let cycles = try JSONSerialization.jsonObject(with: Data(source.utf8)) as? [NSDictionary]
        else { throw WalletFailure.invalid }
        var seen = Set<Int>()
        for row in cycles {
          guard let index = row["cycleIndex"] as? Int, (0...715_827_881).contains(index),
            let chain = row["chainId"] as? Int, [1, 4663].contains(chain),
            seen.insert(index).inserted else { throw WalletFailure.invalid }
          if let existing = rows[index] { try require(existing.isEqual(row)) }
          rows[index] = row
        }
      }
      let index = max(wallet.earnCycleIndex, metadata.earnCycleIndex, rows.keys.max() ?? 0)
      let chain: Int
      if let recorded = rows[index]?["chainId"] as? Int {
        chain = recorded
      } else {
        try require(metadata.earnChain == 0 || wallet.earnChain == 0 || metadata.earnChain == wallet.earnChain)
        chain = wallet.earnChain == 0 ? metadata.earnChain : wallet.earnChain
      }
      let bytes = try JSONSerialization.data(withJSONObject: rows.keys.sorted().compactMap { rows[$0] },
        options: [.sortedKeys])
      return (chain, index, String(decoding: bytes, as: UTF8.self))
    }

    func retainedSnapshot() throws -> Data {
      guard var object = try JSONSerialization.jsonObject(with: snapshot) as? [String: Any],
        let history = object["history"] as? [[String: Any]] else { throw WalletFailure.invalid }
      let retained = history.filter { $0["domain"] as? String != "gizu-stored-operations" }
      if retained.count == history.count { return snapshot }
      object["history"] = retained
      return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    init(revision: Int, snapshot: Data) throws {
      let parsed = try JSONDecoder().decode(Snapshot.self, from: snapshot)
      try require(parsed.version == 1 && (1...Int(Int32.max)).contains(revision) && parsed.history.count <= 32_768)
      try require(parsed.history.allSatisfy {
        !$0.domain.isEmpty && $0.snapshotRevision > 0 && $0.snapshotRevision <= revision
      })
      try requireRoleRegistry(parsed.metadata.roleRegistry)
      try require([0, 1, 4663].contains(parsed.metadata.earnChain))
      try require((0...715_827_881).contains(parsed.metadata.earnCycleIndex))
      try require(try JSONSerialization.jsonObject(with: Data(parsed.metadata.earnCycles.utf8)) is [[String: Any]])
      self.revision = revision
      self.snapshot = snapshot
      metadata = parsed.metadata
    }
  }

  static let pageSize = 65_536
  static let maxSize = 16 * 1024 * 1024
  let locator: String
  let token: String
  private let encryption: SymmetricKey
  private let pages: SymmetricKey

  init(entropy: Data) throws {
    try require(entropy.count == 32)
    func derive(_ domain: String) -> SymmetricKey {
      HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: entropy),
        salt: Data("gizu-wallet-recovery:v1:hkdf-sha256".utf8),
        info: Data("gizu-wallet-recovery:v1:\(domain)".utf8), outputByteCount: 32)
    }
    locator = derive("locator").withUnsafeBytes { Self.hex($0) }
    token = derive("authentication").withUnsafeBytes { Self.hex($0) }
    encryption = derive("encryption")
    pages = derive("pages")
  }

  private static func hex(_ bytes: some Sequence<UInt8>) -> String {
    bytes.map { String(format: "%02x", $0) }.joined()
  }

  static func validID(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  func pageID(random: Data) throws -> String {
    try require(random.count == 32)
    return Self.hex(HMAC<SHA256>.authenticationCode(for: Data(random.base64URL.utf8), using: pages))
  }

  private func aad(id: String, revision: Int) throws -> Data {
    try require(Self.validID(id) && (1...Int(Int32.max)).contains(revision))
    return Data("gizu-wallet-recovery:\(id):1:\(revision)".utf8)
  }

  func seal(_ clear: Data, id: String, revision: Int) throws -> Object {
    let bytes = try WalletEnvelope.encrypt(clear, key: encryption, aad: aad(id: id, revision: revision))
    return Object(version: 1, revision: revision, ciphertext: bytes.base64URL)
  }

  func open(_ object: Object, id: String) throws -> Data {
    try require(object.version == 1)
    let bytes = try Data(urlEncoded: object.ciphertext)
    return try WalletEnvelope.decrypt(bytes, key: encryption, aad: aad(id: id, revision: object.revision))
  }

  /// Returns the exact authenticated snapshot bytes, including history fields unknown to iOS.
  func read(minimumRevision: Int, get: (String, String) async throws -> Object) async throws
    -> Archive {
    let root = try await get(locator, token)
    try require(root.revision >= minimumRevision)
    let manifest = try JSONDecoder().decode(Manifest.self, from: open(root, id: locator))
    try require(manifest.version == 1 && (1...Self.maxSize).contains(manifest.size))
    let pageCount = (manifest.size + Self.pageSize - 1) / Self.pageSize
    try require(manifest.pages.count == pageCount && Set(manifest.pages).count == pageCount)
    try require(manifest.pages.allSatisfy(Self.validID) && Self.validID(manifest.digest))
    try require(manifest.previousPages.count <= 2 && manifest.previousPages.allSatisfy {
      $0.count <= Self.maxSize / Self.pageSize && $0.allSatisfy(Self.validID)
    })
    var bytes = Data()
    bytes.reserveCapacity(manifest.size)
    for id in manifest.pages {
      try Task.checkCancellation()
      let page = try await get(id, token)
      try require(page.revision == 1)
      let chunk = try open(page, id: id)
      try require(chunk.count == min(Self.pageSize, manifest.size - bytes.count))
      bytes.append(chunk)
    }
    try require(Self.hex(SHA256.hash(data: bytes)) == manifest.digest)
    return try Archive(revision: root.revision, snapshot: bytes)
  }
}
