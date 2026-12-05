import Foundation

/** Private native transport; no injectable URL or auth payload in the Expo API. */
internal final class ConfidentialBalance: NSObject, URLSessionTaskDelegate {
  typealias Transport = @Sendable (String,[String:Any]?) async throws -> [String:Any]
  private let transport: Transport?
  init(transport: Transport? = nil) { self.transport = transport }

  static let assetId = "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near"
  func urlSession(_ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
  private func request(_ endpoint: String, _ body: [String: Any]?, headers: [String:String] = [:], timeout: TimeInterval = 12, allowBelowGas: Bool = false) async throws -> [String: Any] {
    if let transport { return try await transport(endpoint,body) }
    var request=URLRequest(url:URL(string:endpoint)!)
    request.httpMethod = body == nil ? "GET" : "POST"
    request.timeoutInterval=timeout
    request.setValue("application/json",forHTTPHeaderField:"Content-Type")
    for (key,value) in headers { request.setValue(value,forHTTPHeaderField:key) }
    if let body { request.httpBody=try JSONSerialization.data(withJSONObject:body) }
    let config=URLSessionConfiguration.ephemeral
    config.urlCache=nil; config.httpCookieStorage=nil
    let session=URLSession(configuration:config,delegate:self,delegateQueue:nil)
    defer { session.invalidateAndCancel() }
    let (stream,response)=try await session.bytes(for:request)
    let status = (response as? HTTPURLResponse)?.statusCode
    try require(status == 200 || (allowBelowGas && status == 422))
    var bytes=Data()
    for try await byte in stream { try require(bytes.count<1_048_576); bytes.append(byte) }
    guard let result=try JSONSerialization.jsonObject(with:bytes) as? [String:Any] else { throw WalletFailure.invalid }
    if status == 422 { try require(result["code"] as? String == "ETH_RETURN_BELOW_GAS") }
    return result
  }
  func sourceQuote(_ requestBody: [String:Any], preview: Bool = false) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/v3/" + (preview ? "source-preview" : "source-quote"),requestBody)
  }
  func payoutSublegSettlement(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/v3/payout-subleg-settlement",body)
  }
  func withdrawalCapacity(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/v3/withdrawal-balances",body)
  }
  func vaultReturnPreview(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/v3/return-preview",body)
  }
  func vaultPayoutPreview(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/v3/payout-preview",body)
  }
  func sourcePlan(chain: Int, body: [String:Any]) async throws -> [String:Any] {
    _ = try fundingUsdc(chain)
    let path = chain == 143 ? "/v1/earn/monad/funding-plan" : "/v1/funding/\(chain)/plan"
    return try await request("https://api.gizu.io" + path, body)
  }
  func sourceRelay(chain: Int, method: String, params: [Any]) async throws -> Any {
    if chain != 4663 { _ = try fundingUsdc(chain) }
    if chain == 43114 {
      guard ["submit","receipt"].contains(method), params.count == 1, let data = params[0] as? [String:Any] else { throw WalletFailure.invalid }
      return try await request("https://api.gizu.io/v1/funding/43114/" + method,data)
    }
    try require(["eth_supportedEntryPoints","pm_getPaymasterData","eth_getUserOperationByHash","eth_getUserOperationReceipt","eth_sendUserOperation"].contains(method))
    let result = try await request("https://api.gizu.io/v1/earn/native/bundler/\(chain)",
      ["jsonrpc":"2.0","id":"earn-source","method":method,"params":params])
    guard result["jsonrpc"] as? String == "2.0", result["id"] as? String == "earn-source",
      result["error"] == nil, let value = result["result"] else { throw WalletFailure.unavailable }
    return value
  }
  func earnSettlement(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/settlement",body,headers:["x-gizu-settlement-proof":"operation-history-v1"])
  }

  func returnBaseline(_ auth: EarnReadAuthentication, address: String) async throws -> String {
    let result = try await request("https://api.gizu.io/v1/earn/native/settlement-baseline",
      ["signedData": ["standard": "erc191", "payload": auth.payload, "signature": auth.signature]])
    _ = try Self.publicBalance(result, address: address, now: Int64(Date().timeIntervalSince1970 * 1000))
    let envelope = try rpcText(result, "baselineEnvelope")
    try require((1...16384).contains(envelope.utf8.count))
    return envelope
  }

