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
import { registerEarlyAccessRoutes } from "./http/routes/early-access.routes.ts";
import { registerAdminEarlyAccessRoutes } from "./http/routes/admin-early-access.routes.ts";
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
  let earnVaultRegistry: EarnVaultRegistry;
  try {
    earnVaultRegistry = await EarnVaultRegistry.load(
      secret.EARN_REGISTRY_MANIFEST_JSON, secret.EARN_REGISTRY_SIGNER_ADDRESS, secret.EARN_CHAIN_IDS,
      undefined, "0", { revisionStore: new PgEarnRegistryRevisions(pgPool), executionPolicies: [] },
    );
  } catch {
    app.log.error({ code: "EARN_V3_ADMISSION_DISABLED" }, "Optional Earn v3 registry unavailable");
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
  const earlyAccess = new PgEarlyAccess(pgPool);
  registerEarlyAccessRoutes(app, earlyAccess, secret.NODE_ENV === "local");
  if (secret.ADMIN_TOKEN)
    registerAdminEarlyAccessRoutes(app, earlyAccess, secret.ADMIN_TOKEN);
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
  const auroraFeeQualification = secret.EARN_AURORA_FEE_QUALIFICATION_JSON
    ? parseAuroraFeeQualification(secret.EARN_AURORA_FEE_QUALIFICATION_JSON)
    : observedAuroraFeeQualification;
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
  registerEarnSettlementRoutes(
    app,
    new ConfidentialSettlement(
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
    ),
    new MinimumReturnVerifier({
      key: secret.AURORA_API_KEY,
      recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
      store: new PgMinimumReturnStore(pgPool),
      origin: new MinimumReturnOriginReceipts({
        ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
        robinhoodRpcUrl:
          secret.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
      }),
    }),
  );
  const nativeGateway = new NativeEarnGateway({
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
  registerEarnPreviewRoutes(
    app,
    new RobinhoodDepositPreviewPlanner(hoodConfig),
    new EarnPayoutPreviewGateway({
      auroraApiKey: secret.AURORA_API_KEY,
      auroraFeeQualification: auroraFeeQualification,
    }),
  );
  registerEarnPlanningRoutes(
    app,
    new EthereumDepositPlanner(ethereumPlannerConfig),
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
  registerEarnFusionRoutes(
    app,
    new FusionNativeGateway({
      coordination,
      recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
      apiKey: secret.ONEINCH_API_KEY,
      rpcUrl: ethereumPlannerConfig.rpcUrl,
    }),
  );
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
    coordination,
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    auroraApiKey: secret.AURORA_API_KEY,
    ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
    robinhoodRpcUrl: secret.ROBINHOOD_RPC_URL,
    auroraFeeQualification,
  });
  const privatePayoutGateway = new PrivatePayoutGateway({
    coordination,
    recoveryKey: secret.EARN_GATEWAY_RECOVERY_KEY,
    auroraApiKey: secret.AURORA_API_KEY,
    auroraFeeQualification: auroraFeeQualification,
    ethereumRpcUrl: ethereumPlannerConfig.rpcUrl,
    robinhoodRpcUrl:
      secret.ROBINHOOD_RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com",
  });
  registerConfidentialPrivateFundingRoutes(app, privateFundingGateway);
  registerEarnPayoutRoutes(
    app,
    privatePayoutGateway,
    new EarnPayoutGroupGateway({
      coordination,
      privateGateway: privateFundingGateway,
      fundedGateway: privatePayoutGateway,
    }),
  );
  const chains = resolveCatalogChains(secret);
  const vaults = resolveCatalogVaults(secret, chains);
  const namespace = `catalog:v4:${createHash("sha256")
    .update(JSON.stringify({ chains, vaults, morpho: secret.MORPHO_API_URL }))
    .digest("hex")}`;
  const opportunities = new ConfiguredOpportunities(
    chains,
    vaults,
    new MorphoVaults(secret.MORPHO_API_URL),
  );
  const cache = new PgCache(pgPool);
  registerOpportunityRoutes(
    app,
    new OpportunitiesController(
      new ListOpportunitiesUseCase(opportunities, cache, namespace),
      new GetOpportunityUseCase(opportunities, cache, namespace),
      new GetOpportunityTvlRecordsUseCase(opportunities, cache, namespace),
    ),
    chains,
  );
  app.setErrorHandler(mapRequestError);

  const purgeExpiredCache = new PurgeExpiredCacheUseCase(cache);
  const purgeTimer = setInterval(() => {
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
    await pgPool.end();
  });

  return app;
}
