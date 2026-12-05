import XCTest
@testable import GizuStoredSignerNative

final class PrivateEarnPreviewTests: XCTestCase {
  @MainActor func testSeparateQuotesPreserveRemainderAndLimitGasRequestToInvestmentWallet() async throws {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let api = ConfidentialBalance { url, body in
      let body = try XCTUnwrap(body)
      if url.hasSuffix("/incoming-deposit-preview") {
        XCTAssertEqual(Set(body.keys), ["owner", "incomingAtoms"])
        XCTAssertEqual(body["owner"] as? String, "investment")
        XCTAssertEqual(body["incomingAtoms"] as? String, "900001")
        return ["owner":"investment", "incomingAtoms":"900001", "vaultAtoms":"850001",
          "readOnly":true, "executionAvailable":false, "depositGasWei":"1", "reserveWei":"2", "additionalEthWei":"3"]
      }
      XCTAssertTrue(url.hasSuffix("/native/payout/preview"))
      let hold = body["leg"] as? String == "hold"
      XCTAssertEqual(body["recipient"] as? String, hold ? "held" : "investment")
      XCTAssertEqual(body["amountAtoms"] as? String, hold ? "100000" : "900001")
      XCTAssertNil(body["hold"])
      XCTAssertNil(body["invest"])
      var row = body
      row["minimumOutputAtoms"] = body["amountAtoms"]
      row["estimatedOutputAtoms"] = body["amountAtoms"]
      row["readOnly"] = true
      row["executionAvailable"] = false
      row["feePolicy"] = ["route":"payoutEthereum", "totalBps":2] as [String:Any]
      row["expiresAtMs"] = now + (hold ? 20000 : 45000)
      return row
    }
    let result = try await api.reviewIncomingFunding(budget:"1000001", available:"2000000", observed:now,
      account:"shared", holdOwner:"held", investOwner:"investment", checkCurrent:{})
    XCTAssertEqual(result["status"] as? String, "ready")
    XCTAssertEqual(result["expiresAtMs"] as? Int64, now + 20000)
    XCTAssertEqual(result["vaultAtoms"] as? String, "850001")
  }
}

