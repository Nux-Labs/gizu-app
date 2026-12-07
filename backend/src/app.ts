import { requireVaultFeeRoute } from "./adapters/earn/fee-policy.ts";
import {
  descriptorProviderAsset,
  providerAsset,
} from "./adapters/earn/vault-provider-assets.ts";
import { loadVaultExecutors } from "./adapters/earn/vault-release-executors.ts";
import { loadProviderAssets } from "./adapters/earn/vault-provider-assets.ts";
import { registerVaultSublegSettlement } from "./http/routes/earn-vault-subleg.routes.ts";
import { loadGasAssets } from "./adapters/earn/vault-gas-asset.ts";
import { loadBaseSponsorPins } from "./adapters/earn/vault-sponsored-transport.ts";
import {
  createBaseVaultPaymaster,
  createRobinhoodPaymaster,
} from "./adapters/earn/robinhood-paymaster.ts";
import { PgVaultReturnArchive } from "./adapters/postgres/pg-vault-return-archive.ts";
import { createPublicClient } from "viem";
import { registerEarnVaultRoutes } from "./http/routes/earn-vaults.routes.ts";
import { VaultProviderPlanner } from "./adapters/earn/vault-provider-planner.ts";
import { EarnVaultSettlement } from "./adapters/earn/vault-settlement.ts";
import { ViemVaultReader } from "./adapters/earn/vault-adapter.ts";
import { MorphoVaultAdapter } from "./adapters/earn/morpho.ts";
import { Erc4626VaultAdapter } from "./adapters/earn/erc4626.ts";
import { earnExecutionChain } from "./adapters/earn/execution-policy.ts";
import { evmReadTransport } from "./adapters/evm/read-transport.ts";
import { EarnPayoutGroupGateway } from "./adapters/earn/earn-payout-group.ts";
import {
  ConfidentialCashoutGateway,
  ConfidentialPrivateFundingGateway,
} from "./adapters/earn/confidential-cashout.ts";
import {
  registerConfidentialCashoutRoutes,
  registerConfidentialPrivateFundingRoutes,
} from "./http/routes/confidential-cashout.routes.ts";
import {
  PgRecoveryUploadAdmission,
  recoveryAdmissionDefaults,
} from "./adapters/postgres/pg-recovery-upload-admission.ts";
import { PgWalletRecovery } from "./adapters/postgres/pg-wallet-recovery.ts";
import { PgMinimumReturnStore } from "./adapters/postgres/pg-minimum-return.ts";
import { MinimumReturnVerifier } from "./adapters/aurora/minimum-return.ts";
import { MinimumReturnOriginReceipts } from "./adapters/evm/minimum-return-origin.ts";
import { PgOperationCoordination } from "./adapters/postgres/pg-operation-coordination.ts";
import { OperationCoordinator } from "./adapters/earn/operation-coordinator.ts";
import { registerWalletRecoveryRoutes } from "./http/routes/wallet-recovery.routes.ts";
import {
  privateHttpOptions,
  registerPrivateHttp,
} from "./http/private-http.ts";
import { observedAuroraFeeQualification } from "./adapters/earn/fee-policy.ts";
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions,
} from "fastify";
import { createHash } from "node:crypto";
import {
  resolveCatalogChains,
  resolveCatalogVaults,
} from "./domain/catalog.ts";
import { ConfiguredOpportunities } from "./adapters/catalog/configured-opportunities.ts";
import { MorphoVaults } from "./adapters/catalog/morpho-vaults.ts";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "@fastify/type-provider-zod";
import { AuroraIntents } from "./adapters/aurora/aurora-intents.ts";
import { diagnosticAuroraFetch } from "./adapters/aurora/diagnostics.ts";
import {
  BASE_CHAIN_ID,
  BASE_FUSION,
  OneInchFusion,
  ROBINHOOD_CHAIN_ID,
} from "./adapters/oneinch/fusion.ts";
import { OneInchTokenCatalog } from "./adapters/oneinch/token-catalog.ts";
import { StockTokenDetails } from "./adapters/oneinch/token-details.ts";
import { PimlicoMonadFunding } from "./adapters/pimlico/monad-funding.ts";
import {
  fundingChain,
  type FundingChainId,
  type PimlicoFundingChainId,
} from "./adapters/pimlico/funding-chains.ts";
import { BiconomySourceFunding } from "./adapters/biconomy/source-funding.ts";
import { registerFundingRoutes } from "./http/routes/funding.routes.ts";
import { registerSwapRoutes } from "./http/routes/swap.routes.ts";
import { registerTokenRoutes } from "./http/routes/tokens.routes.ts";
import { ConfidentialBalance } from "./adapters/aurora/confidential-balance.ts";
import { EarnPreflight } from "./adapters/evm/earn-preflight.ts";
import { registerEarnRoutes } from "./http/routes/earn.routes.ts";
import { registerEarnPlanningRoutes } from "./http/routes/earn-planning.routes.ts";
import { registerEarnPreviewRoutes } from "./http/routes/earn-preview.routes.ts";
import { RobinhoodDepositPreviewPlanner } from "./adapters/earn/robinhood-deposit-preview.ts";
import { registerVaultIndicativeRoutes } from "./http/routes/earn-vault-preview.routes.ts";
import { VaultIndicativePreview } from "./adapters/earn/vault-indicative-preview.ts";
import { EarnPayoutPreviewGateway } from "./adapters/earn/payout-preview.ts";
import { EthereumDepositPlanner } from "./adapters/earn/ethereum-deposit-planner.ts";
import { MonadFundingPlanner } from "./adapters/pimlico/source-funding.ts";
import { EthereumWithdrawalPlanner } from "./adapters/earn/ethereum-withdrawal-planner.ts";
import { RobinhoodDepositPlanner } from "./adapters/earn/robinhood-deposit-planner.ts";
import { ConfidentialSettlement } from "./adapters/aurora/settlement.ts";
import { registerEarnSettlementRoutes } from "./http/routes/earn-settlement.routes.ts";
import {
  NativeEarnGateway,
  parseAuroraFeeQualification,
} from "./adapters/earn/native-gateway.ts";
import { registerEarnNativeRoutes } from "./http/routes/earn-native.routes.ts";
import { FusionNativeGateway } from "./adapters/earn/fusion-native.ts";
import { registerEarnFusionRoutes } from "./http/routes/earn-fusion.routes.ts";
import { PrivatePayoutGateway } from "./adapters/earn/private-payout.ts";
import {
  RobinhoodWithdrawalPlanner,
  RobinhoodReturnPlanner,
} from "./adapters/earn/robinhood-exit-planner.ts";
import { EthereumReturnPlanner } from "./adapters/earn/ethereum-return-planner.ts";
import { registerEarnReturnRoutes } from "./http/routes/earn-return.routes.ts";
import { EarnExitSnapshot } from "./adapters/earn/exit-snapshot.ts";
import { registerEarnExitRoutes } from "./http/routes/earn-exit.routes.ts";
import { registerEarnPayoutRoutes } from "./http/routes/earn-payout.routes.ts";
import { PgCache } from "./adapters/postgres/pg-cache.ts";
import { PgEarlyAccess } from "./adapters/postgres/pg-early-access.ts";
import { PgTelegramSignupExports } from "./adapters/postgres/pg-telegram-signup-exports.ts";
import { Api as TelegramApi } from "grammy";
import { registerTelegramWebhook } from "./http/routes/telegram-webhook.routes.ts";
import { startTelegramSignupExports } from "./usecase/early-access/dispatch-telegram-exports.ts";
import { createSignupNotificationSenders } from "./adapters/notifications/signup-notification-senders.ts";
import { startSignupNotificationDispatcher } from "./usecase/early-access/dispatch-notifications.ts";
import { registerEarlyAccessRoutes } from "./http/routes/early-access.routes.ts";
import { PgDatabaseProbe } from "./adapters/postgres/pg-database-probe.ts";
import { createPgPool } from "./adapters/postgres/pg-pool.ts";
import type { ApiEnv } from "./env.schema.ts";
import { EarnVaultRegistry } from "./domain/earn-vaults.ts";
import { registerEarnCapabilitiesRoutes } from "./http/routes/earn-capabilities.routes.ts";
import { PgEarnRegistryRevisions } from "./adapters/postgres/pg-earn-registry.ts";
import { HealthController } from "./http/controllers/health.controller.ts";
import { OpportunitiesController } from "./http/controllers/opportunities.controller.ts";
import { mapRequestError } from "./http/map-request-error.ts";
import { registerHealthRoutes } from "./http/routes/health.routes.ts";
import { registerOpportunityRoutes } from "./http/routes/opportunities.routes.ts";
import { PurgeExpiredCacheUseCase } from "./usecase/cache/purge-expired-cache.usecase.ts";
import { CheckDatabaseHealthUseCase } from "./usecase/health/check-database-health.usecase.ts";
import { GetOpportunityTvlRecordsUseCase } from "./usecase/opportunities/get-opportunity-tvl-records.usecase.ts";
import { GetOpportunityUseCase } from "./usecase/opportunities/get-opportunity.usecase.ts";
import { ListOpportunitiesUseCase } from "./usecase/opportunities/list-opportunities.usecase.ts";