  func guardedSettlement(_ terms: [String: Any]) async throws -> [String: Any] {
    try await request("https://api.gizu.io/v1/earn/v3/settlement", terms)
  }

  func guardedVaultPlan(_ terms: [String: Any]) async throws -> [String: Any] {
    try await request("https://api.gizu.io/v1/earn/v3/plan", terms)
  }

  func privatePayoutPreview(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/payout/preview", body)
  }

  func privateFundingQuote(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/private-funding/prepare", body)
  }
  func privateFundingStatus(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/private-funding/status", body)
  }
  func incomingDepositPreview(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/ethereum/incoming-deposit-preview", body, timeout: 45)
  }

  func robinhoodDepositPlan(owner: String, operationId: String) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/robinhood/deposit-plan",
      ["owner":owner,"operationId":operationId,"revision":1], timeout:45)
  }

  func ethereumDepositPlan(owner: String, operationId: String) async throws -> [String: Any] {
    try await request("https://api.gizu.io/v1/earn/ethereum/deposit-plan",
      ["owner": owner, "operationId": operationId, "revision": 1, "existingSharesScope": "include-existing"], timeout: 60)
  }

  enum FusionEndpoint: String { case quote, submit, status }
  func fusion(_ endpoint: FusionEndpoint, _ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/fusion/" + endpoint.rawValue, body)
  }
  func ethereumReturnPlan(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/ethereum/return-plan",body,timeout:45,allowBelowGas:body["returnAsset"] as? String == "native")
  }
  func ethereumReturnBinding(_ body: [String:Any]) async throws -> [String:Any] {
    try await request("https://api.gizu.io/v1/earn/native/quote-binding",body)
  }
  func vaultCapabilities() async throws -> [String: Any] {
    try await request("https://api.gizu.io/v1/earn/capabilities", nil)
  }
  func salt() async throws -> Data {
    let row=try await request("https://rpc.mainnet.near.org",["jsonrpc":"2.0","id":"earn-salt","method":"query","params":["request_type":"call_function","finality":"final","account_id":"intents.near","method_name":"current_salt","args_base64":""]])
    try require(row["jsonrpc"] as? String=="2.0" && row["id"] as? String=="earn-salt" && row["error"]==nil)
    guard let result=row["result"] as? [String:Any],let bytes=result["result"] as? [UInt8], bytes.count==10,
      let salt=try JSONSerialization.jsonObject(with:Data(bytes),options:.fragmentsAllowed) as? String
    else { throw WalletFailure.invalid }
    try require(salt.range(of:"^[0-9a-fA-F]{8}$",options:.regularExpression) != nil)
    var out=Data()
    for index in stride(from:0,to:8,by:2) {
      let a=salt.index(salt.startIndex,offsetBy:index), b=salt.index(a,offsetBy:2)
      guard let byte=UInt8(salt[a..<b],radix:16) else { throw WalletFailure.invalid }
      out.append(byte)
    }
    return out
  }
  func read(_ auth: EarnReadAuthentication,address: String) async throws -> [String:Any] {
    let row=try await request("https://api.gizu.io/v1/earn/private-balance",["signedData":["standard":"erc191","payload":auth.payload,"signature":auth.signature]])
    return try Self.publicBalance(row,address:address,now:Int64(Date().timeIntervalSince1970*1000))
  }
  static func publicBalance(_ row:[String:Any],address:String,now:Int64) throws -> [String:Any] {
    guard let received=row["confidentialAddress"] as? String,let asset=row["assetId"] as? String,
      let available=row["available"] as? String, let timestamp=row["timestampMs"] as? NSNumber
    else { throw WalletFailure.invalid }
    try require(received.lowercased()==address.lowercased() && received.range(of:"^0x[0-9a-fA-F]{40}$",options:.regularExpression) != nil)
    try require(row["authenticated"] as? Bool==true && row["operationScoped"] as? Bool==false)
    try require(asset == assetId)
    try require(available.range(of:"^(0|[1-9][0-9]{0,77})$",options:.regularExpression) != nil)
    let max="115792089237316195423570985008687907853269984665640564039457584007913129639935"
    try require(available.count<max.count || (available.count==max.count && available<=max))
    let ms=timestamp.int64Value
    try require(timestamp.doubleValue==Double(ms) && ms>=0 && now-ms >= -5000 && now-ms<=60000)
    return ["confidentialAddress":address,"assetId":asset,"available":available,"timestampMs":ms,"authenticated":true,"operationScoped":false]
  }
}