final class PrivateEarnFundingRecoveryTests: WalletTestCase {
  func testVaultHandoffRequiresBothReceiptsAndTheSameCycleAndInvestmentOwner() throws {
    var row = LegacyPrivateFunding(id: "private_saved", budget: "1000000", cycle: 3)
    let intent: [String: Any] = ["cycleIndex": 3, "status": "prepared", "profileId": "ethereum-usdc",
      "destinations": [["role": "hold", "address": "held"], ["role": "invest", "address": "invested"]]]
    row.legs[1].quote = #"{"destinationRecipient":"invested"}"#
    let receipt = CashoutReceipt(transactionHash:"tx",logIndex:0,receivedAtoms:"890000",blockNumber:"1",blockHash:"block")
    row.legs[1].receipt = receipt
    XCTAssertThrowsError(try row.fundedSnapshot(intent:intent))
    row.legs[0].receipt = receipt
    XCTAssertEqual(try row.fundedSnapshot(intent:intent)["investmentReceivedAtoms"] as? String,"890000")
    var differentCycle = intent
    differentCycle["cycleIndex"] = 4
    XCTAssertThrowsError(try row.fundedSnapshot(intent:differentCycle))
    row.legs[1].quote = #"{"destinationRecipient":"held"}"#
    XCTAssertThrowsError(try row.fundedSnapshot(intent:intent))
  }
  @MainActor func testLostHoldResponseReplaysOnlySavedBytesAndUnlocksInvestmentAfterConfirmation() async throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let journal = EarnFlowJournal(store:store, record:wallet)
    var hold = LegacyPrivateFunding(id:"private_test",budget:"10000000",cycle:0)
    hold.legs[0].signed = "original hold signature"
    hold.legs[0].quote = "original hold quote"
    try journal.savePrivateFunding(hold,replacing:nil)
    var delivered = [String]()
    do {
      _ = try await journal.submitPrivateFunding(hold,slot:0,authorize:{}) { signed in
        delivered.append(signed)
        throw WalletFailure.unavailable
      }
      XCTFail("Expected a lost response")
    } catch WalletFailure.unavailable {}
    let reopened = EarnFlowJournal(store:store,record:wallet)
    let recovered = try XCTUnwrap(reopened.privateFunding())
    XCTAssertEqual(recovered.legs[0].status,"submissionUnknown")
    XCTAssertEqual(recovered.slot,0)
    XCTAssertThrowsError(try assertCashoutCanStart(store:store,record:wallet))
    var changed = recovered
    changed.legs[0].signed = "replacement"
    XCTAssertThrowsError(try reopened.savePrivateFunding(changed,replacing:recovered))
    var pending = try await reopened.submitPrivateFunding(recovered,slot:0,authorize:{}) { delivered.append($0) }
    XCTAssertEqual(delivered, ["original hold signature","original hold signature"])
    _ = try await reopened.submitPrivateFunding(pending,slot:0,authorize:{}) { _ in XCTFail("Already submitted") }
    let prior = pending
    pending.legs[0].receipt = CashoutReceipt(transactionHash:"hold tx",logIndex:0,receivedAtoms:"990000",blockNumber:"1",blockHash:"block")
    try reopened.savePrivateFunding(pending,replacing:prior)
    XCTAssertEqual(try journal.privateFunding()?.slot,1)
    var investment = pending
    investment.legs[1].signed = "investment signature"
    investment.legs[1].quote = "investment quote"
    try journal.savePrivateFunding(investment,replacing:pending)
    _ = try await journal.submitPrivateFunding(investment,slot:1,authorize:{}) { delivered.append($0) }
    XCTAssertEqual(delivered.last,"investment signature")
  }
}

extension PrivateEarnPreviewTests {
  @MainActor func testRobinhoodPreviewUsesAndroidAllocationRemainderAndMinimumReceipts() async throws {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let api = ConfidentialBalance { url, body in
      var row = try XCTUnwrap(body)
      row["kind"] = "preview"
      row["quotedAtMs"] = now
      row["expiresAtMs"] = now + 45000
      row["readOnly"] = true
      row["executionAvailable"] = false
      if url.hasSuffix("/native/payout/preview") {
        let first = row["leg"] as? String == "invest:0"
        XCTAssertEqual(row["amountAtoms"] as? String, first ? "247500" : "742501")
        XCTAssertEqual(row["recipient"] as? String, first ? "first" : "second")
        row["assumption"] = "indicative-unfunded-confidential-route"
        row["referenceHash"] = "0x" + String(repeating: "1", count: 64)
        row["estimatedOutputAtoms"] = row["amountAtoms"]
        row["minimumOutputAtoms"] = first ? "247499" : "742500"
        row["feePolicy"] = ["version":"fixture", "route":"payoutRobinhood",
          "totalBps":0, "appFees":[], "integratorFeeBps":0, "applicationFeeAtoms":"0"] as [String:Any]
      } else {
        XCTAssertTrue(url.hasSuffix("/robinhood/deposit-preview"))
        let first = row["owner"] as? String == "first"
        XCTAssertEqual(row["expectedUsdgAtoms"] as? String, first ? "247499" : "742500")
        row["assumption"] = "hypothetical-USDG-funding-isolated-fork"
        row["profileId"] = "robinhood-usdg"
        row["chainId"] = 4663
        row["token"] = SwapChain.robinhood.payoutToken
        row["vault"] = EarnValues.robinhoodVault
        row["policyVersion"] = "fixture"
        row["depositAmount"] = first ? "226499" : "721500"
        row["depositFeeBudget"] = "10000"
        row["withdrawalReserve"] = "11000"
        row["shareDecimals"] = 18
        row["previewShares"] = row["depositAmount"]
        row["maxSharePrice"] = "1000000000000000000000000000"
      }
      return row
    }
    let result = try await api.reviewRobinhood(budget:"990001", weights:[2500,7500],
      owners:["first","second"], account:"source", observed:now, checkCurrent:{})
    XCTAssertEqual(result["status"] as? String,"ready")
    XCTAssertEqual(result["totalDeposit"] as? String,"947999")
    let expired = try await api.reviewRobinhood(budget:"990001", weights:[2500,7500],
      owners:["first","second"], account:"source", observed:now - 60000, checkCurrent:{})
    XCTAssertEqual(expired["status"] as? String,"expired")
  }
}

