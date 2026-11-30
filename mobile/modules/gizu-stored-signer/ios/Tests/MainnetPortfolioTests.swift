import XCTest

@testable import GizuStoredSignerNative

final class MainnetPortfolioTests: WalletTestCase {
  func testPrivateCashIsIncludedOnceAlongsidePublicFundingAndPrivateOnlyCash() async throws {
    for (publicAmount, privateAmount) in [(UInt64(10_000_000), "5000000"), (UInt64(0), "15000000")]
    {
      let store = try storage()
      let wallet = try record(verified: true)
      defer { wallet.close() }
      try store.create(wallet)
      var reads = 0
      let snapshot = try await MainnetPortfolio(
        rpc: ChainPortfolioRPC(chain: 143, amount: 0),
        fundingRPC: { ChainPortfolioRPC(chain: $0, amount: $0 == 8453 ? publicAmount : 0) },
        privateBalance: { record in
          reads += 1
          return [
            "confidentialAddress": try deriveAccountAddresses(entropy: record.entropy)[2],
            "assetId": "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
            "available": privateAmount, "timestampMs": 123, "authenticated": true,
            "operationScoped": false,
          ]
        }, clock: { 123 }
      ).read(store: store)
      let rows = snapshot["ownedAssets"] as? [[String: Any]] ?? []
      let privateRows = rows.filter { $0["token"] as? String == "confidential:base-usdc" }
      XCTAssertEqual(privateRows.count, 1)
      XCTAssertEqual(privateRows.first?["balanceAtoms"] as? String, privateAmount)
      XCTAssertEqual(privateRows.first?["complete"] as? Bool, true)
      XCTAssertEqual(reads, 1)
      let publicAtoms =
        (snapshot["fundingCash"] as? [String: Any])?["availableAtoms"] as? String ?? "0"
      XCTAssertEqual(
        try FundingAtoms.add(publicAtoms, privateRows.first?["balanceAtoms"] as? String ?? "0"),
        "15000000")
      XCTAssertEqual((snapshot["fundingSources"] as? [[String: Any]])?.count, 4)
    }
  }

