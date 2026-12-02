import Foundation

/// Transport is deliberately native-only. Redirects must never forward the recovery bearer.
internal final class WalletCatalogueRemote: NSObject, URLSessionTaskDelegate {
  enum Failure: Error { case missingRoot }

  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }

  func read(_ catalogue: WalletCatalogue, minimumRevision: Int) async throws
    -> WalletCatalogue.Archive {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.timeoutIntervalForResource = 30
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    return try await catalogue.read(minimumRevision: minimumRevision) { id, token in
      let url = URL(string: "https://api.gizu.io/wallet-recovery/v1/")!.appendingPathComponent(id)
      var request = URLRequest(url: url)
      request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
      request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
      let (stream, response) = try await session.bytes(for: request)
      if (response as? HTTPURLResponse)?.statusCode == 404 && id == catalogue.locator {
        throw Failure.missingRoot
      }
      guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw WalletFailure.unavailable }
      // Largest valid v1 page or manifest fits the catalogue envelope decoder's bound.
      var data = Data()
      for try await byte in stream {
        try require(data.count < 96_000)
        data.append(byte)
      }
      return try JSONDecoder().decode(WalletCatalogue.Object.self, from: data)
    }
  }
}
