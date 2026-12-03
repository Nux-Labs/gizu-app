import Foundation

internal protocol CatalogueObjects {
  func get(_ id: String, token: String) async throws -> WalletCatalogue.Object?
  func put(_ id: String, token: String, expected: Int, ciphertext: String) async throws -> WalletCatalogue.Object
  func delete(_ id: String, token: String) async throws
}

/// Transport is deliberately native-only. Redirects must never forward the recovery bearer.
internal final class WalletCatalogueRemote: NSObject, URLSessionTaskDelegate, CatalogueObjects {
  enum Failure: Error { case missingRoot, conflict, incompatibleHistory }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

  func read(_ catalogue: WalletCatalogue, minimumRevision: Int) async throws -> WalletCatalogue.Archive {
    try await catalogue.read(minimumRevision: minimumRevision) { id, token in
      guard let value = try await self.get(id, token: token) else {
        if id == catalogue.locator { throw Failure.missingRoot }
        throw WalletFailure.unavailable
      }
      return value
    }
  }

  func get(_ id: String, token: String) async throws -> WalletCatalogue.Object? {
    try await request("GET", id, token, body: nil)
  }

  func put(_ id: String, token: String, expected: Int, ciphertext: String) async throws -> WalletCatalogue.Object {
    let body = try JSONSerialization.data(withJSONObject: ["expectedRevision": expected, "ciphertext": ciphertext])
    guard let object = try await request("PUT", id, token, body: body),
      object.version == 1, object.revision == expected + 1, object.ciphertext == ciphertext
    else { throw WalletFailure.invalid }
    return object
  }

  func delete(_ id: String, token: String) async throws {
    _ = try await request("DELETE", id, token, body: nil)
  }

  private func request(_ method: String, _ id: String, _ token: String, body: Data?) async throws
    -> WalletCatalogue.Object? {
    try require(WalletCatalogue.validID(id))
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.timeoutIntervalForResource = 30
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let url = URL(string: "https://api.gizu.io/wallet-recovery/v1/")!.appendingPathComponent(id)
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.httpBody = body
    if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    let (stream, response) = try await session.bytes(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode
    if status == 404 && method == "GET" { return nil }
    if status == 409 { throw Failure.conflict }
    if method == "DELETE" {
      try require(status == 204)
      return nil
    }
    guard status == 200 || (method == "PUT" && status == 201) else { throw WalletFailure.unavailable }
    var data = Data()
    for try await byte in stream {
      try require(data.count < 96_000)
      data.append(byte)
    }
    return try JSONDecoder().decode(WalletCatalogue.Object.self, from: data)
  }
}