const CACHE_PURGE_INTERVAL_MS = 5 * 60 * 1000;

export async function buildApp(secret: ApiEnv): Promise<FastifyInstance> {
  let loggerOptions: FastifyServerOptions["logger"] = {
    level: "info",
  };
  if (secret.NODE_ENV === "local") {
    loggerOptions = {
      level: "info",
      transport: { target: "pino-pretty" },
    };
  }
  if (secret.NODE_ENV === "test") {
    loggerOptions = false;
  }

  const app = Fastify({
    ...privateHttpOptions,
    logger: loggerOptions,
    // Render terminates public traffic at a reverse proxy.
    trustProxy: (_address, hop) => secret.NODE_ENV === "production" && hop < 1,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerPrivateHttp(app);
  const pgPool = createPgPool(secret.DATABASE_URL);
  const auroraFeeQualification = secret.EARN_AURORA_FEE_QUALIFICATION_JSON
    ? parseAuroraFeeQualification(secret.EARN_AURORA_FEE_QUALIFICATION_JSON)
    : observedAuroraFeeQualification;
  let providerAssets = loadProviderAssets(),
    vaultGasAssets = loadGasAssets(),
    executors = loadVaultExecutors();
  try {
    providerAssets = loadProviderAssets(secret.EARN_V3_PROVIDER_ASSETS_JSON);
    vaultGasAssets = loadGasAssets(secret.EARN_V3_GAS_ASSETS_JSON);
    executors = loadVaultExecutors(
      secret.EARN_V3_EXECUTION_CONFIG_JSON,
      providerAssets,
    );
  } catch {
    app.log.error(
      { code: "EARN_V3_EXECUTOR_CONFIG_INVALID" },
      "Optional Earn v3 executors disabled",
    );
  }

  function depositQualified(
    d: import("./domain/earn-vaults.ts").VaultDescriptorV1,
  ) {
    try {
      if (
        !executors.admits(d) ||
        !secret.EARN_GATEWAY_RECOVERY_KEY ||
        !secret.AURORA_API_KEY
      )
        return false;
      const asset = descriptorProviderAsset(d, providerAssets),
        gas = vaultGasAssets.find((r) => r.chainId === d.chainId);
      requireVaultFeeRoute(auroraFeeQualification, asset.payoutFeeRoute);
      requireVaultFeeRoute(auroraFeeQualification, asset.returnFeeRoute);
      if (gas) requireVaultFeeRoute(auroraFeeQualification, gas.feeRoute);
      if (d.chainId === 8453)
        return (
          !!secret.PIMLICO_API_KEY &&
          !!loadBaseSponsorPins(secret.EARN_V3_BASE_SPONSOR_PINS_JSON) &&
          ((asset.symbol === "USDC" &&
            asset.token.toLowerCase() ===
              providerAsset(8453).token.toLowerCase()) ||
            gas?.address.toLowerCase() ===
              providerAsset(8453).token.toLowerCase())
        );
      if (d.chainId === 1)
        return (
          ((asset.token.toLowerCase() ===
            providerAsset(1).token.toLowerCase() ||
            gas?.address.toLowerCase() ===
              providerAsset(1).token.toLowerCase()) &&
            !!secret.ONEINCH_API_KEY) ||
          gas?.kind === "native"
        );
      return gas?.kind === "native";
    } catch {
      return false;
    }
  }
  let earnVaultRegistry: EarnVaultRegistry;
  try {
    earnVaultRegistry = await EarnVaultRegistry.load(
      secret.EARN_REGISTRY_MANIFEST_JSON,
      secret.EARN_REGISTRY_SIGNER_ADDRESS,
      secret.EARN_CHAIN_IDS,
      undefined,
      "0",
      {
        revisionStore: new PgEarnRegistryRevisions(pgPool),
        executionPolicies: executors.policies,
        executableDescriptor: depositQualified,
      },
    );
  } catch {
    app.log.error(
      { code: "EARN_V3_ADMISSION_DISABLED" },
      "Optional Earn v3 registry unavailable",
    );
    earnVaultRegistry = await EarnVaultRegistry.load();
  }
  registerEarnCapabilitiesRoutes(app, earnVaultRegistry);
  const coordinationStore = new PgOperationCoordination(pgPool);
  const coordination = new OperationCoordinator(
    coordinationStore,
    secret.EARN_GATEWAY_RECOVERY_KEY,
  );
  const recoveryAdmission = new PgRecoveryUploadAdmission(
    pgPool,
    secret.EARN_GATEWAY_RECOVERY_KEY,
    {
      callsPerMinute:
        secret.RECOVERY_UPLOAD_CALLS_PER_MINUTE ??
        recoveryAdmissionDefaults.callsPerMinute,
      bytesPerMinute:
        secret.RECOVERY_UPLOAD_BYTES_PER_MINUTE ??
        recoveryAdmissionDefaults.bytesPerMinute,
      bytesPerDay:
        secret.RECOVERY_UPLOAD_BYTES_PER_DAY ??
        recoveryAdmissionDefaults.bytesPerDay,
      maxClients:
        secret.RECOVERY_UPLOAD_MAX_CLIENTS ??
        recoveryAdmissionDefaults.maxClients,
    },
  );
  registerWalletRecoveryRoutes(
    app,
    new PgWalletRecovery(pgPool, {
      ...(secret.RECOVERY_STORAGE_MAX_BYTES === undefined
        ? {}
        : { globalMaxCiphertextBytes: secret.RECOVERY_STORAGE_MAX_BYTES }),
      ...(secret.RECOVERY_STORAGE_MAX_OBJECTS === undefined
        ? {}
        : { globalMaxObjects: secret.RECOVERY_STORAGE_MAX_OBJECTS }),
    }),
    recoveryAdmission,
  );
  const healthController = new HealthController(
    new CheckDatabaseHealthUseCase(new PgDatabaseProbe(pgPool)),
  );

  registerHealthRoutes(app, healthController);
  const signupSenders = createSignupNotificationSenders(secret);
  const signupChannels = (["email", "telegram"] as const).filter((channel) => signupSenders[channel]);
  const earlyAccess = new PgEarlyAccess(pgPool, signupChannels);
  let stopSignupNotifications: (() => Promise<void>) | undefined;
  if (signupChannels.length) {
    app.addHook("onReady", async () => {
      stopSignupNotifications = startSignupNotificationDispatcher(earlyAccess, signupSenders, app.log);
    });
  }
  registerEarlyAccessRoutes(app, earlyAccess, secret.NODE_ENV === "local");
  let signupExports: PgTelegramSignupExports | undefined;
  let stopTelegramExports: (() => Promise<void>) | undefined;
  if (secret.TELEGRAM_BOT_TOKEN && secret.TELEGRAM_WEBHOOK_SECRET && secret.TELEGRAM_BOT_USERNAME
    && secret.TELEGRAM_CHAT_ID && secret.TELEGRAM_SIGNUP_OPERATOR_IDS) {
    const store = new PgTelegramSignupExports(pgPool);
    signupExports = store;
    const config = {
      secret: secret.TELEGRAM_WEBHOOK_SECRET,
      groupId: secret.TELEGRAM_CHAT_ID,
      botUsername: secret.TELEGRAM_BOT_USERNAME,
      operatorIds: new Set(secret.TELEGRAM_SIGNUP_OPERATOR_IDS.split(",").map((id) => id.trim())),
    };
    const telegram = new TelegramApi(secret.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 5 });
    registerTelegramWebhook(app, store, config, (groupId, text) => telegram.sendMessage(groupId, text));
    app.addHook("onReady", async () => {
      stopTelegramExports = startTelegramSignupExports(store, telegram, config, app.log);
    });
  }
  registerTokenRoutes(
    app,
    new OneInchTokenCatalog(secret.ONEINCH_API_KEY),
    new StockTokenDetails(secret.ONEINCH_API_KEY),
  );
  const fundingGateways = Object.fromEntries(
    ([143, 8453, 42161] as const).map((id) => {
      const rpc =
        id === 8453
          ? secret.BASE_RPC_URL
          : id === 42161
            ? secret.ARBITRUM_RPC_URL
            : undefined;
      return [
        id,
        {
          funding: new PimlicoMonadFunding(
            secret.PIMLICO_API_KEY,
            rpc ?? fundingChain(id).rpcUrl,
            Date.now,
            id,
          ),
          planner: new MonadFundingPlanner(
            secret.PIMLICO_API_KEY,
            rpc ?? fundingChain(id).rpcUrl,
            Date.now,
            id,
          ),
        },
      ];
    }),
  ) as Record<
    PimlicoFundingChainId,
    { funding: PimlicoMonadFunding; planner: MonadFundingPlanner }
  >;
  const avalancheFunding = new BiconomySourceFunding({
    apiKey: secret.BICONOMY_API_KEY,
    rpcUrl: secret.AVALANCHE_RPC_URL,
    coordination,
  });
  const admittedFundingChainIds = registerFundingRoutes(
    app,
    { ...fundingGateways, 43114: avalancheFunding },
    secret.FUNDING_CHAIN_IDS,
    auroraFeeQualification,
  );
  registerSwapRoutes(app, {
    aurora: new AuroraIntents(
      secret.AURORA_API_KEY,
      diagnosticAuroraFetch((event) =>
        app.log.info(event, "swap provider request"),
      ),
    ),
    funding: fundingGateways[143].funding,
    fusion: {
      [ROBINHOOD_CHAIN_ID]: new OneInchFusion(secret.ONEINCH_API_KEY),
      [BASE_CHAIN_ID]: new OneInchFusion(
        secret.ONEINCH_API_KEY,
        fetch,
        secret.BASE_RPC_URL,
        undefined,
        BASE_FUSION,
      ),
    },
  });
  registerEarnRoutes(
    app,
    new EarnPreflight(),
    new ConfidentialBalance(secret.AURORA_API_KEY, fetch, Date.now, (event) =>
      app.log.info(
        {
          event: event.event,
          code: "EARN_PRIVATE_BALANCE_UNAVAILABLE",
          status: event.httpStatus,
        },
        "earn private balance read failed",
      ),
    ),
  );
  const ethereumPlannerConfig = {
    rpcUrl: secret.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
    oneInchApiKey: secret.ONEINCH_API_KEY,
    anvilPath: secret.EARN_ANVIL_PATH,
  };
  const confidentialSettlement = new ConfidentialSettlement(
    secret.AURORA_API_KEY,
    fetch,
    Date.now,
    secret.EARN_GATEWAY_RECOVERY_KEY,
    (event) =>
      app.log.info(
        event.event === "earn.settlement-history"
          ? {
              event: event.event,
              stage: event.stage,
              httpStatus: event.httpStatus,
              reason: event.reason,
            }
          : { event: event.event, code: "EARN_SETTLEMENT_OBSERVATION" },
        "earn settlement check",
      ),
    avalancheFunding,
  );
  const minimumReturn = new MinimumReturnVerifier({
    providerAssets,
    key: secret.AURORA_API_KEY,
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    store: new PgMinimumReturnStore(pgPool),
    origin: new MinimumReturnOriginReceipts({
      providerAssets,
      rpcOverrides: {
        8453: secret.BASE_RPC_URL,
        42161: secret.ARBITRUM_RPC_URL,
        43114: secret.AVALANCHE_RPC_URL,
      },
      ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
      robinhoodRpcUrl:
        secret.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    }),
  });
  registerEarnSettlementRoutes(app, confidentialSettlement, minimumReturn);
  const returnArchive = new PgVaultReturnArchive(pgPool);
  const vaultSettlement = new EarnVaultSettlement(
    secret.EARN_GATEWAY_RECOVERY_KEY,
    secret.EARN_REGISTRY_SIGNER_ADDRESS,
    earnVaultRegistry,
    minimumReturn,
    returnArchive,
  );
  const rpcOverrides: Record<number, string | undefined> = {
    1: secret.ETHEREUM_RPC_URL,
    4663: secret.ROBINHOOD_RPC_URL,
    8453: secret.BASE_RPC_URL,
    42161: secret.ARBITRUM_RPC_URL,
    43114: secret.AVALANCHE_RPC_URL,
  };
  const nativeGateway = new NativeEarnGateway({
    providerAssets,
    coordination,
    auroraHistoryQualified: secret.EARN_AURORA_HISTORY_QUALIFIED === "true",
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    pimlicoApiKey: secret.PIMLICO_API_KEY,
    auroraApiKey: secret.AURORA_API_KEY,
    auroraFeeQualification: auroraFeeQualification,
  });
  const hoodConfig = {
    rpcUrl:
      secret.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    pimlicoApiKey: secret.PIMLICO_API_KEY,
    anvilPath: secret.EARN_ANVIL_PATH,
    auroraApiKey: secret.AURORA_API_KEY,
  };
  const ethereumDeposit = new EthereumDepositPlanner(ethereumPlannerConfig);
  registerEarnPreviewRoutes(
    app,
    new RobinhoodDepositPreviewPlanner(hoodConfig),
    new EarnPayoutPreviewGateway({
      auroraApiKey: secret.AURORA_API_KEY,
      auroraFeeQualification: auroraFeeQualification,
    }),
    ethereumDeposit,
  );
  registerEarnPlanningRoutes(
    app,
    ethereumDeposit,
    fundingGateways[143].planner,
    new EthereumWithdrawalPlanner(ethereumPlannerConfig),
    new RobinhoodDepositPlanner(hoodConfig),
    new RobinhoodWithdrawalPlanner(
      hoodConfig,
      undefined,
      Date.now,
      nativeGateway,
    ),
    new RobinhoodReturnPlanner(hoodConfig, nativeGateway),
  );
  registerEarnNativeRoutes(app, nativeGateway, secret.FUNDING_CHAIN_IDS);
  registerEarnReturnRoutes(
    app,
    new EthereumReturnPlanner(ethereumPlannerConfig, {
      quote: (r) => nativeGateway.returnQuote(r),
    }),
  );
  const fusionGateway = new FusionNativeGateway({
    coordination,
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    apiKey: secret.ONEINCH_API_KEY,
    rpcUrl: ethereumPlannerConfig.rpcUrl,
  });
  registerEarnFusionRoutes(app, fusionGateway);
  registerEarnExitRoutes(
    app,
    new EarnExitSnapshot({
      ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
      robinhoodRpcUrl: secret.ROBINHOOD_RPC_URL,
      auroraApiKey: secret.AURORA_API_KEY,
    }),
  );
  registerConfidentialCashoutRoutes(
    app,
    new ConfidentialCashoutGateway({
      fundingChainIds: admittedFundingChainIds,
      baseRpcUrl: secret.BASE_RPC_URL,
      arbitrumRpcUrl: secret.ARBITRUM_RPC_URL,
      avalancheRpcUrl: secret.AVALANCHE_RPC_URL,
      coordination,
      recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
      auroraApiKey: secret.AURORA_API_KEY,
    }),
  );

  const privateFundingGateway = new ConfidentialPrivateFundingGateway({
    providerAssets,
    gasAssets: vaultGasAssets,
    baseRpcUrl: secret.BASE_RPC_URL,
    arbitrumRpcUrl: secret.ARBITRUM_RPC_URL,
    avalancheRpcUrl: secret.AVALANCHE_RPC_URL,
    coordination,
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    auroraApiKey: secret.AURORA_API_KEY,
    ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
    robinhoodRpcUrl: secret.ROBINHOOD_RPC_URL,
    auroraFeeQualification,
  });
  const privatePayoutGateway = new PrivatePayoutGateway(
    {
      coordination,
      vaultRpcUrls: rpcOverrides,
      providerAssets,
      gasAssets: vaultGasAssets,
      recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
      auroraApiKey: secret.AURORA_API_KEY,
      auroraFeeQualification: auroraFeeQualification,
      ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
      robinhoodRpcUrl:
        secret.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
    },
    { settlement: confidentialSettlement },
  );
  const vaultClient = (chainId: number) => {
    const chain = earnExecutionChain(chainId);
    return createPublicClient({
      chain,
      transport: evmReadTransport(
        rpcOverrides[chainId] ?? chain.rpcUrls.default.http[0]!,
      ),
    });
  };
  const vaultProviders = new VaultProviderPlanner(
    secret.EARN_GATEWAY_RECOVERY_KEY,
    {
      fusion: fusionGateway,
      payout: privatePayoutGateway,
      privateFunding: privateFundingGateway,
      gateway: nativeGateway,
      client: vaultClient,
      providerAssets,
      gasAssets: vaultGasAssets,
      baseSponsorPins: loadBaseSponsorPins(
        secret.EARN_V3_BASE_SPONSOR_PINS_JSON,
      ),
      async baseVaultSponsor(owner, calls, maximum) {
        const pm = await createBaseVaultPaymaster(
          vaultClient(8453),
          owner,
          secret.PIMLICO_API_KEY ?? "",
          maximum,
        );
        return pm.prepare(calls, await pm.market());
      },
      async sponsorPreview(owner, calls) {
        const pm = await createRobinhoodPaymaster(
          vaultClient(4663),
          owner,
          secret.PIMLICO_API_KEY ?? "",
        );
        return pm.prepare(calls, await pm.market());
      },
      settlement: vaultSettlement,
      archive: returnArchive,
      registryJson: () => secret.EARN_REGISTRY_MANIFEST_JSON,
    },
  );
  const payoutGroups = new EarnPayoutGroupGateway({
    coordination,
    privateGateway: privateFundingGateway,
    fundedGateway: privatePayoutGateway,
  });
  registerVaultSublegSettlement(app, {
    privateGateway: privateFundingGateway,
    fundedGateway: privatePayoutGateway,
    coordination,
    gasAssets: vaultGasAssets,
    client: vaultClient,
    async resolve(ref, sealed) {
      if (sealed) {
        if (!secret.EARN_REGISTRY_SIGNER_ADDRESS)
          throw Error("Historical signer unavailable");
        return (
          await earnVaultRegistry.resolveSealedVault(
            sealed,
            secret.EARN_REGISTRY_SIGNER_ADDRESS,
            ref,
          )
        ).descriptor;
      }
      await earnVaultRegistry.refreshAdmission();
      return earnVaultRegistry.resolveVault(ref, "withdraw");
    },
  });
  registerVaultIndicativeRoutes(
    app,
    new VaultIndicativePreview(
      secret.AURORA_API_KEY,
      auroraFeeQualification,
      fetch,
      Date.now,
      vaultGasAssets,
      providerAssets,
    ),
    async (ref, payout, sealed) => {
      if (sealed) {
        if (payout || !secret.EARN_REGISTRY_SIGNER_ADDRESS)
          throw Error("Invalid historical preview");
        const saved = await earnVaultRegistry.resolveSealedVault(
          sealed,
          secret.EARN_REGISTRY_SIGNER_ADDRESS,
          ref,
        );
        if (!saved.policy.actions.includes("private-return"))
          throw Error("Unqualified return");
        return saved.descriptor;
      }
      await earnVaultRegistry.refreshAdmission();
      const descriptor = earnVaultRegistry.resolveVault(
        ref,
        payout ? "new-deposit" : "withdraw",
      );
      const action = payout ? "private-payout" : "private-return";
      if (
        !earnVaultRegistry
          .capabilities()
          .registry?.body.executionPolicies.some(
            (p) =>
              p.executionPolicyId === descriptor.executionPolicyId &&
              p.actions.includes(action),
          )
      )
        throw Error("Missing signed preview policy");
      return descriptor;
    },
  );
  registerEarnVaultRoutes(app, {
    async sourceQuote({ quote, ...scope }, descriptor, preview, client) {
      if (!secret.FUNDING_CHAIN_IDS.includes(quote.sourceChainId))
        throw Error("Funding source disabled");
      return nativeGateway.vaultSourceQuote(
        descriptor,
        JSON.stringify(scope),
        quote,
        preview,
        client,
      );
    },
    sponsoredVaultAction: (input) => vaultProviders.sponsoredVaultAction(input),
    async resolve(ref, action, sealedRegistryJson, sponsoredAction) {
      const descriptor = await earnVaultRegistry.resolveAction(ref, action, {
        sealedRegistryJson,
        pinnedSigner: secret.EARN_REGISTRY_SIGNER_ADDRESS,
        sponsoredAction,
      });
      for (const required of new Set([action, sponsoredAction]))
        if (required && required !== "read")
          await executors.verify(
            descriptor,
            vaultClient(descriptor.chainId),
            required,
          );
      return descriptor;
    },
    read(descriptor) {
      const reader = new ViemVaultReader(vaultClient(descriptor.chainId));
      return descriptor.family === "erc4626"
        ? new Erc4626VaultAdapter(reader)
        : new MorphoVaultAdapter(reader);
    },
    execution: (descriptor, action) =>
      executors.executor(descriptor, action, vaultClient(descriptor.chainId)),
    providerPlanner: vaultProviders,
    sealGasCalls: (input, plan) => vaultProviders.sealGasCalls(input, plan),
    sealExit: (input, plan) => vaultProviders.sealExit(input, plan),
    settle: (input) => vaultSettlement.read(input),
    payoutSettlement: (input, descriptor) =>
      payoutGroups.vaultStatus(
        input.proof,
        input.vault,
        descriptor.chainId,
        descriptor.asset.assetId,
      ),
  });
  registerConfidentialPrivateFundingRoutes(app, privateFundingGateway);
  registerEarnPayoutRoutes(app, privatePayoutGateway, payoutGroups);
  const chains = resolveCatalogChains(secret);
  const vaults = resolveCatalogVaults(
    secret,
    chains,
    earnVaultRegistry
      .capabilities()
      .entries.map(({ descriptor }) => descriptor.chainId),
  );
  const namespace = `catalog:v4:${createHash("sha256")
    .update(JSON.stringify({ chains, vaults, morpho: secret.MORPHO_API_URL }))
    .digest("hex")}`;
  const opportunities = new ConfiguredOpportunities(
    chains,
    vaults,
    new MorphoVaults(secret.MORPHO_API_URL),
    earnVaultRegistry,
  );
  const cache = new PgCache(pgPool);
  // Only public metrics may outlive changing signed admission.
  const catalogCache = secret.EARN_REGISTRY_MANIFEST_JSON ? undefined : cache;
  registerOpportunityRoutes(
    app,
    new OpportunitiesController(
      new ListOpportunitiesUseCase(opportunities, catalogCache, namespace),
      new GetOpportunityUseCase(opportunities, catalogCache, namespace),
      new GetOpportunityTvlRecordsUseCase(opportunities, cache, namespace),
    ),
    () => opportunities.catalogChains(),
  );
  app.setErrorHandler(mapRequestError);

  const purgeExpiredCache = new PurgeExpiredCacheUseCase(cache);
  const purgeTimer = setInterval(() => {
    void signupExports?.purgeFinished().catch(() =>
      app.log.error({ code: "TELEGRAM_SIGNUP_EXPORT_PURGE_FAILED" }, "signup export cleanup failed"),
    );
    void recoveryAdmission
      .purgeExpired()
      .catch(() =>
        app.log.error(
          { code: "RECOVERY_ADMISSION_PURGE_FAILED" },
          "recovery admission purge failed",
        ),
      );
    void coordinationStore
      .purgeExpired()
      .catch(() =>
        app.log.error(
          { code: "EARN_COORDINATION_PURGE_FAILED" },
          "coordination purge failed",
        ),
      );
    void purgeExpiredCache
      .execute()
      .then((deleted) => {
        if (deleted > 0) {
          app.log.info({ deleted }, "purged expired cache rows");
        }
      })
      .catch(() => {
        app.log.error({ code: "CACHE_PURGE_FAILED" }, "cache purge failed");
      });
  }, CACHE_PURGE_INTERVAL_MS);
  purgeTimer.unref();

  app.addHook("onClose", async () => {
    clearInterval(purgeTimer);
    await Promise.all([stopSignupNotifications?.(), stopTelegramExports?.()]);
    await pgPool.end();
  });

  return app;
}