extension ConfidentialBalance {
  @MainActor func reviewIncomingFunding(
    budget: String, available: String, observed: Int64, account: String,
    holdOwner: String, investOwner: String, checkCurrent: () throws -> Void
  ) async throws -> [String: Any] {
    let hold = String(budget.dropLast())
    guard !hold.isEmpty else { return ["status":"tooSmall"] }
    let invest = FundingAtoms.subtract(budget, hold)
    var result: [String: Any] = ["status":"tooSmall", "available":available, "expiresAtMs":observed + 60000]
    guard FundingAtoms.less("50000", invest) else { return result }

    func quote(_ leg: String, _ recipient: String, _ amount: String) async throws ->
      (output: String, minimum: String, bps: Int, expires: Int64) {
      try checkCurrent()
      let id = UUID().uuidString
      let row = try await privatePayoutPreview(["operationId":id,"revision":1,"leg":leg,
        "profileChainId":1,"amountAtoms":amount,"confidentialAccount":account,"recipient":recipient])
      guard row["readOnly"] as? Bool == true, row["executionAvailable"] as? Bool == false,
        row["operationId"] as? String == id, row["revision"] as? Int == 1, row["leg"] as? String == leg,
        row["profileChainId"] as? Int == 1, row["amountAtoms"] as? String == amount,
        (row["recipient"] as? String)?.lowercased() == recipient.lowercased(),
        let fee = row["feePolicy"] as? [String: Any], fee["route"] as? String == "payoutEthereum",
        let bps = fee["totalBps"] as? Int, (0...100).contains(bps),
        let expiry = row["expiresAtMs"] as? NSNumber else { throw WalletFailure.invalid }
      let output = try FundingAtoms.validate(rpcText(row, "estimatedOutputAtoms"))
      let minimum = try FundingAtoms.validate(rpcText(row, "minimumOutputAtoms"))
      try require(minimum != "0" && !FundingAtoms.less(output, minimum))
      return (output, minimum, bps, expiry.int64Value)
    }
    do {
      let held = try await quote("hold", holdOwner, hold)
      let invested = try await quote("invest", investOwner, invest)
      let expiry = min(held.expires, invested.expires, observed + 60000)
      result["expiresAtMs"] = expiry
      guard FundingAtoms.less("50000", invested.minimum) else { return result }
      result["holdAtoms"] = held.output
      result["investAtoms"] = invested.output
      result["holdFeeBps"] = held.bps
      result["investFeeBps"] = invested.bps
      result["status"] = "gasUnavailable"
      if expiry > Int64(Date().timeIntervalSince1970 * 1000) {
        try checkCurrent()
        let gas = try await incomingDepositPreview(["owner":investOwner,"incomingAtoms":invested.output])
        try require(gas["readOnly"] as? Bool == true && gas["executionAvailable"] as? Bool == false &&
          (gas["owner"] as? String)?.lowercased() == investOwner.lowercased() && gas["incomingAtoms"] as? String == invested.output)
        for key in ["vaultAtoms","depositGasWei","reserveWei","additionalEthWei"] {
          result[key] = try FundingAtoms.validate(rpcText(gas, key))
        }
        try require(result["vaultAtoms"] as? String == FundingAtoms.subtract(invested.output, "50000"))
        result["status"] = "ready"
      }
    } catch {
      if result["status"] as? String != "gasUnavailable" { result["status"] = "routeUnavailable" }
    }
    return result
  }
}


