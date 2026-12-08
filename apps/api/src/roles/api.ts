// SPDX-License-Identifier: BUSL-1.1
/**
 * API role: fastify server hosting the GraphQL endpoint at /api/graphql.
 *
 * Trimmed from the full apps/api service — the metrics route, erp document
 * routes, messaging/whatsapp webhooks, realtime dirty
 * worker, and entity-event fanout wiring are intentionally absent.
 */
import { API_BUILD_IDENTITY } from "../config/build-identity.js";
import rateLimit from "@fastify/rate-limit";
import { registerEntityOperationAvailability } from "../operations/entity/availability.js";
import {
  assertRequiredExecutionPolicyOwners,
  readRequiredExecutionPolicyModules,
  registerOperationExecutionPolicies,
} from "../operations/execution-policy.js";
import {
  registerOperationalRoutes,
  type OperationalRoutesOptions,
} from "@openshapeforge/observability/fastify";
import {
  sanitizeError,
  type ReadinessCheck,
  type Registry,
  type SanitizedErrorReport,
} from "@openshapeforge/observability";
import type { GraphqlCorsPolicy } from "@openshapeforge/observability/yoga";
import Fastify from "fastify";
import { readApiLimits } from "../config/limits.js";
import { readGraphqlCorsPolicy } from "../config/graphql-cors.js";
import { looksLikeApiKey, parseApiKey } from "../auth/api-key/format.js";
import { resolveApiKey, withApiKeyLookup } from "../auth/api-key/store.js";
import { assertKeyUsableHere, keyRequestContext } from "../auth/api-key/restrictions.js";
import { toHttpError } from "../rest/http-error.js";
import { CLIENT_ADDRESS_HEADER, REQUEST_TARGET_HEADER, requestTarget } from "../auth/api-key/restrictions.js";
import { registerApiKeyCors } from "../rest/api-key-cors.js";
import {
  ORGANIZATION_ADDRESS_HEADER,
  organizationAddressOf,
  rewriteShortAddress,
} from "../mcp/organization-resource.js";
import { assertProductionEnv } from "../config/production-guard.js";
import { readRlsBypassSecret } from "../db/rls-bypass.js";
import {
  assertRuntimeDatabaseRole,
  createDatabaseRuntime,
  type DatabaseRuntime,
} from "../db/connection.js";
import {
  createGraphqlYoga,
  type PersistedOperationManifest,
} from "../graphql/yoga.js";
import { headersFromFastify } from "../http/headers.js";
import { registerInboundRoutes } from "../http/inbound-routes.js";
import { useRawJsonBody } from "../http/raw-json-body.js";
import { createInboundAdmission } from "../modules/inbound-admission.js";
import { createInboundAdmissionStore } from "../modules/inbound-store.js";
import { keyringFromEnv } from "../platform/secrets.js";
import { registerGeneratedRestRoutes } from "../rest/generated-rest-routes.js";
import { registerEntityChangeStream } from "../rest/entity-change-stream.js";
import { registerEditLeaseRestRoutes } from "../rest/edit-lease-routes.js";
import { registerConnectorRestRoutes } from "../connectors/rest-routes.js";
import { registerConnectorOAuthRoutes } from "../connectors/oauth-routes.js";
import { readConnectorRuntimeConfig } from "../connectors/runtime-config.js";
import { createControlRuntime } from "../control/runtime.js";
import { CONTROL_PLUGIN } from "../control/operations.js";
import { registerControlMcpServer } from "../mcp/control-mcp-server.js";
import { activeArtifactServices, registerArtifactRestRoutes } from "../artifacts/rest-routes.js";
import {
  registerGeneratedMcpServer,
} from "../mcp/generated-mcp-server.js";
import {
  createRuntimeDeclarativeServiceExecutor,
  createRuntimeHostOperationExecutor,
} from "../mcp/runtime-executors.js";
import {
  registerAuthorizationServerMetadataAliases,
  registerProtectedResourceMetadata,
} from "../mcp/protected-resource-metadata.js";
import { registerApiKeyRestRoutes } from "../auth/api-key/rest-routes.js";
import { readApiKeyProvisioningConfig } from "../auth/api-key/runtime-config.js";
import { resolveSessionContext } from "../auth/identity.js";
import type { TrustedSessionContext } from "../auth/trusted-context.js";
import {
  assertSingleModuleEgressOwner,
  closeRuntimeModules,
  initRuntimeModules,
  loadRuntimeModules,
  type ModuleRegistry,
} from "../modules/registry.js";
import type { ModuleRuntimeContext } from "../modules/contract.js";
import { missingEgressOwnerDiagnostic } from "../modules/egress.js";
import type { InitializedMaintenanceOwner } from "../modules/maintenance.js";
import { ModulePlatformRuntime } from "../modules/platform.js";
import { generatedRuntimeFieldSchemas } from "../modules/field-schemas.js";
import { moduleRealtimeAuthorizer } from "../modules/realtime-resources.js";
import { composeJobHandlers } from "../jobs/handlers.js";
import { createJobsRuntimeModule } from "../jobs/module.js";
import {
  classifyRequest,
  createRateLimitMetrics,
  createRedisRateLimitStore,
  type RateLimitMetrics,
} from "./rate-limit.js";
import { limitKey, limitPolicyFromEnv, tierOfKey } from "./rate-limit-subject.js";
import { getBearerVerifier } from "../auth/bearer-verifier.js";
import { RATE_LIMITED_CODE } from "../operations/durable-worker-http.js";
import {
  API_READINESS_ERROR_CODES,
  createApiReadinessChecks,
  enforceGeneratedSchemaFreshness,
} from "./api-readiness.js";
import {
  bindOperationHandlers,
  operationModulesConfigured,
  runtimeStaticOperationRegistrations,
} from "../operations/composition.js";
import {
  entityPluginOperationContracts,
  listOperationContracts,
  type OperationContract,
} from "../operations/runtime.js";
import {
  registerRuntimeOperationRestRoutes,
  registerOperationRestRoutes,
} from "../rest/operation-routes.js";
import {
  createEntityPluginExecutor,
  registerEntityPluginExecutor,
  verifiedSession,
} from "../operations/entity/plugin-executor.js";
import {
  registerEntityOperationOverrides,
  runtimeOperationOverrides,
} from "../operations/entity/operation-overrides.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Limiter decision counters, per tier. Read by tests and diagnostics. */
    rateLimitMetrics: RateLimitMetrics;
  }
}

