import ExpoModulesCore
import UIKit

public final class GizuStoredSignerModule: Module {
  @MainActor private static var occupied = false
  @MainActor private var ceremony: WalletCeremony?
  @MainActor private var task: Task<Void, Never>?
  @MainActor private var discoveryWalletId: String?
  private static var supported: Bool { WalletBuildPolicy.isAvailable() }

  private func run(
    _ promise: Promise, operation: StaticString, timeout: UInt64 = 120_000_000_000,
    discoveryWalletId: String? = nil, syncActivity: WalletCatalogueWriter.ActivitySync? = nil,
    action: @escaping @MainActor (WalletCeremony) async throws -> Any
  ) {
    Task { @MainActor in
      let diagnostics = WalletDiagnostics(operation: operation)
      diagnostics.mark("presenter-check")
      guard Self.supported, #available(iOS 18.0, *),
        let presenter = self.appContext?.utilities?.currentViewController(),
        presenter.view.window != nil
      else {
        diagnostics.failed(WalletFailure.unavailable)
        promise.reject("UNAVAILABLE", "iOS wallet unavailable in this build.")
        return
      }

      diagnostics.mark("occupancy-check")
      guard !Self.occupied else {
        diagnostics.failed(WalletFailure.busy)
        promise.reject("BUSY", "A native wallet operation is already in progress.")
        return
      }

      Self.occupied = true
      self.discoveryWalletId = discoveryWalletId
      self.task = Task { @MainActor in
        var timeoutTask: Task<Void, Never>?
        var timedOut = false
        defer {
          diagnostics.mark("cleanup")
          timeoutTask?.cancel()
          self.ceremony?.close()
          self.ceremony = nil
          self.task = nil
          self.discoveryWalletId = nil
          Self.occupied = false
          diagnostics.event("released")
        }

        do {
          diagnostics.mark("storage-initialization")
          let scope = try WalletCeremony(
            presenter: presenter, diagnostics: diagnostics,
            window: timeout == 900_000_000_000 ? .swap : .wallet)
          self.ceremony = scope
          scope.cancelTask = { [weak self] in self?.task?.cancel() }
          timeoutTask = Task { @MainActor [weak scope] in
            do {
              try await Task.sleep(nanoseconds: timeout)
              timedOut = true
              diagnostics.event("timeout")
              scope?.cancel()
            } catch {}
          }

          try scope.checkAuthorization()
          // Staged history may contain outstanding spends in any journal. Only the
          // reviewed read paths are available until native reconciliation is complete.
          switch operation.description {
          case "getWalletState", "createWallet", "restoreWallet", "openWallet", "discoverWallets",
            "getMainnetPortfolio", "sweepSwapAssets", "getSwapDeposit", "getEarnIntent", "readEarnBalance":
            break
          default:
            try scope.store.requireReconciledCatalogue()
          }
          let result: Any
          if let syncActivity {
            result = try await WalletCatalogueWriter.trackingActivity(store: scope.store,
              remote: WalletCatalogueRemote(), mode: syncActivity, authority: scope.checkAuthorization) { try await action(scope) }
          } else {
            result = try await action(scope)
          }
          try scope.checkAuthorization()
          diagnostics.mark("resolve")
          promise.resolve(result)
        } catch EarnFlowFailure.unsupportedExecutor {
          diagnostics.failed(EarnFlowFailure.unsupportedExecutor)
          promise.reject("EARN_VAULT_EXECUTOR_UNAVAILABLE", "This iOS build has no qualified executor for this vault.")
        } catch WalletCatalogueWriter.ActivityFailure.syncPending {
          promise.reject("WALLET_ACTIVITY_SYNC_PENDING", "Activity was saved on this device. Check its status and retry sync in Account.")
        } catch SwapCatalogueFailure.syncRequired {
          diagnostics.failed(SwapCatalogueFailure.syncRequired)
          promise.reject("SWAP_CATALOGUE_SYNC_REQUIRED", "Check encrypted wallet sync in Account before resuming the saved Swap.")
        } catch WalletFailure.insufficientBalance {
          diagnostics.failed(WalletFailure.insufficientBalance)
          promise.reject(
            "INSUFFICIENT_BALANCE",
            "Not enough testnet MON for the transfer amount and maximum network fees.")
        } catch {
          diagnostics.failed(error)
          promise.reject(
            timedOut ? "WALLET_TIMEOUT" : WalletDiagnostics.bridgeCode(error),
            "Wallet operation stopped, expired or failed. Check wallet state and refresh transfer status before retrying. No existing wallet is replaced automatically."
          )
        }
      }
    }
  }
  @MainActor private func discoveryStatus(_ walletId: String, promise: Promise) {
    do {
      try require(Self.supported)
      let storage = WalletStorage(files: try ProtectedFiles())
      let record = try storage.load()
      defer { record.close() }
      try require(record.id == walletId && record.verified)
      let state = try WalletDiscoveryStore(storage: storage, record: record).load()
      var status = state.status(
        recoveryRequired: record.earnRecoveryRequired, running: discoveryWalletId == walletId,
        catalogueRevision: record.catalogueRevision)
      status["savedSwapPhase"] = try storage.recoveredSwapPhase(record)
      if WalletCatalogueWriter.eligible(record) {
        status["canSyncCatalogue"] = true
        let writer = WalletCatalogueWriter(store: storage, wallet: record, remote: WalletCatalogueRemote())
        status["revision"] = try writer.state().revision
      }
      promise.resolve(status)
    } catch {
      promise.reject("UNAVAILABLE", "Wallet discovery status is unavailable.")
    }
  }