/// Operation-scoped credit for a finalized Ethereum return or source-funding transfer.
internal func verifiedEarnPrivateCredit(_ response:[String:Any], expected:[String:Any],
  id:String, account:String, now:Int64, allowHistorySurplus:Bool) throws -> String? {
    guard response["authenticated"] as? Bool == true, response["operationScoped"] as? Bool == true,
      response["operationId"] as? String == id, let rev = expected["revision"] as? Int, response["revision"] as? Int == rev,
      response["assetId"] as? String == ConfidentialBalance.assetId,
      (response["confidentialAddress"] as? String)?.lowercased() == account.lowercased(),
      ["balance-delta-v1","operation-history-v1"].contains(response["verification"] as? String ?? ""),
      let timestamp = response["timestampMs"] as? Int64, timestamp >= now - 60000, timestamp <= now + 5000,
      response["minimumReturnEnvelope"] == nil, response["verifiedMinimumAtoms"] == nil,
      try rpcText(response,"depositAddress").lowercased() == rpcText(expected,"depositAddress").lowercased(),
      try EarnValues.hash(rpcText(response,"transactionHash")) == rpcText(expected,"transactionHash") else { throw WalletFailure.invalid }
    let credited = try FundingAtoms.validate(rpcText(response,"creditedAtoms"))
    if response["status"] as? String == "awaitingSettlement" { try require(credited == "0"); return nil }
    let withinQuote = try EarnValues.atLeast(rpcText(expected,"maximumCreditAtoms"),credited)
    guard response["status"] as? String == "credited", let envelope = response["settlementEnvelope"] as? String,
      (1...180000).contains(envelope.utf8.count), try EarnValues.atLeast(credited,rpcText(expected,"minimumCreditAtoms")),
      (withinQuote || (allowHistorySurplus && response["verification"] as? String == "operation-history-v1")) else { throw WalletFailure.invalid }
    return credited
}

