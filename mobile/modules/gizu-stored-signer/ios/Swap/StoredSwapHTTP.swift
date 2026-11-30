import Foundation

internal enum StoredSwapHTTP {
  static func allowed(_ url: String) -> Bool {
    let local =
      url.hasPrefix("http://127.0.0.1:") || url.hasPrefix("http://localhost:")
      || url.hasPrefix("http://10.0.2.2:")
    return (url.hasPrefix("https://") || local) && !url.contains("?") && !url.contains("#")
      && url.count <= 300
  }

  static func request(_ method: String, _ url: String, _ body: String?) -> URLRequest? {
    guard allowed(url), method == "GET" || method == "POST", let endpoint = URL(string: url) else {
      return nil
    }
    var request = URLRequest(url: endpoint)
    request.httpMethod = method
    request.timeoutInterval = 30
    if method == "GET" && endpoint.path == "/v1/funding/capabilities" {
      request.setValue("3", forHTTPHeaderField: "x-gizu-funding-contract")
    }
    if method == "POST" {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = Data((body ?? "").utf8)
    }
    return request
  }

  static func execute(_ method: String, _ url: String, _ body: String?) async -> (UInt16, String) {
    guard let request = request(method, url, body) else { return (0, "") }
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    do {
      let (data, response) = try await URLSession(configuration: config).data(for: request)
      guard data.count <= 1_048_576, let http = response as? HTTPURLResponse else { return (0, "") }
      return (UInt16(http.statusCode), String(decoding: data, as: UTF8.self))
    } catch {
      return (0, "")
    }
  }
}