  public func definition() -> ModuleDefinition {
    Name("GizuStoredSigner")
    AsyncFunction("getCapabilities") { (promise: Promise) in
      Task { @MainActor in
        let policies = Self.supported ? EarnFlowHost.qualifiedPolicies.map { policy -> [String:Any] in
          ["executionPolicyId":policy.policyId,"chainId":policy.chainId,"family":policy.family,"actions":policy.actions.sorted()]
        } : []
        promise.resolve([
        "contractVersion": 1, "available": Self.supported, "walletStorage": Self.supported,
        "walletDiscovery": Self.supported,
        "backup": Self.supported, "transfers": false, "swaps": Self.supported,
        "confidentialSaleProceeds": Self.supported,
        "fundingContractVersion": FundingCapabilities.contractVersion,
        "fundingChainIds": FundingCapabilities.chainIds,
        "fundingTransports": FundingCapabilities.transports,
        "earnWallets": Self.supported,
        "earnVaultExecution": Self.supported,
        "earnSponsoredExecution": false,
        "earnPrivatePayoutExecution": false,
        "earnEthereumLiquidityExecution": false,
        "earnDepositJourney": false,
        "earnVaultContractVersion": 3, "earnVaultPolicies": policies,
        "earnBalanceDeltaSettlement": false,
        "confidentialWithdrawals": Self.supported,
        "confidentialWithdrawalContractVersion": FundingCapabilities
          .confidentialWithdrawalContractVersion,
        ] as [String:Any])
      }
    }

    AsyncFunction("getWalletState") { (promise: Promise) in
      self.run(promise, operation: "getWalletState") { try $0.publicState() }
    }

    AsyncFunction("getWalletRecoveryStatus") { (walletId: String, promise: Promise) in
      Task { @MainActor in self.discoveryStatus(walletId, promise: promise) }
    }
    AsyncFunction("syncWalletRecovery") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "syncWalletRecovery") { try await $0.syncWalletCatalogue(walletId) }
    }
    AsyncFunction("discoverWallets") { (walletId: String, throughCycle: Int, promise: Promise) in
      self.run(promise, operation: "discoverWallets", discoveryWalletId: walletId) {
        try await $0.discoverWallets(walletId: walletId, throughCycle: throughCycle)
      }
    }
    AsyncFunction("cancelWalletDiscovery") { (walletId: String, promise: Promise) in
      Task { @MainActor in
        if self.discoveryWalletId == walletId {
          self.discoveryWalletId = nil
          self.ceremony?.cancel()
          self.task?.cancel()
        }
        self.discoveryStatus(walletId, promise: promise)
      }
    }

    AsyncFunction("getConfidentialWithdrawal") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "getConfidentialWithdrawal") { try $0.getCashout(walletId: walletId) }
    }
    AsyncFunction("prepareConfidentialWithdrawal") { (request: [String: Any], promise: Promise) in
      self.run(promise, operation: "prepareConfidentialWithdrawal", timeout: 900_000_000_000, syncActivity: .command) { try await $0.prepareCashout(request) }
    }
    AsyncFunction("executeConfidentialWithdrawal") { (request: [String: Any], promise: Promise) in
      self.run(promise, operation: "executeConfidentialWithdrawal", timeout: 900_000_000_000, syncActivity: .command) { try await $0.executeCashout(request) }
    }
    AsyncFunction("resumeConfidentialWithdrawal") { (request: [String: Any], promise: Promise) in
      self.run(promise, operation: "resumeConfidentialWithdrawal", timeout: 900_000_000_000, syncActivity: .command) { try await $0.executeCashout(request, resume: true) }
    }
    AsyncFunction("cancelConfidentialWithdrawal") { (request: [String: Any], promise: Promise) in
      self.run(promise, operation: "cancelConfidentialWithdrawal", syncActivity: .command) { try $0.cancelCashout(request) }
    }

    AsyncFunction("createWallet") { (promise: Promise) in
      self.run(promise, operation: "createWallet") { try await $0.create() }
    }

    AsyncFunction("openWallet") { (promise: Promise) in
      self.run(promise, operation: "openWallet") { try await $0.open() }
    }
    AsyncFunction("backupWallet") { (promise: Promise) in
      self.run(promise, operation: "backupWallet") { try await $0.backup() }
    }

    AsyncFunction("restoreWallet") { (promise: Promise) in
      self.run(promise, operation: "restoreWallet") { try await $0.restore() }
    }

    // Keep the contract named on both platforms. iOS cannot sign vault operations until
    // pinned chain state, durable raw-byte recovery and receipt semantics have parity.
    AsyncFunction("prepareEarnSourceQuote") { (_: String, _: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("prepareEarnReturnQuote") { (_: String, _: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("executeEarnSponsored") { (_: [String: Any], promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("listEarnSponsoredOperations") { (_: String, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("listEarnCycleOperations") { (_: String, _: Int, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("resumeEarnSponsoredOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("cancelEarnSponsoredOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }
    AsyncFunction("readEarnSponsoredSettlement") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native sponsored earn execution is unavailable on iOS in this build.")
    }

    AsyncFunction("executeEarnPrivatePayout") { (_: [String: Any], promise: Promise) in
      promise.reject("UNAVAILABLE", "Native private payout execution is unavailable on iOS in this build.")
    }
    AsyncFunction("listEarnPrivatePayoutOperations") { (_: String, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native private payout execution is unavailable on iOS in this build.")
    }
    AsyncFunction("resumeEarnPrivatePayoutOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native private payout execution is unavailable on iOS in this build.")
    }
    AsyncFunction("cancelEarnPrivatePayoutOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native private payout execution is unavailable on iOS in this build.")
    }
    AsyncFunction("readEarnPrivatePayoutSettlement") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native private payout execution is unavailable on iOS in this build.")
    }

    AsyncFunction("prepareEarnFusionQuote") { (_: [String: Any], promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("prepareEarnEthereumReturnQuote") { (_: String, _: String, _: String, _: Int, _: String, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("executeEarnEthereumLiquidity") { (_: [String: Any], promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("listEarnEthereumLiquidityOperations") { (_: String, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("resumeEarnEthereumLiquidityOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("cancelEarnEthereumLiquidityOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }
    AsyncFunction("cancelPendingEarnEthereumLiquidityOperation") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity cancellation is unavailable on iOS in this build.")
    }
    AsyncFunction("readEarnEthereumLiquiditySettlement") { (_: String, _: String, _: Int, promise: Promise) in
      promise.reject("UNAVAILABLE", "Native Ethereum liquidity is unavailable on iOS in this build.")
    }

    AsyncFunction("prepareEarnDepositV3") { (walletId: String, vault: [String: Any], budget: String, draftId: String?, promise: Promise) in
      self.run(promise, operation: "prepareEarnDepositV3", syncActivity: .command) {
        try await $0.prepareEarnDepositV3(walletId, ref: vault, budget: budget, draftId: draftId)
      }
    }
    AsyncFunction("findEarnDepositV3") { (walletId: String, vaultId: String, promise: Promise) in
      self.run(promise, operation: "findEarnDepositV3") { try $0.findEarnDepositV3(walletId, vaultId: vaultId) }
    }
    AsyncFunction("getEarnDepositStatus") { (walletId: String, id: String, promise: Promise) in
      self.run(promise, operation: "getEarnDepositStatus", syncActivity: .observation) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: nil, command: "status")
      }
    }
    AsyncFunction("confirmEarnDeposit") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "confirmEarnDeposit", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "confirm")
      }
    }
    AsyncFunction("resumeEarnDeposit") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "resumeEarnDeposit", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "resume")
      }
    }
    AsyncFunction("cancelEarnDeposit") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "cancelEarnDeposit", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "cancel")
      }
    }
    AsyncFunction("readVaultWithdrawalBalances") { (walletId: String, vault: [String: Any], promise: Promise) in
      self.run(promise, operation: "readVaultWithdrawalBalances") { try await $0.readVaultWithdrawalBalances(walletId, ref: vault) }
    }
    AsyncFunction("prepareVaultWithdrawalV3") { (walletId: String, request: [String: Any], promise: Promise) in
      self.run(promise, operation: "prepareVaultWithdrawalV3", syncActivity: .command) { try await $0.prepareVaultWithdrawalV3(walletId, request: request) }
    }
    AsyncFunction("findVaultWithdrawalV3") { (walletId: String, vaultId: String, promise: Promise) in
      self.run(promise, operation: "findVaultWithdrawalV3") { try $0.findVaultWithdrawalV3(walletId, vaultId: vaultId) }
    }
    AsyncFunction("confirmVaultWithdrawalV3") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "confirmVaultWithdrawalV3", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "confirm", withdrawal: true)
      }
    }
    AsyncFunction("statusVaultWithdrawalV3") { (walletId: String, id: String, promise: Promise) in
      self.run(promise, operation: "statusVaultWithdrawalV3", syncActivity: .observation) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: nil, command: "status", withdrawal: true)
      }
    }
    AsyncFunction("resumeVaultWithdrawalV3") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "resumeVaultWithdrawalV3", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "resume", withdrawal: true)
      }
    }
    AsyncFunction("cancelVaultWithdrawalV3") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "cancelVaultWithdrawalV3", syncActivity: .command) {
        try await $0.storedEarnDeposit(walletId, id: id, revision: revision, command: "cancel", withdrawal: true)
      }
    }
    AsyncFunction("executeEarnVault") { (request: [String: Any], promise: Promise) in
      self.run(promise, operation: "executeEarnVault", syncActivity: .command) { scope in
        guard let walletId = request["walletId"] as? String else { throw WalletFailure.invalid }
        return try await scope.earnVault(request, walletId: walletId)
      }
    }
    AsyncFunction("listEarnVaultOperations") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "listEarnVaultOperations", syncActivity: .observation) {
        try await $0.listEarnVaultOperations(walletId: walletId)
      }
    }
    AsyncFunction("resumeEarnVaultOperation") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "resumeEarnVaultOperation", syncActivity: .command) {
        try await $0.earnVault(nil, walletId: walletId, id: id, revision: revision)
      }
    }
    AsyncFunction("cancelEarnVaultOperation") { (walletId: String, id: String, revision: Int, promise: Promise) in
      self.run(promise, operation: "cancelEarnVaultOperation", syncActivity: .command) {
        try $0.cancelEarnVaultOperation(walletId: walletId, id: id, revision: revision)
      }
    }

    AsyncFunction("listEarnInvestmentPositions") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "listEarnInvestmentPositions") {
        try $0.investmentInventory(walletId: walletId)
      }
    }
    AsyncFunction("getEarnIntent") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "getEarnIntent") { try $0.earnIntent(walletId: walletId) }
    }
    AsyncFunction("readEarnBalance") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "readEarnBalance") { try await $0.readEarnBalance(walletId:walletId) }
    }
    AsyncFunction("returnRedeemedUSDC") { (walletId: String, redemption: String, action: String, promise: Promise) in
      self.run(promise, operation: "returnRedeemedUSDC", timeout: 240_000_000_000, syncActivity: .command) {
        try await $0.returnRedeemedAsset(walletId, redemption: redemption, action: action, native: false)
      }
    }
    AsyncFunction("returnRemainingETH") { (walletId: String, redemption: String, action: String, promise: Promise) in
      self.run(promise, operation: "returnRemainingETH", timeout: 240_000_000_000, syncActivity: .command) {
        try await $0.returnRedeemedAsset(walletId, redemption: redemption, action: action, native: true)
      }
    }
    AsyncFunction("earnGasFunding") { (walletId: String, intentId: String, action: String, promise: Promise) in
      self.run(promise, operation: "earnGasFunding", timeout: 240_000_000_000, syncActivity: .command) {
        try await $0.earnGasFunding(walletId:walletId,intentId:intentId,action:action)
      }
    }
    AsyncFunction("getPrivateEarnFunding") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "getPrivateEarnFunding") { try $0.savedPrivateFunding(walletId) }
    }
    AsyncFunction("advancePrivateEarnFunding") { (walletId: String, budget: String, id: String, slot: Int, promise: Promise) in
      self.run(promise, operation: "advancePrivateEarnFunding", syncActivity: .command) { try await $0.advancePrivateFunding(walletId,budget:budget,expectedId:id,slot:slot) }
    }
    // Ship the production funding entry point together with the Robinhood exit.
    #if DEBUG
    AsyncFunction("investRobinhood") { (walletId: String, id: String, slot: Int, promise: Promise) in
      self.run(promise, operation: "investRobinhood", syncActivity: .command) {
        try await $0.investRobinhood(walletId, planId:id, slot:slot)
      }
    }
    AsyncFunction("advanceRobinhoodFunding") { (walletId: String, id: String, slot: Int, promise: Promise) in
      self.run(promise, operation: "advanceRobinhoodFunding", syncActivity: .command) {
        try await $0.advanceRobinhoodFunding(walletId, planId:id, slot:slot)
      }
    }
    #endif
    AsyncFunction("getRobinhoodAllocation") { (walletId: String, promise: Promise) in
      self.run(promise, operation: "getRobinhoodAllocation") { try $0.savedRobinhoodAllocation(walletId) }
    }
    AsyncFunction("saveRobinhoodAllocation") { (walletId: String, planId: String, promise: Promise) in
      self.run(promise, operation: "saveRobinhoodAllocation", syncActivity: .command) {
        try await $0.saveRobinhoodAllocation(walletId, planId: planId)
      }
    }
    AsyncFunction("reviewRobinhoodDeposit") { (walletId: String, budget: String, promise: Promise) in
      self.run(promise, operation: "reviewRobinhoodDeposit") { try await $0.reviewPrivateEarnDeposit(walletId: walletId, budget: budget, robinhood: true) }
    }
    AsyncFunction("reviewPrivateEarnDeposit") { (walletId: String, budget: String, promise: Promise) in
      self.run(promise, operation: "reviewPrivateEarnDeposit") { try await $0.reviewPrivateEarnDeposit(walletId: walletId, budget: budget) }
    }
    AsyncFunction("prepareEarnIntent") { (walletId: String, profile: String, promise: Promise) in
      self.run(promise, operation: "prepareEarnIntent", syncActivity: .command) { try await $0.prepareEarnIntent(walletId: walletId, profile: profile) }
    }

    AsyncFunction("getSwapDeposit") { (promise: Promise) in
      self.run(promise, operation: "getSwapDeposit") { try $0.swapDeposit() }
    }
    AsyncFunction("getMainnetPortfolio") { (promise: Promise) in
      self.run(promise, operation: "getMainnetPortfolio") { scope in
        try await scope.mainnetPortfolio()
      }
    }
    // `chainId` names the chain the target trades on. JS omits it for Robinhood, so builds on
    // either side of the Base change stay compatible.
    AsyncFunction("startSwap") {
      (target: String, amountAtoms: String, gateway: String, chainId: Int?, promise: Promise) in
      self.run(promise, operation: "startSwap", timeout: 900_000_000_000) {
        try await $0.startSwap(
          target: target, amountAtoms: amountAtoms.isEmpty ? nil : amountAtoms, gateway: gateway,
          chainId: UInt64(clamping: chainId ?? 4663))
      }
    }
    AsyncFunction("sweepSwapAssets") { (chainId: Int, tokens: [String], promise: Promise) in
      self.run(promise, operation: "sweepSwapAssets", timeout: 60_000_000_000) { scope in
        guard let chain = SwapChain(rawValue: UInt64(clamping: chainId)) else { throw WalletFailure.invalid }
        return try await SwapAssetSweep(chain: chain, rpc: NativeMainnetPortfolioRPC(network: chain.network))
          .discover(store: scope.store, catalogue: tokens)
      }
    }
    AsyncFunction("getSwapHoldings") { (target: String, chainId: Int?, promise: Promise) in
      self.run(promise, operation: "getSwapHoldings") { scope in
        try await SwapHoldings.readAll(store: scope.store, target: target, chainId: UInt64(clamping: chainId ?? 4663))
      }
    }
    AsyncFunction("sellSwapHolding") { (id: String, gateway: String, promise: Promise) in
      self.run(promise, operation: "sellSwapHolding", timeout: 900_000_000_000) {
        try await $0.sellSwapHolding(id: id, gateway: gateway)
      }
    }
    AsyncFunction("startRecovery") {
      (target: String, gateway: String, chainId: Int?, promise: Promise) in
      self.run(promise, operation: "startRecovery", timeout: 900_000_000_000) {
        try await $0.startRecovery(target: target, gateway: gateway, chainId: UInt64(clamping: chainId ?? 4663))
      }
    }
    AsyncFunction("startPayout") {
      (target: String, gateway: String, chainId: Int?, promise: Promise) in
      self.run(promise, operation: "startPayout", timeout: 900_000_000_000) {
        try await $0.startPayout(target: target, gateway: gateway, chainId: UInt64(clamping: chainId ?? 4663))
      }
    }
    AsyncFunction("startSell") { (gateway: String, promise: Promise) in
      self.run(promise, operation: "startSell", timeout: 900_000_000_000) {
        try await $0.startSell(gateway: gateway)
      }
    }
    AsyncFunction("resumeSwap") { (gateway: String, promise: Promise) in
      self.run(promise, operation: "resumeSwap", timeout: 900_000_000_000) {
        try await $0.resumeSwap(gateway: gateway)
      }
    }
    AsyncFunction("getSwapStatus") { (gateway: String, promise: Promise) in
      self.run(promise, operation: "getSwapStatus") { try $0.swapStatus(gateway: gateway) }
    }
    AsyncFunction("cancelSwap") { (gateway: String, promise: Promise) in
      self.run(promise, operation: "cancelSwap") { try await $0.cancelSwap(gateway: gateway) }
    }
    Function("lock") {
      Task { @MainActor in
        WalletCeremony.revokePrivateReads()
        self.task?.cancel()
        self.ceremony?.cancel()
      }
    }

    OnDestroy {
      Task { @MainActor in
        WalletCeremony.revokePrivateReads()
        self.task?.cancel()
        self.ceremony?.cancel()
      }
    }
  }
}