extension ConfidentialBalance {
  @MainActor func reviewRobinhood(budget: String, weights: [Int], owners: [String], account: String,
    observed: Int64, checkCurrent: @escaping () throws -> Void) async throws -> [String: Any] {
    let amounts = try earnDistributionAllocations(distribution: EarnFlowHost.encode(["version": 1, "weightsBps": weights]),
      creditedAtoms: budget, splitOffsetAtoms: "0")
    try require(amounts.count == owners.count)
    guard amounts.allSatisfy({ !FundingAtoms.less($0, "170000") }) else { return ["status": "tooSmall"] }
    let sourceId = UUID().uuidString, depositId = UUID().uuidString
    enum EstimateError: Error { case expired }
    func expiry(_ row: [String: Any], _ id: String, _ assumption: String) throws -> Int64 {
      let now = Int64(Date().timeIntervalSince1970 * 1000)
      guard row["kind"] as? String == "preview", row["readOnly"] as? Bool == true,
        row["executionAvailable"] as? Bool == false, row["assumption"] as? String == assumption,
        row["operationId"] as? String == id, row["revision"] as? Int == 1,
        let quoted = row["quotedAtMs"] as? Int64, let end = row["expiresAtMs"] as? Int64,
        !["operation","proposal","userOperation","calldata","signedData","intent","recoveryEnvelope"].contains(where: { row[$0] != nil })
      else { throw WalletFailure.invalid }
      guard (now-60000...now+5000).contains(quoted), end > now, end > quoted, end <= quoted+60000
      else { throw EstimateError.expired }
      return end
    }
    // Each owner has its own payout and fork simulation. Run independent slots concurrently
    // so a slow simulation cannot consume the other wallets' quote lifetimes.
    let tasks = owners.indices.map { slot in Task { @MainActor in
      try checkCurrent()
      let owner = owners[slot], input = amounts[slot], leg = "invest:\(slot)"
      let payout = try await self.privatePayoutPreview(["operationId": sourceId, "revision": 1, "leg": leg,
        "profileChainId": 4663, "amountAtoms": input, "confidentialAccount": account, "recipient": owner])
      let payoutExpiry = try expiry(payout, sourceId, "indicative-unfunded-confidential-route")
      guard payout["profileChainId"] as? Int == 4663, payout["leg"] as? String == leg,
        payout["amountAtoms"] as? String == input, (payout["recipient"] as? String)?.lowercased() == owner.lowercased(),
        let policy = payout["feePolicy"] as? [String: Any], policy["route"] as? String == "payoutRobinhood",
        policy["integratorFeeBps"] as? Int == 0, policy["applicationFeeAtoms"] as? String == "0",
        let bps = policy["totalBps"] as? Int, (0...100).contains(bps),
        let fees = policy["appFees"] as? [[String:Any]], fees.count <= 8
      else { throw WalletFailure.invalid }
      func policyIdentity(_ value: Any?) -> Bool {
        guard let text = value as? String else { return false }
        return text.range(of: #"^[a-zA-Z0-9_.:-]{1,128}$"#, options: .regularExpression) != nil
      }
      try require(policyIdentity(policy["version"]) &&
        (policy["referral"] == nil || policy["referral"] is NSNull || policyIdentity(policy["referral"])) &&
        fees.allSatisfy { policyIdentity($0["recipient"]) } && Set(fees.compactMap { $0["recipient"] as? String }).count == fees.count)
      _ = try EarnValues.hash(rpcText(payout, "referenceHash"))
      let feeAmounts = try fees.map { fee -> Int in
        guard let value = fee["fee"] as? Int, (0...100).contains(value) else { throw WalletFailure.invalid }
        return value
      }
      try require(feeAmounts.reduce(0,+) == bps)
      let estimated = try EarnFlowWithdrawal.positive(rpcText(payout,"estimatedOutputAtoms"))
      let minimum = try EarnFlowWithdrawal.positive(rpcText(payout,"minimumOutputAtoms"))
      try require(!FundingAtoms.less(estimated,minimum))
      try Task.checkCancellation()
      try checkCurrent()
      let vault = try await self.request("https://api.gizu.io/v1/earn/robinhood/deposit-preview",
        ["operationId": depositId, "revision": 1, "owner": owner, "expectedUsdgAtoms": minimum, "startingUsdgAtoms": "0"], timeout: 45)
      let vaultExpiry = try expiry(vault, depositId, "hypothetical-USDG-funding-isolated-fork")
      try require(vault["profileId"] as? String == "robinhood-usdg" && vault["chainId"] as? Int == 4663 &&
        (vault["owner"] as? String)?.lowercased() == owner.lowercased() && vault["expectedUsdgAtoms"] as? String == minimum &&
        vault["startingUsdgAtoms"] as? String == "0" && (vault["vault"] as? String)?.lowercased() == EarnValues.robinhoodVault &&
        (vault["token"] as? String)?.lowercased() == SwapChain.robinhood.payoutToken.lowercased())
      let deposited = try EarnFlowWithdrawal.positive(rpcText(vault,"depositAmount"))
      let fee = try EarnFlowWithdrawal.positive(rpcText(vault,"depositFeeBudget"))
      let reserve = try EarnFlowWithdrawal.positive(rpcText(vault,"withdrawalReserve"))
      try require(try !FundingAtoms.less(minimum, earnAmountSum(values:[deposited,fee,reserve])))
      let price = try EarnFlowWithdrawal.positive(rpcText(vault,"maxSharePrice"))
      let shares = try EarnFlowWithdrawal.positive(rpcText(vault,"previewShares"))
      try require((0...18).contains(vault["shareDecimals"] as? Int ?? -1))
      let row: [String:Any] = ["price":price, "shares":shares, "input":input, "estimated":estimated, "deposit":deposited, "fee":fee, "reserve":reserve, "bps":bps]
      return (row, min(payoutExpiry,vaultExpiry), try rpcText(vault,"policyVersion"))
    } }
    // Join even on error: callers own the private-read authority until this method returns.
    var rows = [[String:Any]](), expires = observed + 60000, policies = Set<String>()
    var failure: Error?
    for task in tasks {
      do {
        let (row, end, policy) = try await task.value
        rows.append(row)
        expires = min(expires,end)
        policies.insert(policy)
      } catch {
        if failure == nil { failure = error }
        tasks.forEach { $0.cancel() }
      }
    }
    if failure is EstimateError { return ["status":"expired"] }
    guard failure == nil, policies.count == 1 else { return ["status":"routeUnavailable"] }
    guard expires > Int64(Date().timeIntervalSince1970 * 1000) + 15000 else { return ["status":"expired"] }
    return ["status":"ready", "rows":rows, "expiresAtMs":expires,
      "totalDeposit":try earnAmountSum(values:rows.map { try rpcText($0,"deposit") })]
  }
}