extension PrivateEarnFundingRecoveryTests {
  func testSavedRobinhoodAllocationKeepsOwnersAndBudgetAcrossReopenAndDuplicateSave() throws {
    let storage = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try storage.save(wallet)
    let plan = try RobinhoodAllocation(walletId:wallet.id,budget:"990001",cycle:1,weights:[2500,7500])
    try storage.saveRobinhoodAllocation(wallet,plan:plan)
    try storage.saveRobinhoodAllocation(wallet,plan:plan)
    let reopened = try storage.load()
    defer { reopened.close() }
    let saved = try XCTUnwrap(RobinhoodAllocation.saved(reopened))
    XCTAssertEqual(saved,plan)
    let slots = try XCTUnwrap(saved.summary(reopened)["wallets"] as? [[String:String]])
    XCTAssertEqual(slots.compactMap { $0["amount"] }, ["247500","742501"])
    XCTAssertEqual(slots.compactMap { $0["address"] }, try deriveEarnDistributionAddresses(
      entropy:wallet.entropy,chainId:4663,cycleIndex:1,count:2))
    let other = try RobinhoodAllocation(walletId:wallet.id,budget:"1000000",cycle:2,weights:[10000])
    XCTAssertThrowsError(try storage.saveRobinhoodAllocation(wallet,plan:other))
    try storage.bindEarnChain(reopened,chain:1)
    let legacy = try storage.load()
    defer { legacy.close() }
    XCTAssertEqual(try RobinhoodAllocation.saved(legacy),plan)
    XCTAssertEqual(legacy.earnChain,1)
    XCTAssertEqual(legacy.earnCycleIndex,0)
    let restoredStorage = try self.storage()
    try restoredStorage.restore(legacy)
    let restored = try restoredStorage.load()
    defer { restored.close() }
    XCTAssertThrowsError(try restoredStorage.saveRobinhoodAllocation(restored,plan:plan))
  }
}

extension PrivateEarnFundingRecoveryTests {
  @MainActor func testDistributedFundingReloadsExactBytesAndAdvancesOnlyPastVerifiedReceipts() async throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    for (index, weights) in [[10000], [3000,7000], [2000,2000,2000,2000,2000]].enumerated() {
      let journal = EarnFlowJournal(store:store,record:wallet)
      var row = LegacyPrivateFunding(id:"deposit_\(index)", budget:"10000000", cycle:index+1,
        distribution:weights, legs:Array(repeating:.init(),count:weights.count))
      var old: LegacyPrivateFunding?
      for slot in weights.indices {
        row.legs[slot].quote = "quote-\(slot)"
        row.legs[slot].signed = "signed-\(slot)"
        try journal.savePrivateFunding(row,replacing:old)
        do {
          _ = try await journal.submitPrivateFunding(row,slot:slot,authorize:{}) { _ in throw WalletFailure.unavailable }
          XCTFail("Lost acknowledgement")
        } catch WalletFailure.unavailable {}
        let reopened = EarnFlowJournal(store:store,record:wallet)
        let saved = try XCTUnwrap(reopened.privateFunding())
        XCTAssertEqual(saved.slot,slot)
        XCTAssertTrue(saved.reserved)
        row = try await reopened.submitPrivateFunding(saved,slot:slot,authorize:{}) { XCTAssertEqual($0,"signed-\(slot)") }
        XCTAssertEqual(row.slot,slot)
        old = row
        row.legs[slot].receipt = CashoutReceipt(transactionHash:"tx-\(slot)",logIndex:0,receivedAtoms:"10",blockNumber:"1",blockHash:"block")
        try reopened.savePrivateFunding(row,replacing:old)
        old = row
      }
      XCTAssertFalse(row.reserved)
      XCTAssertEqual(row.slot,weights.count)
      XCTAssertEqual(try journal.privateFunding(),row)
    }
  }
}