  func testMissingPrivateReadPermissionPublishesUnknownCashInsteadOfZero() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let snapshot = try await MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0) }, clock: { 123 }
    ).read(store: store)
    let row = (snapshot["ownedAssets"] as? [[String: Any]])?.first
    XCTAssertEqual(row?["token"] as? String, "confidential:base-usdc")
    XCTAssertTrue(row?["balanceAtoms"] is NSNull)
    XCTAssertEqual(row?["complete"] as? Bool, false)
    XCTAssertEqual(row?["stale"] as? Bool, true)
  }

  func testRevokedPrivateReadCannotPublishOrCacheTheReturnedObservation() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    var permitted = true
    let snapshot = try await MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0) },
      privateBalance: { identity in
        permitted = false
        return [
          "confidentialAddress": try deriveAccountAddresses(entropy: identity.entropy)[2],
          "assetId": "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
          "available": "15000000", "timestampMs": 123, "authenticated": true,
          "operationScoped": false,
        ]
      }, privateReadAuthority: { try require(permitted) }, clock: { 123 }
    ).read(store: store)
    let row = (snapshot["ownedAssets"] as? [[String: Any]])?.first
    XCTAssertTrue(row?["balanceAtoms"] is NSNull)
    XCTAssertEqual(row?["complete"] as? Bool, false)
    let cache = FundingPortfolioCache(
      store: store, walletId: wallet.id, generation: wallet.journalId)
    XCTAssertEqual(try cache.load(chain: 0)?.balances.count, 0)
  }

  func testDeniedPrivateReadUsesOnlyStaleCacheAndNeverCallsTheAuthenticator() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let address = try deriveAccountAddresses(entropy: wallet.entropy)[2].lowercased()
    let cache = FundingPortfolioCache(
      store: store, walletId: wallet.id, generation: wallet.journalId)
    try cache.save(
      FundingNetworkSnapshot(
        balances: [address: "5000000"], checkedAt: 122, block: ConfidentialBalance.assetId),
      chain: 0)
    var reads = 0
    let snapshot = try await MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0) },
      privateBalance: { _ in
        reads += 1
        throw WalletFailure.invalid
      }, privateReadAuthority: { throw WalletFailure.unavailable }, clock: { 123 }
    ).read(store: store)
    let row = (snapshot["ownedAssets"] as? [[String: Any]])?.first
    XCTAssertEqual(reads, 0)
    XCTAssertEqual(row?["observedAtoms"] as? String, "5000000")
    XCTAssertTrue(row?["balanceAtoms"] is NSNull)
    XCTAssertEqual(row?["complete"] as? Bool, false)
    XCTAssertEqual(row?["stale"] as? Bool, true)
  }

  func testLegacyPrivateCacheAmountCannotBeRelabeledAsBaseUsdc() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let address = try deriveAccountAddresses(entropy: wallet.entropy)[2].lowercased()
    let cache = FundingPortfolioCache(
      store: store, walletId: wallet.id, generation: wallet.journalId)
    try cache.save(
      FundingNetworkSnapshot(balances: [address: "5000000"], checkedAt: 122, block: "private"),
      chain: 0)
    let value = try await MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0) },
      clock: { 123 }
    ).read(store: store)
    let asset = (value["ownedAssets"] as? [[String: Any]])?.first
    XCTAssertEqual(asset?["observedAtoms"] as? String, "0")
    XCTAssertTrue(asset?["balanceAtoms"] is NSNull)
    XCTAssertEqual(asset?["checkedAt"] as? UInt64, 0)
  }

  func fixture() throws -> [String: Any] {
    let url = Bundle.module.url(
      forResource: "public-portfolio", withExtension: "json", subdirectory: "Fixtures")!
    return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
  }

  func testBothPlatformBindingsUseIdenticalFinancialFixtures() async throws {
    let fixture = try fixture()
    let registry = fixture["registry"] as! String
    let accounts = try await MainnetPortfolio.accounts(
      entropy: Data(repeating: 0, count: 32), registry: registry)
    let expectedAccounts = fixture["accounts"] as! [[String: Any]]
    XCTAssertEqual(accounts.map(\.accountIndex), [0, 1, 3, 4, 5])
    XCTAssertEqual(accounts.map(\.address), expectedAccounts.map { $0["address"] as! String })
    for item in fixture["cases"] as! [[String: Any]] {
      let amounts = item["balances"] as! [Any]
      let observations = zip(accounts, amounts).map {
        PortfolioObservation(account: $0.0, balanceAtoms: $0.1 as? String)
      }
      let snapshot = try buildPublicPortfolio(
        walletId: "portfolio-fixture", registry: registry, observations: observations,
        state: PortfolioReadState(
          checkedAt: 1_790_000_000_000, block: "0x123", complete: item["complete"] as! Bool,
          stale: item["stale"] as! Bool, syncPending: item["syncPending"] as! Bool))
      var value = snapshot.publicValue
      value.removeValue(forKey: "history")
      XCTAssertEqual(
        value as NSDictionary, item["expected"] as! NSDictionary, item["name"] as! String)
    }
  }

  func testReadUsesOneCanonicalBlockAndNoSigningOrStorageWrites() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let before = try store.files.read("wallet.enc", limit: WalletLimits.walletRecordBytes)
    let rpc = FakePortfolioRPC()
    let snapshot = try await MainnetPortfolio(
      rpc: rpc,
      fundingRPC: { chain in
        if chain == 143 { return rpc }
        return ChainPortfolioRPC(chain: chain, amount: 0)
      },
      clock: { 123 }
    ).read(store: store)
    XCTAssertEqual(snapshot["totalAtoms"] as? String, "14")
    XCTAssertEqual(snapshot["fundingAtoms"] as? String, "7")
    XCTAssertEqual(snapshot["returnAtoms"] as? String, "7")
    XCTAssertEqual(snapshot["balanceComplete"] as? Bool, true)
    XCTAssertEqual(
      try store.files.read("wallet.enc", limit: WalletLimits.walletRecordBytes), before)
  }

  func testAbsentUnverifiedAndCorruptWalletsNeverCreateReplacement() async throws {
    for mode in 0..<3 {
      let store = try storage()
      if mode > 0 {
        let record = try record()
        defer { record.close() }
        try store.create(record)
      }
      if mode == 2 { try store.files.write("wallet.enc", bytes: Data([0, 1])) }
      do {
        _ = try await MainnetPortfolio(rpc: FakePortfolioRPC()).read(store: store)
        XCTFail("unusable wallet accepted")
      } catch {}
      XCTAssertEqual(store.state(), ["absent", "backupRequired", "recoveryRequired"][mode])
    }
  }

  func testWrongChainMalformedBalanceReorgAndRPCFailureRejectWholeSnapshot() async throws {
    for failure in ["chain", "balance", "reorg", "rpc"] {
      let store = try storage()
      let record = try record(verified: true)
      defer { record.close() }
      try store.create(record)
      do {
        let accounts = try await MainnetPortfolio.accounts(
          entropy: record.entropy, registry: record.roleRegistry)
        _ = try await MainnetPortfolio(rpc: FakePortfolioRPC(failure: failure)).read(
          walletId: record.id, registry: record.roleRegistry, accounts: accounts)
        XCTFail("accepted \(failure)")
      } catch {}
    }
  }

  func testCancellationStopsReads() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let task = Task {
      try await MainnetPortfolio(rpc: FakePortfolioRPC(failure: "wait")).read(store: store)
    }
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("cancelled result published")
    } catch { XCTAssertTrue(error is CancellationError) }
  }

  func testMaximumRegistryUsesBoundedBatchesWithoutPartialResults() async throws {
    let registry = "{\"version\":1,\"nextRecipient\":8192}"
    let accounts = try await MainnetPortfolio.accounts(
      entropy: Data(repeating: 0, count: 32), registry: registry)
    let rpc = CountingPortfolioRPC()
    let result = try await MainnetPortfolio(rpc: rpc).read(
      walletId: "limit", registry: registry, accounts: accounts)
    XCTAssertEqual(result.accounts.count, 8191)
    XCTAssertEqual(result.totalAtoms, "57337")
    let (maximum, count) = await rpc.counts()
    XCTAssertLessThanOrEqual(maximum, 4)
    XCTAssertEqual(count, 8191)
  }

  func testFundingCashReadsFourNativeTokensAndKeepsLegacyMonadTotal() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let portfolio = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 10_000_000),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: $0 == 42161 ? 5_000_000 : 10_000_000) },
      clock: { 123 })
    let snapshot = try await portfolio.read(store: store)
    XCTAssertEqual(snapshot["totalAtoms"] as? String, "20000000")
    let cash = snapshot["fundingCash"] as? [String: Any]
    XCTAssertEqual(cash?["observedAtoms"] as? String, "35000000")
    XCTAssertEqual(cash?["availableAtoms"] as? String, "35000000")
    XCTAssertEqual(
      (snapshot["fundingSources"] as? [[String: Any]])?.map { $0["sourceChainId"] as! Int },
      [143, 8453, 42161, 43114])
  }

  func testAvalancheReadsOnlySameAccountOneNativeUsdcAndKeepsItsCacheChainQualified() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let owner = try deriveAccountAddressRange(entropy: wallet.entropy, start: 1, count: 1)[0]
    let portfolio = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: $0 == 43114 ? 10_000_000 : 0) },
      reservedAtoms: { chain, _ in chain == 43114 ? "4000000" : "0" }, clock: { 123 })
    let snapshot = try await portfolio.read(store: store)
    let rows = try XCTUnwrap(snapshot["fundingSources"] as? [[String: Any]])
    let avalanche = try XCTUnwrap(rows.first { $0["sourceChainId"] as? Int == 43114 })
    XCTAssertEqual(avalanche["accountIndex"] as? UInt32, 1)
    XCTAssertEqual((avalanche["owner"] as? String)?.lowercased(), owner.lowercased())
    XCTAssertEqual(avalanche["token"] as? String, try fundingUsdc(43114))
    XCTAssertEqual(avalanche["observedAtoms"] as? String, "10000000")
    XCTAssertEqual(avalanche["availableAtoms"] as? String, "6000000")
    let cache = FundingPortfolioCache(store: store, walletId: wallet.id, generation: wallet.journalId)
    XCTAssertEqual(try cache.load(chain: 43114)?.balances.count, 1)
    XCTAssertEqual(try cache.load(chain: 43114)?.balances[owner.lowercased()], "10000000")
    try MainnetPortfolio.invalidateConfirmedFunding(store: store, sourceChainId: 43114, owner: owner)
    XCTAssertNil(try cache.load(chain: 43114)?.balances[owner.lowercased()])
    XCTAssertEqual(try cache.load(chain: 43114)?.invalidated, true)
    XCTAssertEqual(try cache.load(chain: 143)?.invalidated, false)
  }

  func testFailedSourceRetainsItsCacheWhileOtherChainsRefresh() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let initial = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 10_000_000),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 10_000_000) }, clock: { 100_000 })
    _ = try await initial.read(store: store)
    let changed = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 5_000_000),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 5_000_000, failed: $0 == 8453) },
      clock: { 131_000 })
    let snapshot = try await changed.read(store: store)
    let cash = snapshot["fundingCash"] as? [String: Any]
    XCTAssertEqual(cash?["observedAtoms"] as? String, "25000000")
    XCTAssertTrue(cash?["availableAtoms"] is NSNull)
    XCTAssertEqual(cash?["complete"] as? Bool, false)
    let base = (snapshot["fundingSources"] as! [[String: Any]])[1]
    XCTAssertEqual(base["observedAtoms"] as? String, "10000000")
    XCTAssertTrue(base["balanceAtoms"] is NSNull)
    XCTAssertEqual(base["stale"] as? Bool, true)
  }

  func testMultichainReceiversAreOwnedAssetsWithoutSwapHistoryOrFundingEligibility() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let allocated = try allocateSwapRecipientsN(registry: wallet.roleRegistry, count: 1)
    try store.persistRegistry(allocated.registry, expectedId: wallet.id)
    let owner = try deriveAccountAddressRange(
      entropy: wallet.entropy, start: allocated.indices[0], count: 1)[0]
    let portfolio = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: $0 == 143 ? 0 : 1_234_567) },
      clock: { 123 })
    let snapshot = try await portfolio.read(store: store)
    let assets = try XCTUnwrap(snapshot["ownedAssets"] as? [[String: Any]])
    let receivers = assets.filter { ($0["owner"] as? String)?.lowercased() == owner.lowercased() }
    XCTAssertEqual(receivers.compactMap { $0["chainId"] as? Int }, [8453, 42161, 43114])
    XCTAssertEqual(
      receivers.compactMap { $0["balanceAtoms"] as? String }, Array(repeating: "1234567", count: 3))
    XCTAssertEqual(
      receivers.compactMap { $0["token"] as? String }, try [8453, 42161, 43114].map(fundingUsdc))
    XCTAssertTrue((snapshot["history"] as? [[String: Any]])?.isEmpty == true)
    let funding = try XCTUnwrap(snapshot["fundingSources"] as? [[String: Any]])
    XCTAssertFalse(
      funding.contains {
        ($0["sourceChainId"] as? Int) != 143
          && ($0["owner"] as? String)?.lowercased() == owner.lowercased()
      })
    XCTAssertEqual(
      (snapshot["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "3703701")
  }

  func testCashoutInvalidatesOnlyCachedDestinationReceiversAndPrivateAsset() async throws {
    let store = try storage()
    let wallet = try record(verified: true)
    defer { wallet.close() }
    try store.create(wallet)
    let allocated = try allocateSwapRecipientsN(registry: wallet.roleRegistry, count: 1)
    try store.persistRegistry(allocated.registry, expectedId: wallet.id)
    let owner = try deriveAccountAddressRange(
      entropy: wallet.entropy, start: allocated.indices[0], count: 1)[0]
    let empty = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0) }, clock: { 100_000 })
    _ = try await empty.read(store: store)
    let cache = FundingPortfolioCache(
      store: store, walletId: wallet.id, generation: wallet.journalId)
    try cache.save(
      FundingNetworkSnapshot(balances: [:], checkedAt: 100_000, block: ConfidentialBalance.assetId),
      chain: 0)
    let funded = MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: {
        ChainPortfolioRPC(
          chain: $0, amount: 0, amountForOwner: { $0 == owner.lowercased() ? 1_000_000 : 0 })
      },
      clock: { 100_001 })
    let cached = try await funded.read(store: store)
    XCTAssertEqual((cached["ownedAssets"] as? [[String: Any]])?.count, 1)
    try MainnetPortfolio.invalidateCashout(store: store, record: wallet, destinationChainId: 8453)
    XCTAssertEqual(try cache.load(chain: 8453)?.invalidated, false)
    XCTAssertEqual(try cache.load(chain: 43114, receivers: true)?.invalidated, false)
    XCTAssertEqual(try cache.load(chain: 0)?.invalidated, true)
    let refreshed = try await funded.read(store: store)
    let assets = try XCTUnwrap(refreshed["ownedAssets"] as? [[String: Any]])
    let receiver = assets.filter { ($0["owner"] as? String)?.lowercased() == owner.lowercased() }
    XCTAssertEqual(receiver.count, 1)
    XCTAssertEqual(receiver.first?["chainId"] as? Int, 8453)
    XCTAssertEqual(receiver.first?["balanceAtoms"] as? String, "1000000")
    XCTAssertEqual((refreshed["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "0")
  }

  func testRestoredRegistryRediscoversReceiversWithoutRestoringCashoutHistory() async throws {
    let original = try record(verified: true)
    defer { original.close() }
    let prf = Data(repeating: 9, count: 32)
    let backup = try StoredBackupCodec.encrypt(original, prf: prf)
    let recovered = try StoredBackupCodec.decrypt(backup, prf: prf)
    defer { recovered.close() }
    let originalStore = try storage()
    try originalStore.create(original)
    let privateOwner = try deriveAccountAddresses(entropy: original.entropy)[2]
    let proposal = CashoutProposal(
      destinationChainId: 8453, operationId: "cash_before_restore", amountAtoms: "3000000",
      sources: [
        CashoutSource(
          kind: "swap", profileChainId: 0, cycleIndex: 0, address: privateOwner,
          amountAtoms: "3000000")
      ],
      recipientIndices: [4], weightsBps: [10000])
    let local = CashoutJournal(store: originalStore, record: original)
    _ = try local.create(
      CashoutPlan(
        proposal: proposal, children: [.init(source: 0, slot: 0, amountAtoms: "3000000")]))
    XCTAssertNotNil(try local.active())
    let addresses = try deriveAccountAddressRange(entropy: recovered.entropy, start: 3, count: 6)
    let byChain = [
      8453: addresses[1].lowercased(), 42161: addresses[3].lowercased(),
      43114: addresses[5].lowercased(),
    ]
    func observer(_ chain: Int) -> ChainPortfolioRPC {
      ChainPortfolioRPC(
        chain: chain, amount: 0, amountForOwner: { byChain[chain] == $0 ? 500_000 : 0 })
    }
    func observerForNetwork(_ network: NativeMainnetPortfolioRPC.Network) -> MainnetPortfolioRPC {
      switch network {
      case .monad: observer(143)
      case .base: observer(8453)
      case .arbitrum: observer(42161)
      case .avalanche: observer(43114)
      case .robinhood: observer(4663)
      case .ethereum: observer(1)
      }
    }
    let discovered = await StoredSwapReconciler.covering(
      entropy: recovered.entropy, backup: recovered.roleRegistry,
      rpc: observerForNetwork)
    XCTAssertEqual(try portfolioAccountIndices(registry: discovered).last, 8)
    let extendedBackup = try roleRegistryCovering(highestUsed: 20)
    let merged = await StoredSwapReconciler.covering(
      entropy: recovered.entropy, backup: extendedBackup, rpc: observerForNetwork)
    XCTAssertEqual(try portfolioAccountIndices(registry: merged).last, 20)
    let store = try storage()
    let wallet = try WalletRecord(
      id: recovered.id, credential: recovered.credential, entropy: recovered.entropy,
      roleRegistry: discovered)
    defer { wallet.close() }
    try store.restore(wallet)
    let restored = try store.load()
    defer { restored.close() }
    XCTAssertNotEqual(restored.journalId, original.journalId)
    XCTAssertTrue(try CashoutJournal(store: store, record: restored).all().isEmpty)
    let portfolio = try await MainnetPortfolio(
      rpc: observer(143), fundingRPC: observer, clock: { 123 }
    ).read(store: store)
    let assets = try XCTUnwrap(portfolio["ownedAssets"] as? [[String: Any]])
    XCTAssertEqual(assets.filter { $0["balanceAtoms"] as? String == "500000" }.count, 3)
    XCTAssertEqual((portfolio["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "0")
  }

  func testRestoreReservesUnknownReceiversUntilTheUnavailableFundingNetworkRecovers() async throws {
    let backup = try record(verified: true)
    defer { backup.close() }
    let fundedIndex: UInt32 = 12
    let funded = try XCTUnwrap(deriveAccountAddressRange(
      entropy: backup.entropy, start: fundedIndex, count: 1).first?.lowercased())
    let recovered = await StoredSwapReconciler.covering(
      entropy: backup.entropy, backup: backup.roleRegistry,
      rpc: { network in
        switch network {
        case .monad: ChainPortfolioRPC(chain: 143, amount: 0)
        case .base: ChainPortfolioRPC(chain: 8453, amount: 0, failed: true)
        case .arbitrum: ChainPortfolioRPC(chain: 42161, amount: 0)
        case .avalanche: ChainPortfolioRPC(chain: 43114, amount: 0)
        case .robinhood: ChainPortfolioRPC(chain: 4663, amount: 0)
        case .ethereum: ChainPortfolioRPC(chain: 1, amount: 0)
        }
      })
    let indices = try portfolioAccountIndices(registry: recovered)
    XCTAssertEqual(indices.last, 50)
    XCTAssertTrue(indices.contains(fundedIndex))
    let next = try allocateSwapRecipientsN(registry: recovered, count: 1)
    XCTAssertEqual(next.indices, [51])

    let wallet = try WalletRecord(
      id: backup.id, credential: backup.credential, entropy: backup.entropy,
      roleRegistry: recovered)
    defer { wallet.close() }
    let store = try storage()
    try store.restore(wallet)
    let snapshot = try await MainnetPortfolio(
      rpc: ChainPortfolioRPC(chain: 143, amount: 0),
      fundingRPC: { chain in
        ChainPortfolioRPC(
          chain: chain, amount: 0,
          amountForOwner: { chain == 8453 && $0 == funded ? 500_000 : 0 })
      }, clock: { 123 }).read(store: store)
    let assets = try XCTUnwrap(snapshot["ownedAssets"] as? [[String: Any]])
    let receiver = try XCTUnwrap(assets.first { ($0["owner"] as? String)?.lowercased() == funded })
    XCTAssertEqual(receiver["chainId"] as? Int, 8453)
    XCTAssertEqual(receiver["balanceAtoms"] as? String, "500000")
    XCTAssertEqual((snapshot["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "0")
  }

  func testInvalidationBypassesFreshCacheAndRetainsReservationObservation() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let initial = MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 10_000_000) }, clock: { 100_000 })
    _ = try await initial.read(store: store)
    let changed = MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 5_000_000) },
      reservedAtoms: { chain, _ in chain == 8453 ? "2000000" : "0" }, clock: { 100_001 })
    let cached = try await changed.read(store: store)
    XCTAssertEqual(
      (cached["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "40000000")
    try MainnetPortfolio.invalidate(store: store)
    let refreshed = try await changed.read(store: store)
    XCTAssertEqual(
      (refreshed["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "20000000")
    XCTAssertEqual(
      (refreshed["fundingCash"] as? [String: Any])?["availableAtoms"] as? String, "18000000")
  }

  func testFailedForcedRefreshCannotReviveFreshCachedFunds() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    _ = try await MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 10_000_000) }, clock: { 100_000 }
    ).read(store: store)
    let failed = MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0, failed: true) }, clock: { 100_001 })
    _ = try await failed.read(store: store, forceRefresh: true)
    let later = try await failed.read(store: store)
    XCTAssertEqual((later["fundingCash"] as? [String: Any])?["complete"] as? Bool, false)
    XCTAssertTrue((later["fundingCash"] as? [String: Any])?["availableAtoms"] is NSNull)
    XCTAssertEqual(
      (later["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "40000000")
  }

  func testConfirmedFundingCreditSuppressesOnlyItsPreCreditSourceWhenRPCFails() async throws {
    let store = try storage()
    let record = try record(verified: true)
    defer { record.close() }
    try store.create(record)
    let accounts = try await MainnetPortfolio.accounts(
      entropy: record.entropy, registry: record.roleRegistry)
    let owner = accounts.first { $0.accountIndex == 1 }!.address
    let initial = MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: {
        ChainPortfolioRPC(chain: $0, amount: $0 == 143 ? 10_000_000 : $0 == 8453 ? 25_000_000 : 0)
      }, clock: { 100_000 })
    _ = try await initial.read(store: store)
    try MainnetPortfolio.invalidateConfirmedFunding(store: store, sourceChainId: 143, owner: owner)
    let failed = MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: { ChainPortfolioRPC(chain: $0, amount: 0, failed: true) }, clock: { 100_001 })
    let snapshot = try await failed.read(store: store)
    let rows = snapshot["fundingSources"] as! [[String: Any]]
    let source = rows.first { $0["sourceChainId"] as? Int == 143 }!
    XCTAssertTrue(source["balanceAtoms"] is NSNull)
    XCTAssertTrue(source["observedAtoms"] is NSNull)
    XCTAssertEqual(
      rows.first { $0["sourceChainId"] as? Int == 8453 }?["observedAtoms"] as? String, "25000000")
    XCTAssertEqual(
      (snapshot["fundingCash"] as? [String: Any])?["observedAtoms"] as? String, "25000000")
    XCTAssertEqual((snapshot["fundingCash"] as? [String: Any])?["complete"] as? Bool, false)
    // A later canonical read may verify zero; failure above never manufactures one.
    let fresh = try await MainnetPortfolio(
      rpc: FakePortfolioRPC(),
      fundingRPC: {
        ChainPortfolioRPC(chain: $0, amount: $0 == 143 ? 0 : $0 == 8453 ? 25_000_000 : 0)
      }, clock: { 100_002 }
    ).read(store: store)
    XCTAssertEqual(
      (fresh["fundingSources"] as! [[String: Any]]).first { $0["sourceChainId"] as? Int == 143 }?[
        "balanceAtoms"] as? String, "0")
  }

  func testRPCValidatesBatchIdentityAndRestoresRequestOrder() async throws {
    let requests = [
      PortfolioRequest(method: "eth_chainId", params: []),
      PortfolioRequest(method: "eth_blockNumber", params: []),
    ]
    let good: [[String: Any]] = [
      ["jsonrpc": "2.0", "id": 2, "result": "0x123"],
      ["jsonrpc": "2.0", "id": 1, "result": "0x8f"],
    ]
    let transport = NativeMainnetPortfolioRPC(post: { _ in
      try JSONSerialization.data(withJSONObject: good)
    })
    let result = try await transport.calls(requests)
    XCTAssertEqual(result as? [String], ["0x8f", "0x123"])
    var variants = [[good[0]], [good[0], good[0]]]
    for (key, value) in [
      ("id", true as Any), ("id", "1"), ("id", 1.5), ("id", 3), ("jsonrpc", "1.0"),
      ("error", ["code": -1]), ("result", NSNull()),
    ] {
      var rows = good
      rows[1][key] = value
      variants.append(rows)
    }
    for rows in variants {
      let rpc = NativeMainnetPortfolioRPC(post: { _ in
        try JSONSerialization.data(withJSONObject: rows)
      })
      do {
        _ = try await rpc.calls(requests)
        XCTFail("invalid batch accepted")
      } catch {}
    }
    let timedOut = NativeMainnetPortfolioRPC(post: { _ in throw URLError(.timedOut) })
    do {
      _ = try await timedOut.calls(requests)
      XCTFail("timeout accepted")
    } catch { XCTAssertEqual((error as? URLError)?.code, .timedOut) }
  }

  func testObservationDeadlineCancelsSlowSourceWithoutChangingTransportPolicy() async throws {
    let rpc = BudgetedPortfolioRPC(
      upstream: FakePortfolioRPC(failure: "wait"), totalMilliseconds: 100, requestMilliseconds: 1)
    do {
      _ = try await rpc.calls([PortfolioRequest(method: "eth_chainId", params: [])])
      XCTFail("slow observation accepted")
    } catch { XCTAssertEqual((error as? URLError)?.code, .timedOut) }
  }
}