/**
 * Health and readiness probes must never be throttled: Kubernetes treats any
 * non-2xx readiness response as a failed pod. Metrics stays rate limited and
 * additionally requires a signed internal context below.
 */
const RATE_LIMIT_EXEMPT_PATHS = new Set([
  "/api/health",
  "/api/ready",
]);

function isRateLimitExempt(url: string): boolean {
  const queryStart = url.indexOf("?");
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  return RATE_LIMIT_EXEMPT_PATHS.has(path);
}

function bodyFromFastify(method: string, body: unknown): BodyInit | undefined {
  if (method === "GET" || method === "HEAD" || body === undefined) {
    return undefined;
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    const copy = new Uint8Array(body);
    return new Blob([
      copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
    ]);
  }
  return JSON.stringify(body);
}

export function createApiApp(options: {
  cors: GraphqlCorsPolicy;
  databaseUrl?: string;
  /**
   * Runtime modules resolved by the caller. Kept a parameter rather than
   * loaded here because resolution is async and this factory is sync — and
   * tests that only need the core surface should not have to resolve
   * anything. `startApiRole` does the loading for the real process.
   */
  modules?: ModuleRegistry;
  metricsRegistry?: Registry;
  reportUnexpectedError?: (report: SanitizedErrorReport) => void;
  /** Controlled host override used to prove rolling manifest compatibility. */
  persistedOperations?: PersistedOperationManifest;
  /** Focused route tests may replace external dependencies with controlled checks. */
  readinessChecks?: readonly ReadinessCheck[];
  /** Override only for controlled tests that need immediate readiness transitions. */
  readinessCacheMs?: number;
  /** Capture the real structured logger in focused privacy regressions. */
  logStream?: { write(message: string): void };
  /** Controlled operation catalog override for startup invariant tests. */
  operationContracts?: readonly OperationContract[];
  /**
   * The modules this host requires as execution policy owners. Defaults to
   * the server configuration
   * ({@link readRequiredExecutionPolicyModules}); a parameter so a boot
   * invariant test does not have to mutate the process environment.
   */
  requiredExecutionPolicyModules?: readonly string[];
}) {
  if (process.env.OPENSHAPEFORGE_ROUTE_ALIASES !== undefined) {
    throw new Error(
      "OPENSHAPEFORGE_ROUTE_ALIASES is no longer supported. Use the canonical " +
        "/api/health, /api/ready, /api/metrics, and compiled API routes directly.",
    );
  }
  const modules: ModuleRegistry = options.modules ?? {
    loaded: [],
    failures: [],
  };
  const operationContracts = options.operationContracts ?? listOperationContracts();
  const requiredPolicyOwners = options.requiredExecutionPolicyModules ??
    readRequiredExecutionPolicyModules();
  const limits = readApiLimits();
  const trustProxy = limits.trustProxy;

  // Default level stays "info"; LOG_LEVEL=debug surfaces the drift "ok" line.
  // trustProxy lets Fastify derive the real client IP from X-Forwarded-For (the
  // rate-limit key) behind the ingress; requestTimeout bounds the whole request
  // so a slow/hung request cannot pin a worker (issue #130).
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      // Pino's defaults include pid and hostname; both are unnecessary and a
      // developer hostname may itself contain a person's name.
      base: { service: "openshapeforge-api" },
      // URLs can contain GraphQL documents, OAuth codes, or entity IDs, while
      // addresses and user agents are unnecessary high-cardinality identifiers.
      serializers: {
        req: (request) => ({ method: request.method }),
        res: (reply) => ({ statusCode: reply.statusCode }),
        err: (error) => ({
          ...sanitizeError(error, "http.error"),
          type: "Error",
          message: "Redacted error.",
          stack: "",
        }),
      },
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
    // Express the configured hop count through Fastify's supported trust function.
    // The socket is hop zero; addresses beyond that count stay untrusted.
    trustProxy: typeof trustProxy === "number"
      ? (_address, hop) => hop < trustProxy
      : trustProxy,
    requestTimeout: limits.requestTimeoutMs,
    // Browser handoff tokens (`/api/entity-configuration/<token>`,
    // mcp/handoff-store.ts) are `<tenant>.<handoff>.<secret>` — 117
    // characters — and the router's default of 100 answered them with 414
    // before the route ever ran (found live). Generous but bounded.
    routerOptions: { maxParamLength: 512 },
    // Short addresses: `https://app.example.test/acme/...`.
    //
    // One organization, one prefix, every surface underneath it —
    // `/<alias>` and `/<alias>/mcp` are the MCP resource, `/<alias>/api/...`
    // is REST and `/<alias>/graphql` is GraphQL. They are rewritten onto the
    // routes this server already has rather than registered a second time, so
    // there is exactly one handler per surface and no pair of routes that can
    // drift apart. What a client is TOLD the resource is called is the short
    // form and comes from `organizationMcpPath` (mcp/organization-resource.ts);
    // this is the inverse of that function, and the only place that knows both
    // spellings.
    //
    // Platform administration rides along: `/admin/mcp` is the operator MCP
    // resource `/api/control/mcp`.
    //
    // A first segment that is one of the server's own names, or not a
    // well-formed alias, is left alone — see RESERVED_ROOT_SEGMENTS.
    rewriteUrl: (request) => rewriteShortAddress(request.url) ?? request.url ?? "/",
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-software-version", API_BUILD_IDENTITY.version);
    return payload;
  });

  // The alias a short address named, for the session resolver (see
  // ORGANIZATION_ADDRESS_HEADER). Set from the ORIGINAL URL on every request
  // and deleted otherwise, so the header is the server's and never the
  // client's.
  app.addHook("onRequest", async (request) => {
    const alias = organizationAddressOf(request.originalUrl);
    if (alias) request.headers[ORGANIZATION_ADDRESS_HEADER] = alias;
    else delete request.headers[ORGANIZATION_ADDRESS_HEADER];
    // The client address as derived through the trusted proxy hops above, for
    // an API key's network allowlist (auth/api-key/restrictions.ts). Always
    // overwritten, so whatever a client sent under this name is discarded.
    if (request.ip) request.headers[CLIENT_ADDRESS_HEADER] = request.ip;
    else delete request.headers[CLIENT_ADDRESS_HEADER];
    // The routed request, for a browser key's endpoint allowlist: the path
    // after the short-address rewrite, never a value the client chose.
    request.headers[REQUEST_TARGET_HEADER] = requestTarget(request.method, request.url ?? "/");
  });

  // Browser API keys: the generic REST preflight and the per-key response
  // header (rest/api-key-cors.ts). GraphQL keeps its own policy.
  registerApiKeyCors(app);

  // Request-rate boundary, before GraphQL/REST execution — that ordering is
  // what protects the authentication path itself, so the tier is decided from
  // what a request can prove locally (see classifyRequest). Health probes are
  // exempt.
  const rateLimitMetrics = createRateLimitMetrics();
  const contextSecret =
    process.env.OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET?.trim() || undefined;
  const sharedStore = limits.rateLimitRedisUrl
    ? createRedisRateLimitStore(
        limits.rateLimitRedisUrl,
        rateLimitMetrics,
        (error) =>
          app.log.error(
            { err: error },
            "Rate-limit store unavailable; request not counted.",
          ),
      )
    : undefined;

  if (sharedStore) {
    app.log.info(
      "Rate limiting uses a shared store: one budget across all replicas.",
    );
  } else {
    app.log.warn(
      "Rate limiting uses an in-memory store: the budget is enforced PER INSTANCE. " +
        "Set API_RATE_LIMIT_REDIS_URL for an exact cross-replica limit.",
    );
  }

  const limitPolicy = limitPolicyFromEnv(() => getBearerVerifier(false, true));
  void app.register(rateLimit, {
    // Per-request budget, so a trusted service-to-service caller does not
    // compete with anonymous traffic for one allowance.
    // The key carries its tier, so the budget follows what the key generator
    // proved (trusted context, verified bearer subject, or IP) — #886.
    max: (_request, key) => limits.rateLimitTiers[tierOfKey(key)],
    keyGenerator: (request) => limitKey(request, contextSecret, limitPolicy),
    timeWindow: limits.rateLimitWindowMs,
    allowList: (request) => isRateLimitExempt(request.url),
    ...(sharedStore ? { store: sharedStore.Store as never } : {}),
    // A store outage must not become an API outage: the request proceeds
    // uncounted, and createRedisRateLimitStore records it in storeErrors.
    skipOnError: true,
    onExceeding: (_request, key) => {
      rateLimitMetrics.allowed[tierOfKey(key)] += 1;
    },
    onExceeded: (_request, key) => {
      rateLimitMetrics.throttled[tierOfKey(key)] += 1;
    },
    // 429 with Retry-After (added by the plugin); body carries no limiter internals.
    errorResponseBuilder: () => ({
      statusCode: 429,
      // Names the limiter, so a caller can tell this refusal (answered before
      // any handler ran) from an Operation's own 429 (durable-worker-http.ts).
      code: RATE_LIMITED_CODE,
      error: "Too Many Requests",
      message: "Rate limit exceeded. Please retry later.",
    }),
  });

  app.decorate("rateLimitMetrics", rateLimitMetrics);

  // Exact request bytes for every route: GraphQL forwards them to Yoga, and an
  // inbound provider delivery's HMAC covers them (http/raw-json-body.ts).
  useRawJsonBody(app);
  let databaseRuntime: DatabaseRuntime | undefined;

  if (options.databaseUrl) {
    databaseRuntime = createDatabaseRuntime({
      databaseUrl: options.databaseUrl,
    });

    const runtime = databaseRuntime;
    const databaseUrl = options.databaseUrl;
    app.addHook("onReady", async () => {
      // Runs after the module plugin below has initialised, so the seeds an
      // empty-database bootstrap applies are the ones this process loaded.
      await enforceGeneratedSchemaFreshness(app.log, runtime.db, {
        databaseUrl,
        moduleSeeds: initialisedModules.flatMap((module) => module.seeds ?? []),
        maintenanceModules: initialisedModules,
        ...(maintenanceRuntime ? { maintenanceRuntime } : {}),
      });
    });
  } else {
    app.log.warn("DATABASE_URL is not set; GraphQL runs without a database.");
  }

  const dbOptions = databaseRuntime ? { db: databaseRuntime.db } : {};

  // Public and custom handlers can run without resolving a tenant session.
  // Apply the credential's REST boundary before dispatch to those handlers too.
  app.addHook("preHandler", (request, reply, done) => {
    const credential = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const parsed = credential && looksLikeApiKey(credential) ? parseApiKey(credential) : undefined;
    const db = dbOptions.db;
    if (!parsed || !db) return done();
    void resolveApiKey(db, parsed.lookupId, parsed.secret).then(result => {
      if (result.ok && result.key.restrictions.scopedProfile) {
        try {
          assertKeyUsableHere(result.key.restrictions, keyRequestContext(headersFromFastify(request.headers)), "integration");
        } catch (error) {
          const failure = toHttpError(error);
          void reply.code(failure.status).send(failure.body);
          return;
        }
      }
      withApiKeyLookup({ db, lookupId: parsed.lookupId, secret: parsed.secret, result }, done);
    }, done);
  });

  // Modules are initialised, and the schema built from the survivors, inside
  // the async registration below rather than here: `init` needs the database
  // this function has only just created, and a module that fails to initialise
  // must not contribute a surface. `createApiApp` stays synchronous because its
  // callers — tests included — should not have to await a server they are only
  // constructing.
  let ready: { yoga: ReturnType<typeof createGraphqlYoga> } | null = null;
  let initialisedModules: ModuleRegistry["loaded"] = [];
  let maintenanceRuntime: InitializedMaintenanceOwner | undefined;
  const databaseToClose = databaseRuntime;

  app.addHook("onClose", async () => {
    const failures: unknown[] = [];
    for (const close of [
      () => closeRuntimeModules(initialisedModules),
      ...(sharedStore ? [() => sharedStore.close()] : []),
      ...(databaseToClose ? [() => databaseToClose.close()] : []),
    ]) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "One or more API resources failed to close.");
    }
  });

  // Register the routes inside a child plugin so they load AFTER the rate-limit
  // plugin above. @fastify/rate-limit attaches its per-route guard through an
  // onRoute hook that only sees routes registered once it has loaded; routes
  // added directly on `app` (which happens synchronously, before the deferred
  // plugin loads) would silently escape the limiter.
  void app.register(async (routes) => {
    // Every API entry point, in every environment: refuse before a module can
    // read or write through a pool that bypasses tenant and record policies.
    if (databaseRuntime) await assertRuntimeDatabaseRole(databaseRuntime.db);
    const modulePlatform = databaseRuntime
      ? new ModulePlatformRuntime(databaseRuntime.db)
      : undefined;
    // Fixed generated validation belongs to startup, before the API is ready,
    // rather than to the first person's stored-field/form operation.
    generatedRuntimeFieldSchemas.object([]);
    const moduleContext: ModuleRuntimeContext = {
      ...dbOptions,
      ...(modulePlatform ? { platform: modulePlatform.services } : {}),
    };
    const initialised = await initRuntimeModules(modules, moduleContext);
    initialisedModules = initialised.loaded;
    // Before any surface is assembled: a module the host requires as an
    // execution policy owner and that is not here — for any reason, including
    // one that left no object to recognise — must stop this process from
    // serving, whatever else loaded. Checked even without a database, where
    // the registry below cannot be bound at all.
    assertRequiredExecutionPolicyOwners({
      loaded: initialised.loaded,
      failures: initialised.failures,
      required: requiredPolicyOwners,
    });
    if (modulePlatform) {
      maintenanceRuntime = { platform: modulePlatform.services, modules: initialised.loaded };
    }
    // A job kind two modules both register is refused here, at API boot, and
    // not only in the worker: the worker may not be running, and the API is
    // what would enqueue jobs into a queue nothing can drain unambiguously.
    composeJobHandlers([createJobsRuntimeModule({ modules: () => initialised.loaded }), ...initialised.loaded]);
    // The control plane the `osf-control` Operations run against: its
    // configuration, Keycloak clients and the loaded module that administers
    // a catalog. Assembled after init so a module that failed to initialise
    // cannot supply the catalog, and set on the one context every transport
    // reads at request time.
    moduleContext.control = createControlRuntime({
      modules: initialised.loaded,
      operations: operationContracts.filter((operation) => operation.plugin === CONTROL_PLUGIN),
      log: (error) => app.log.error({ err: error }, "Control operation failed."),
    });
    modulePlatform?.registerArtifactStorage(initialised.loaded);
    modulePlatform?.registerOperationProviders(initialised.loaded);
    // Operation overrides take generated record-scoped update/delete calls on
    // every interface that reaches the canonical entity runtime. Their code
    // runs under the caller's live module session, as an entity plugin
    // handler does; a build without one leaves every write unchanged.
    if (databaseRuntime && modulePlatform) {
      const platform = modulePlatform;
      registerEntityOperationOverrides(databaseRuntime.db, {
        overrides: runtimeOperationOverrides(initialised.loaded),
        accepts: (session) => {
          try {
            verifiedSession(session);
            return true;
          } catch {
            return false;
          }
        },
        activate: (session, work) => platform.withActiveOperationSession(verifiedSession(session), work),
        execute: (session, request, options) =>
          platform.services.operations.execute(session as never, request, options),
      });
    }
    // Host-wide execution admission, bound once from the modules that
    // actually initialised. A build with no contribution leaves every
    // execution path unchanged; a module that was configured to contribute a
    // policy and failed to initialise stops boot here, because an API serving
    // without its enforcement owner would turn a frozen tenant writable.
    if (databaseRuntime) {
      registerOperationExecutionPolicies(databaseRuntime.db, {
        loaded: initialised.loaded,
        failures: initialised.failures,
        candidates: modules.loaded,
        required: requiredPolicyOwners,
      });
    }
    const egressOwner = assertSingleModuleEgressOwner(initialised.loaded);
    const egressDiagnostic = missingEgressOwnerDiagnostic(process.env.NODE_ENV, egressOwner);
    if (egressDiagnostic) app.log.warn({ code: egressDiagnostic.code }, egressDiagnostic.message);
    if (modulePlatform) {
      modulePlatform.registerEgressOwner(egressOwner);
      modulePlatform.registerDeclarativeServiceExecutor(
        createRuntimeDeclarativeServiceExecutor({
          db: databaseRuntime!.db,
          modules: initialised.loaded,
          modulePlatform,
          ...(egressOwner ? { egressOwner } : {}),
        }),
      );
      modulePlatform.registerHostOperationExecutor(
        createRuntimeHostOperationExecutor({
          db: databaseRuntime!.db,
          modules: initialised.loaded,
          modulePlatform,
          ...(egressOwner ? { egressOwner } : {}),
        }),
      );
    }
    // Ordinary runtime modules remain fail-soft. A canonical operation is a
    // stronger promise: every generated transport points at its handler, so a
    // load/init failure must stop boot instead of silently deleting the API.
    // A failed module counts as configured for exactly that reason.
    // A controlled catalog override is complete: the generated entity-backed
    // plugin operations belong to the generated catalog it replaces.
    const entityPluginContracts = options.operationContracts ? [] : entityPluginOperationContracts();
    const allOperationContracts = [...operationContracts, ...entityPluginContracts];
    const operationsConfigured = operationModulesConfigured(
      [...modules.loaded, ...modules.failures],
      allOperationContracts,
    );
    // The core operations always bind; plugin operations — entity-backed
    // ones included — are required as soon as any operation module was
    // configured, loaded or failed. A process without one has none of them.
    {
      const bindings = bindOperationHandlers(
        initialised.loaded,
        allOperationContracts,
        { pluginOperations: operationsConfigured ? "required" : "absent" },
      );
      if (databaseRuntime) registerEntityOperationAvailability(databaseRuntime.db, bindings);
      if (databaseRuntime && entityPluginContracts.length > 0) {
        const executeEntityPlugin = createEntityPluginExecutor({ bindings, runtime: moduleContext });
        registerEntityPluginExecutor(
          databaseRuntime.db,
          modulePlatform
            ? (session, operation, input) => modulePlatform.withActiveOperationSession(
                verifiedSession(session),
                (activeSession) => executeEntityPlugin(activeSession, operation, input),
              )
            : executeEntityPlugin,
        );
      }
      modulePlatform?.registerStaticOperations(
        runtimeStaticOperationRegistrations(
          initialised.loaded,
          moduleContext,
          operationContracts,
        ),
      );
    }
    // Read once, served twice: REST and GraphQL answer from the same
    // configuration, so a deployment cannot mint keys on one transport and
    // say NOT_CONFIGURED on the other.
    const apiKeyConfig = readApiKeyProvisioningConfig();
    ready = {
      yoga: createGraphqlYoga({
        ...dbOptions,
        cors: options.cors,
        modules: initialised.loaded,
        moduleContext,
        surfaces: { apiKeyConfig },
        ...(options.persistedOperations
          ? { persistedOperations: options.persistedOperations }
          : {}),
        ...(options.metricsRegistry
          ? { metricsRegistry: options.metricsRegistry }
          : {}),
        reportUnexpectedError:
          options.reportUnexpectedError ??
          ((report) =>
            routes.log.error(report, "Unexpected GraphQL execution error.")),
      }),
    };

    // A module that failed to load or initialise contributes nothing, and its
    // absence is otherwise invisible until a query 404s. Say so once, here.
    for (const failure of initialised.failures) {
      routes.log.error(
        { module: failure.name, reason: failure.reason },
        "A runtime module was not loaded.",
      );
    }

    routes.get("/api/health", async () => ({
      status: "ok",
      role: "api",
      ...API_BUILD_IDENTITY,
    }));

    const readinessChecks = createApiReadinessChecks(
      databaseRuntime,
      initialised,
      options.readinessChecks,
    );
    registerOperationalRoutes(routes, {
      readinessChecks,
      allowedReadinessErrorCodes: API_READINESS_ERROR_CODES,
      authorizeMetrics: (request) =>
        classifyRequest(request, contextSecret).tier === "trusted",
      ...(options.metricsRegistry ? { registry: options.metricsRegistry } : {}),
      ...(options.readinessCacheMs !== undefined
        ? { readinessCacheMs: options.readinessCacheMs }
        : {}),
    } satisfies OperationalRoutesOptions);

    for (const url of ["/api/graphql", "/api/graphql/persisted"])
      routes.route({
        url,
        method: ["GET", "POST", "OPTIONS"],
        handler: async (request, reply) => {
          const origin = `${request.protocol}://${request.headers.host ?? "localhost"}`;
          // `ready` is assigned at the top of this same registration, before any
          // route can be reached; the check is a type guard, not a race.
          if (!ready)
            throw new Error("GraphQL was not initialised before serving.");
          const yogaUrl = new URL(request.url, origin);
          const requestHeaders = headersFromFastify(request.headers);
          // These markers are host-owned. Never let a caller self-select a less
          // restrictive execution profile by sending the internal header.
          requestHeaders.delete("x-openshapeforge-persisted-profile");
          requestHeaders.delete("x-openshapeforge-arbitrary-profile");
          let verifiedSession: TrustedSessionContext | undefined;
          if (url.endsWith("/persisted")) {
            yogaUrl.pathname = "/api/graphql";
          } else if (process.env.NODE_ENV !== "production") {
            // Development keeps GraphiQL usable, including its POST requests.
            requestHeaders.set(
              "x-openshapeforge-arbitrary-profile",
              "development",
            );
          } else {
            verifiedSession = await resolveSessionContext(
              requestHeaders,
              dbOptions,
            );
            if (
              verifiedSession.credential !== "none" &&
              verifiedSession.tenantId &&
              verifiedSession.userId
            ) {
              requestHeaders.set(
                "x-openshapeforge-arbitrary-profile",
                "authenticated",
              );
            }
          }
          const response = await ready.yoga.fetch(
            yogaUrl,
            {
              method: request.method,
              headers: requestHeaders,
              body: bodyFromFastify(request.method, request.body),
            },
            {
              fastifyRequest: request,
              fastifyReply: reply,
              ...(verifiedSession ? { verifiedSession } : {}),
            },
          );

          return reply.send(response);
        },
      });

    registerGeneratedRestRoutes(routes, dbOptions);
    registerEntityChangeStream(routes, {...dbOptions,...(modulePlatform ? {authorizeResource:moduleRealtimeAuthorizer(initialised.loaded,modulePlatform)} : {})});
    registerRuntimeOperationRestRoutes(routes, moduleContext);
    registerEditLeaseRestRoutes(routes, dbOptions);
    if (modulePlatform) {
      registerArtifactRestRoutes(routes, {
        ...dbOptions,
        artifacts: activeArtifactServices(modulePlatform.services.artifacts,
          (session, work) => modulePlatform.withActiveOperationSession(session, work)),
      });
    }
    registerConnectorRestRoutes(routes, {
      ...dbOptions,
      config: readConnectorRuntimeConfig(),
      egressOwner,
    });
    // The provider delivery route. Unauthenticated by necessity, like the
    // OAuth callback below, and registered here for the same reason: a route
    // a stranger can reach belongs behind the rate limiter. Without a database
    // the admission is absent and the route answers 503 rather than 404, so a
    // misconfigured host never looks to a provider like a withdrawn endpoint.
    registerInboundRoutes(routes, {
      ...(databaseRuntime
        ? {
            admit: createInboundAdmission({
              store: createInboundAdmissionStore(databaseRuntime.db),
              keyring: () => keyringFromEnv(process.env.OPENSHAPEFORGE_ELICITED_SECRET_KEYS),
              // Ids and codes only: never a header value, a digest or a payload.
              log: (event) => routes.log.warn(event, "An inbound delivery was not accepted."),
            }),
          }
        : {}),
    });
    // Inside the same child plugin, so the callback an unauthenticated stranger
    // can reach sits behind the rate limiter like everything else.
    registerConnectorOAuthRoutes(routes, {
      ...dbOptions,
      config: readConnectorRuntimeConfig(),
      publicOrigin: process.env.OPENSHAPEFORGE_PUBLIC_ORIGIN,
      appOrigin: process.env.OPENSHAPEFORGE_APP_ORIGIN,
      egressOwner,
    });
    registerGeneratedMcpServer(routes, {
      ...dbOptions,
      modules: initialised.loaded,
      egressOwner,
      ...(modulePlatform ? { modulePlatform } : {}),
    });
    registerProtectedResourceMetadata(routes);
    registerAuthorizationServerMetadataAliases(routes);
    registerApiKeyRestRoutes(routes, {
      ...dbOptions,
      config: apiKeyConfig,
    });
    // The platform administrator MCP (`/api/control/mcp`): the control realm,
    // its own small server (mcp/control-mcp-server.ts) over the same bound
    // control Operations the REST routes below serve under /api/control/v1.
    registerControlMcpServer(routes, {
      context: moduleContext,
      modules: initialised.loaded,
      operations: operationContracts,
    });

    for (const module of initialised.loaded) {
      module.restRoutes?.(routes, moduleContext);
    }
    // The core Operations — blueprints and the control plane — always have
    // their REST routes; with an operation module configured the plugin
    // Operations join them. An unconfigured control plane keeps its routes
    // and answers 503 naming what is missing rather than 404, which reads
    // like a version mismatch.
    registerOperationRestRoutes(routes, initialised.loaded, moduleContext, operationContracts, {
      pluginOperations: operationsConfigured ? "required" : "absent",
    });
  });

  return app;
}

export async function startApiRole() {
  // Fail closed BEFORE serving: in production, refuse to start with an unsafe
  // auth configuration (unpinned bearer audience, default/absent context
  // secret, or no complete auth method). No-op in dev/test.
  assertProductionEnv();
  // Same rule for the credential that lifts row-level security: refuse to
  // serve with none, the published default or a guessable one (db/rls-bypass.ts).
  readRlsBypassSecret();

  const port = Number(process.env.PORT ?? 3001);
  const host = process.env.HOST ?? "0.0.0.0";
  const app = createApiApp({
    cors: readGraphqlCorsPolicy(),
    ...(process.env.DATABASE_URL
      ? { databaseUrl: process.env.DATABASE_URL }
      : {}),
    modules: await loadRuntimeModules(),
  });

  try {
    await app.listen({ port, host });
  } catch (error) {
    // A rejected startup never returns the app to a caller who could close it.
    await app.close().catch((closeError: unknown) => {
      app.log.error({ err: closeError }, "Failed to close API resources after startup refusal.");
    });
    throw error;
  }
  return app;
}