extension PrivateEarnFundingRecoveryTests {
  func testRobinhoodSponsoredReplayKeepsSignedOperationUntilSharesAreProven() throws {
    let store = try storage(), wallet = try record(verified:true)
    defer { wallet.close() }
    try store.save(wallet)
    let plan = try RobinhoodAllocation(walletId:wallet.id,budget:"1000000",cycle:1,weights:[10000])
    try store.saveRobinhoodAllocation(wallet,plan:plan)
    let journal = EarnFlowJournal(store:store,record:wallet)
    var row = LegacyPrivateFunding(id:plan.id,budget:plan.budget,cycle:1,distribution:plan.weights,
      legs:[.init(quote:"quote",signed:"payout",submitted:true,receipt:.init(transactionHash:"payment",logIndex:0,receivedAtoms:"900000",blockNumber:"10",blockHash:"block"))])
    try journal.savePrivateFunding(row,replacing:nil)
    var old = row
    row.deposits = [.init(authorization:"delegation",signed:"original bytes",hash:"operation hash",proposal:"approved terms")]
    try journal.savePrivateFunding(row,replacing:old)
    let reopened = EarnFlowJournal(store:store,record:wallet)
    old = try XCTUnwrap(reopened.privateFunding())
    XCTAssertEqual(old.depositSlot,0)
    XCTAssertThrowsError(try store.finishRobinhoodAllocation(wallet,plan:plan))
    row.deposits?[0].signed = "replacement"
    XCTAssertThrowsError(try reopened.savePrivateFunding(row,replacing:old))
    row = old
    row.deposits?[0].tx = "confirmed transaction"
    row.deposits?[0].shares = "110"
    try reopened.savePrivateFunding(row,replacing:old)
    try store.finishRobinhoodAllocation(wallet,plan:plan)
    let finished = try store.load()
    defer { finished.close() }
    XCTAssertNil(try RobinhoodAllocation.saved(finished))
    XCTAssertEqual(try journal.privateFunding()?.depositSlot,1)
  }

  func testRobinhoodVaultReceiptBindsTokenVaultRouterOwnerAmountAndPositiveShares() throws {
    let owner = "0x" + String(repeating:"1",count:40), router = EarnValues.robinhoodRouter
    func log(_ address:String,_ signature:String,_ from:String,_ to:String,_ values:[String]) throws -> [String:Any] {
      ["address":address,"topics":try [EarnSourceRPC.topic(signature),"0x"+EarnValues.addressWord(from),"0x"+EarnValues.addressWord(to)],
        "data":"0x" + (try values.map { try earnAmountWord(value:$0) }.joined())]
    }
    let transfer = try log(SwapChain.robinhood.payoutToken,"Transfer(address,address,uint256)",owner,router,["99"])
    let minted = try log(EarnValues.robinhoodVault,"Deposit(address,address,uint256,uint256)",router,owner,["99","110"])
    XCTAssertEqual(try robinhoodDepositShares([transfer,minted],owner:owner,amount:"99"),"110")
    for logs in [[minted],[transfer],[transfer,minted,minted],
      [transfer,try log(EarnValues.robinhoodVault,"Deposit(address,address,uint256,uint256)",router,owner,["98","110"])],
      [transfer,try log(EarnValues.robinhoodVault,"Deposit(address,address,uint256,uint256)",router,owner,["99","0"])]] {
      XCTAssertThrowsError(try robinhoodDepositShares(logs,owner:owner,amount:"99"))
    }
  }
}