private struct ChainPortfolioRPC: MainnetPortfolioRPC {
  let chain: Int
  let amount: UInt64
  var failed = false
  var amountForOwner: ((String) -> UInt64)? = nil
  func calls(_ requests: [PortfolioRequest]) async throws -> [Any] {
    if failed { throw URLError(.notConnectedToInternet) }
    return try requests.map { request in
      switch request.method {
      case "eth_chainId": return "0x" + String(chain, radix: 16)
      case "eth_getBlockByNumber":
        return ["number": "0x123", "hash": "0x" + String(repeating: "a", count: 64)]
      case "eth_call":
        let expected: String
        switch chain {
        case 143: expected = "0x754704bc059f8c67012fed69bc8a327a5aafb603"
        case 8453: expected = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
        case 43114: expected = "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e"
        case 4663: expected = "0x5fc5360d0400a0fd4f2af552add042d716f1d168"
        default: expected = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
        }
        XCTAssertEqual((request.params[0] as? [String: String])?["to"], expected)
        let data = (request.params[0] as? [String: String])?["data"] ?? ""
        let owner = "0x" + data.suffix(40).lowercased()
        let value = String(amountForOwner?(owner) ?? amount, radix: 16)
        return "0x" + String(repeating: "0", count: 64 - value.count) + value
      default: throw WalletFailure.invalid
      }
    }
  }
}

private actor CountingPortfolioRPC: MainnetPortfolioRPC {
  var active = 0
  var maximum = 0
  var count = 0
  func counts() -> (Int, Int) { (maximum, count) }
  func calls(_ requests: [PortfolioRequest]) async throws -> [Any] {
    XCTAssertLessThanOrEqual(requests.count, 40)
    active += 1
    maximum = max(maximum, active)
    count += requests.filter { $0.method == "eth_call" }.count
    defer { active -= 1 }
    await Task.yield()
    return try await FakePortfolioRPC().calls(requests)
  }
}

private struct FakePortfolioRPC: MainnetPortfolioRPC {
  var failure = ""
  func calls(_ requests: [PortfolioRequest]) async throws -> [Any] {
    if failure == "wait" { try await Task.sleep(nanoseconds: 60_000_000_000) }
    if failure == "rpc" { throw URLError(.notConnectedToInternet) }
    return try requests.map { request in
      switch request.method {
      case "eth_chainId": return failure == "chain" ? "0x1" : "0x8f"
      case "eth_getBlockByNumber":
        let reorg = failure == "reorg" && request.params[0] as? String != "finalized"
        return ["number": "0x123", "hash": "0x" + String(repeating: reorg ? "b" : "a", count: 64)]
      case "eth_call":
        let selector = request.params[1] as! [String: Any]
        XCTAssertEqual(selector["blockHash"] as? String, "0x" + String(repeating: "a", count: 64))
        XCTAssertEqual(selector["requireCanonical"] as? Bool, true)
        XCTAssertEqual((request.params[0] as! [String: String])["to"], MainnetPortfolio.usdc)
        return failure == "balance" ? "0x7" : "0x" + String(repeating: "0", count: 63) + "7"
      default:
        XCTFail("Unexpected method \(request.method)")
        throw WalletFailure.invalid
      }
    }
  }
}
