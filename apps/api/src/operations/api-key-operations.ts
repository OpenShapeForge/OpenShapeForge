// SPDX-License-Identifier: BUSL-1.1
/**
 * The core `osf-api-keys` runtime: the integration/API-key catalog as canonical
 * Operations (packages/compiler/config/authoring/operations/api-key-integrations.yaml).
 *
 * Thin on purpose. Every handler here calls `auth/api-key/service.ts`, which
 * calls `auth/api-key/ceiling.ts` — the single authorization decision of this
 * whole feature: the management role, "nobody grants a role they do not hold",
 * and the refusal of an API key session to manage API keys. Nothing in this
 * file re-decides any of that, and nothing in it talks to Postgres or Keycloak
 * directly, so the existing REST and GraphQL surfaces and this catalog are
 * three projections of one authority rather than three implementations.
 *
 * What this file DOES own is projection: Dates to ISO strings, the derived
 * credential status a reader thinks in (active / expired / revoked), and the
 * sort-and-page contract the generic collection view declares — whose opaque
 * cursor, with the checks that keep a crafted one a client error, lives beside
 * it in `api-key-cursor.ts`. That contract is
 * applied to an already-authorized result set, which is why it can live here
 * and not in the service: it decides what a page SHOWS, never what a caller MAY
 * see. The sets are bounded (integrations per tenant, keys per integration), so
 * paging in memory is the same trade the platform catalog already makes for
 * tenants (control/platform-catalog.ts).
 *
 * The secret appears in exactly one place: the value of `issueCredential`. It
 * is never logged, never read back, and never projected to the web — see the
 * catalog YAML for why that projection is absent rather than merely unused.
 */
import type { TrustedSessionContext } from "../auth/trusted-context.js";
import { ApiKeyAuthorizationError } from "../auth/api-key/ceiling.js";
import {
  readApiKeyProvisioningConfig,
  type ApiKeyProvisioningConfig,
} from "../auth/api-key/runtime-config.js";
import { PRODUCT_MAX_CREDENTIAL_TTL_DAYS } from "../auth/api-key/lifetime.js";
import {
  ApiKeyNotFoundError,
  ApiKeyProvisioningError,
  ApiKeyValidationError,
  createIntegration,
  createIntegrationProfile,
  disableIntegration,
  getIntegration,
  getKey,
  issueKey,
  listApprovedIntegrations,
  MAX_PAGE_SIZE,
  pageIntegrations,
  pageKeys,
  revokeKey,
  updateIntegrationIssuers,
  updateIntegrationRoles,
  updateIntegrationRestrictions,
  type ApiKeyServiceDeps,
  type ListedIntegration,
  type ListedKey,
  type ProvisioningSession,
} from "../auth/api-key/service.js";
import {
  createPersonalKey,
  getMyPersonalKey,
  getOrganizationPersonalKey,
  pageMyPersonalKeys,
  pageOrganizationPersonalKeys,
  PERSONAL_KEY_MAX_TTL_DAYS,
  personalKeyStatus,
  revokeMyPersonalKey,
  revokeOrganizationPersonalKey,
  type ListedPersonalKey,
  type PersonalKeyServiceDeps,
  type PersonalKeySession,
} from "../auth/api-key/personal-service.js";
import type { OpenShapeForgeDatabase } from "../db/connection.js";
import type {
  ModuleOperationContext,
  ModuleOperationErrorResult,
  ModuleOperationHandler,
  ModuleOperationResult,
} from "../modules/contract.js";
import {
  cursorSpread,
  decodeCursor,
  encodeCursor,
  fingerprint,
} from "./api-key-cursor.js";
import type { OperationContract } from "./runtime.js";

/** The plugin name every integration catalog Operation is authored under. */
export const API_KEYS_PLUGIN = "osf-api-keys";

function declaredFailure(status: number, code: string, message: string): ModuleOperationErrorResult {
  return { ok: false, status, code, body: { error: { code, message, retryable: false } } };
}

/**
 * What a handler needs, or the declared refusal that replaces it.
 *
 * Absent provisioning configuration disables the whole catalog rather than its
 * mutations only. That is the rule `runtime-config.ts` already states and
 * `rest-routes.ts` already applies by refusing to register: a deployment that
 * cannot provision is not a deployment that half-manages integrations, and a
 * read-only catalog on such a host would advertise a surface whose actions can
 * never work. A canonical Operation cannot un-register, so it says so instead.
 */
type Resolved = {
  deps: ApiKeyServiceDeps;
  session: ProvisioningSession;
};

function isFailure(value: Resolved | ModuleOperationErrorResult): value is ModuleOperationErrorResult {
  return "ok" in value && value.ok === false;
}

function resolve(context: ModuleOperationContext): Resolved | ModuleOperationErrorResult {
  const db = context.db as OpenShapeForgeDatabase | undefined;
  const config: ApiKeyProvisioningConfig | undefined = readApiKeyProvisioningConfig();
  if (!db || !config) {
    return declaredFailure(
      503,
      "NOT_CONFIGURED",
      "API key provisioning is not configured on this deployment.",
    );
  }
  const session = context.session as TrustedSessionContext | undefined;
  if (!session?.tenantId || !session.userId) {
    return declaredFailure(401, "UNAUTHENTICATED", "An authenticated tenant session is required.");
  }
  return {
    deps: {
      db,
      keyring: config.keyring,
      admin: config.admin,
      entityRoleClientId: config.entityRoleClientId,
      lifetime: config.lifetime,
    },
    // `credential` and `principalKind` are carried through untouched: together
    // they are the ceiling's carrier rule, so flattening either here would
    // disable that control for every Operation in this catalog.
    session: {
      tenantId: session.tenantId,
      userId: session.userId,
      ...(session.issuer ? { issuer: session.issuer } : {}),
      roles: session.roles,
      groups: session.groups,
      credential: session.credential,
      ...(session.principalKind ? { principalKind: session.principalKind } : {}),
    },
  };
}

/**
 * Map the service's own errors onto this catalog's declared ones.
 *
 * Only the ones the exposed paths can raise. Anything else is ours, not the
 * caller's, and is rethrown so the runtime reports an internal failure rather
 * than describing it.
 */
function declaredServiceFailure(error: unknown): ModuleOperationErrorResult {
  if (error instanceof ApiKeyAuthorizationError) {
    return declaredFailure(403, "FORBIDDEN", error.message);
  }
  if (error instanceof ApiKeyNotFoundError) {
    return declaredFailure(404, "NOT_FOUND", error.message);
  }
  if (error instanceof ApiKeyValidationError) {
    return declaredFailure(400, "VALIDATION", error.message);
  }
  if (error instanceof ApiKeyProvisioningError) {
    // Only `createIntegration` and `updateIntegrationRoles` mutate the realm,
    // and only their contracts declare this status; every other Operation
    // here would be a handler contract violation if it reached this branch,
    // which is the intent.
    return declaredFailure(502, "PROVISIONING_FAILED", error.message);
  }
  throw error;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/**
 * The longest life this contract will ask for, in days.
 *
 * 366 is the product's own boundary — a credential that survives a yearly
 * review, or one that never expires at all, is not something a generic
 * integration form may request on anyone's behalf. The authored input schema
 * states the same bound, so every transport is refused before the handler;
 * this restates it for a direct caller and is what a drift test pins against
 * the schema.
 *
 * It is the CONTRACT's bound and nothing else. A deployment that needs a
 * tighter rule declares one (`auth/api-key/lifetime.ts`), and the service
 * applies it to every minting surface — so the number a caller is actually
 * held to may be lower than this, and the refusal then names that number
 * rather than this one. No deployment can raise it, and a deployment that
 * declares nothing leaves the long-lived REST and GraphQL mounts exactly as
 * they were: this bound is not retroactively imposed on them.
 */
export const MAX_CREDENTIAL_TTL_DAYS = PRODUCT_MAX_CREDENTIAL_TTL_DAYS;

/**
 * Normalise the requested lifetime, or refuse it.
 *
 * `null` is refused rather than forwarded. The service reads it as "never
 * expires", which is exactly the silent widening this contract must not offer:
 * omitting the field takes the deployment default instead.
 */
function lifetime(value: unknown): { expiresInDays?: number } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ApiKeyValidationError(
      `expiresInDays must be an integer from 1 through ${MAX_CREDENTIAL_TTL_DAYS}.`,
    );
  }
  if (value > MAX_CREDENTIAL_TTL_DAYS) {
    throw new ApiKeyValidationError(
      `A credential may live at most ${MAX_CREDENTIAL_TTL_DAYS} days.`,
    );
  }
  return { expiresInDays: value };
}

/** Role names, with empty allowed only for an integration's own role set. */
function roleList(value: unknown, name: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || value.some((role) => typeof role !== "string")) {
    throw new ApiKeyValidationError(`${name} must be a list of role names.`);
  }
  if (value.length === 0 && !allowEmpty) {
    throw new ApiKeyValidationError(`${name} must name at least one role.`);
  }
  return value as string[];
}

/**
 * An optional allowlist from the input: the shape only. What each entry may
 * be is the service's to decide (auth/api-key/restrictions.ts).
 */
function allowlist(value: unknown, name: string): { present: boolean; list: string[] } {
  if (value === undefined || value === null) return { present: false, list: [] };
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ApiKeyValidationError(`${name} must be a list of strings.`);
  }
  return { present: true, list: value as string[] };
}

/**
 * The allowlist fields present in the input, spread into a service input. An
 * absent list stays absent: on an edit that means "unchanged".
 */
function restrictionInput(input: Record<string, unknown>, integration: boolean) {
  const names = integration ? ["allowedIps", "allowedOrigins", "allowedEndpoints"] as const : ["allowedIps"] as const;
  const fields: Partial<Record<"allowedIps" | "allowedOrigins" | "allowedEndpoints", string[]>> = {};
  for (const name of names) {
    const parsed = allowlist(input[name], name);
    if (parsed.present) fields[name] = parsed.list;
  }
  return fields;
}

/**
 * Response headers for a result that carries a live credential.
 *
 * `no-store` is the one that matters: without it a shared cache, a browser
 * back button or a proxy may keep the only copy of a secret that is, by
 * design, never retrievable again. `private` and the legacy `pragma` cover
 * intermediaries that predate it. The REST adapter applies these verbatim
 * (operations/runtime.ts), so the header travels with the canonical Operation
 * rather than being something each transport has to remember.
 */
export const ONE_TIME_CREDENTIAL_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "private, no-store, max-age=0",
  pragma: "no-cache",
});

/** The credential half of a mint: returned here, once, and never read back. */
function mintedCredential(created: { keyId: string; token: string; expiresAt: Date | null }) {
  if (created.expiresAt === null) {
    // Unreachable through this contract — `lifetime` refuses null and the
    // service defaults to a finite TTL — and refused rather than reported, so
    // a future change to either cannot hand out a non-expiring credential
    // through a form that promises a lifetime.
    throw new ApiKeyValidationError("A credential issued here must have an expiry.");
  }
  return { id: created.keyId, secret: created.token, expiresAt: created.expiresAt.toISOString() };
}

function oneTimeCredential(value: Record<string, unknown>): ModuleOperationResult {
  return { value, headers: { ...ONE_TIME_CREDENTIAL_HEADERS } };
}

/** Status as a reader thinks about a credential, derived from the two instants. */
export type CredentialStatus = "active" | "expired" | "revoked";

export function credentialStatus(key: Pick<ListedKey, "revokedAt" | "expiresAt">, now: Date): CredentialStatus {
  if (key.revokedAt !== null) return "revoked";
  if (key.expiresAt !== null && key.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}

type ProjectedIntegration = {
  integrationId: string;
  displayName: string;
  status: ListedIntegration["status"];
  grantedRoles: string[];
  allowedIps: string[];
  allowedOrigins: string[];
  allowedEndpoints: string[];
  credentialCount: number;
  activeCredentialCount: number;
  createdAt: string;
  updatedAt: string;
};

function projectIntegration(integration: ListedIntegration): ProjectedIntegration {
  return {
    integrationId: integration.id,
    displayName: integration.displayName,
    status: integration.status,
    grantedRoles: integration.grantedRoles,
    allowedIps: integration.allowedIps,
    allowedOrigins: integration.allowedOrigins,
    allowedEndpoints: integration.allowedEndpoints,
    ...(integration.scopedProfile ? { scopedProfile: true } : {}),
    credentialCount: integration.keyCount,
    activeCredentialCount: integration.activeKeyCount,
    createdAt: integration.createdAt.toISOString(),
    updatedAt: integration.updatedAt.toISOString(),
  };
}

type ProjectedCredential = {
  id: string;
  integrationId: string;
  integrationName: string;
  displayName: string;
  status: CredentialStatus;
  roleSubset: string[] | null;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

function projectCredential(key: ListedKey, now: Date): ProjectedCredential {
  return {
    id: key.id,
    integrationId: key.integrationId,
    integrationName: key.integrationName,
    displayName: key.displayName,
    status: credentialStatus(key, now),
    roleSubset: key.roleSubset,
    createdAt: key.createdAt.toISOString(),
    expiresAt: iso(key.expiresAt),
    revokedAt: iso(key.revokedAt),
    lastUsedAt: iso(key.lastUsedAt),
  };
}

/**
 * Read the sort, direction and page size the caller asked for.
 *
 * The compiled input schema the runtime validated already bounds all three —
 * `sortField` to its enum, `first` to 1..100 — so this reads them and restates
 * the authored defaults for a direct caller that passes none. An unsupported
 * sort cannot arrive through a transport; one that does arrive is refused
 * rather than quietly answered in some other order.
 */
function readSort<TField extends string>(
  input: Record<string, unknown>,
  supported: readonly TField[],
  defaults: { field: TField; direction: "asc" | "desc" },
): { field: TField; direction: "asc" | "desc"; first: number } {
  const field = input.sortField === undefined ? defaults.field : input.sortField;
  if (typeof field !== "string" || !supported.includes(field as TField)) {
    throw new ApiKeyValidationError(
      `sortField must be one of ${[...supported].sort().join(", ")}.`,
    );
  }
  const direction = input.sortDirection === undefined ? defaults.direction : input.sortDirection;
  if (direction !== "asc" && direction !== "desc") {
    throw new ApiKeyValidationError("sortDirection must be asc or desc.");
  }
  const first = input.first === undefined ? DEFAULT_PAGE_SIZE : input.first;
  if (typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > MAX_PAGE_SIZE) {
    throw new ApiKeyValidationError(`first must be an integer from 1 through ${MAX_PAGE_SIZE}.`);
  }
  return { field: field as TField, direction, first };
}

/** The authored `first.default`; the compiler test pins the two together. */
const DEFAULT_PAGE_SIZE = 25;

const INTEGRATION_SORTS = ["displayName", "status", "createdAt", "updatedAt"] as const;
const CREDENTIAL_SORTS = ["displayName", "status", "createdAt", "expiresAt", "lastUsedAt"] as const;

/** An optional string filter, rejected rather than coerced. */
function filter(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ApiKeyValidationError(`${name} must be a string.`);
  return value;
}

// ---------------------------------------------------------------------------
// Personal keys (personal-api-keys.yaml). They need a database and nothing
// else: no keyring, because no client secret is stored, and no realm write,
// because the person already has an identity. So their availability does not
// hang on the integration provisioning configuration above.

type ResolvedPersonal = { deps: PersonalKeyServiceDeps; session: PersonalKeySession };

function resolvePersonal(context: ModuleOperationContext): ResolvedPersonal | ModuleOperationErrorResult {
  const db = context.db as OpenShapeForgeDatabase | undefined;
  if (!db) return declaredFailure(503, "NOT_CONFIGURED", "This deployment has no database for API keys.");
  const session = context.session as TrustedSessionContext | undefined;
  if (!session?.tenantId || !session.userId) {
    return declaredFailure(401, "UNAUTHENTICATED", "An authenticated tenant session is required.");
  }
  return {
    deps: { db },
    session: {
      tenantId: session.tenantId,
      userId: session.userId,
      ...(session.issuer ? { issuer: session.issuer } : {}),
      roles: session.roles,
      groups: session.groups,
      credential: session.credential,
      ...(session.principalKind ? { principalKind: session.principalKind } : {}),
    },
  };
}

function isPersonalFailure(value: ResolvedPersonal | ModuleOperationErrorResult): value is ModuleOperationErrorResult {
  return "ok" in value && value.ok === false;
}

function projectPersonalKey(key: ListedPersonalKey, now: Date) {
  return {
    id: key.id,
    displayName: key.displayName,
    status: personalKeyStatus(key, now),
    ownerUserId: key.ownerUserId,
    ownerName: key.ownerName,
    roleSubset: key.roleSubset,
    allowedIps: key.allowedIps,
    createdAt: key.createdAt.toISOString(),
    expiresAt: key.expiresAt.toISOString(),
    revokedAt: iso(key.revokedAt),
    revokedByAdministrator: key.revokedByAdministrator,
    lastUsedAt: iso(key.lastUsedAt),
  };
}

const PERSONAL_KEY_SORTS = ["displayName", "status", "createdAt", "expiresAt", "lastUsedAt"] as const;

async function personalPage(
  input: Record<string, unknown>,
  context: ModuleOperationContext,
  scope: "mine" | "organization",
): Promise<ModuleOperationResult> {
  const resolved = resolvePersonal(context);
  if (isPersonalFailure(resolved)) return resolved;
  const now = new Date();
  try {
    const sort = readSort(input, PERSONAL_KEY_SORTS, { field: "createdAt", direction: "desc" });
    const displayName = filter(input.displayName, "displayName");
    const status = filter(input.status, "status");
    const ownerUserId = scope === "organization" ? filter(input.ownerUserId, "ownerUserId") : undefined;
    const identity = { f: sort.field, d: sort.direction };
    // The scope IS in the fingerprint: a cursor from the caller's own list
    // must not resume the organization-wide one, or the other way round.
    const query = fingerprint(["personal-keys", scope, ownerUserId, displayName, status]);
    const pageQuery = {
      sortField: sort.field,
      sortDirection: sort.direction,
      first: sort.first,
      ...cursorSpread(decodeCursor(input.after, identity, query)),
      ...(displayName === undefined ? {} : { displayName }),
      ...(status === undefined ? {} : { status }),
    };
    const page = scope === "mine"
      ? await pageMyPersonalKeys(resolved.deps, resolved.session, pageQuery, now)
      : await pageOrganizationPersonalKeys(resolved.deps, resolved.session, {
        ...pageQuery, ...(ownerUserId === undefined ? {} : { ownerUserId }),
      }, now);
    return {
      value: {
        keys: page.rows.map((key) => projectPersonalKey(key, now)),
        totalCount: page.totalCount,
        nextCursor: encodeCursor(page.nextCursor, identity, query),
      },
    };
  } catch (error) {
    return declaredServiceFailure(error);
  }
}

async function personalOne(
  input: Record<string, unknown>,
  context: ModuleOperationContext,
  run: (deps: PersonalKeyServiceDeps, session: PersonalKeySession, id: string) => Promise<ListedPersonalKey>,
): Promise<ModuleOperationResult> {
  const resolved = resolvePersonal(context);
  if (isPersonalFailure(resolved)) return resolved;
  try {
    const key = await run(resolved.deps, resolved.session, text(input.id));
    return { value: projectPersonalKey(key, new Date()) };
  } catch (error) {
    return declaredServiceFailure(error);
  }
}

const HANDLERS: Record<string, ModuleOperationHandler> = {
  listMyPersonalKeys: (input, context) => personalPage(input, context, "mine"),
  listPersonalKeys: (input, context) => personalPage(input, context, "organization"),
  getMyPersonalKey: (input, context) => personalOne(input, context, getMyPersonalKey),
  getPersonalKey: (input, context) => personalOne(input, context, getOrganizationPersonalKey),
  revokeMyPersonalKey: (input, context) => personalOne(input, context, revokeMyPersonalKey),
  revokePersonalKey: (input, context) => personalOne(input, context, revokeOrganizationPersonalKey),

  async createMyPersonalKey(input, context): Promise<ModuleOperationResult> {
    const resolved = resolvePersonal(context);
    if (isPersonalFailure(resolved)) return resolved;
    const now = new Date();
    try {
      if (input.expiresInDays !== undefined &&
          (typeof input.expiresInDays !== "number" || !Number.isInteger(input.expiresInDays))) {
        throw new ApiKeyValidationError(`expiresInDays must be an integer from 1 through ${PERSONAL_KEY_MAX_TTL_DAYS}.`);
      }
      const created = await createPersonalKey(resolved.deps, resolved.session, {
        displayName: text(input.displayName),
        ...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays as number }),
        ...(input.roleSubset === undefined ? {} : { roleSubset: roleList(input.roleSubset, "roleSubset") }),
        ...restrictionInput(input, false),
      }, now);
      return oneTimeCredential({
        key: projectPersonalKey(created.key, now),
        credential: { id: created.key.id, secret: created.token, expiresAt: created.key.expiresAt.toISOString() },
      });
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async listIntegrations(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const sort = readSort(input, INTEGRATION_SORTS, { field: "displayName", direction: "asc" });
      const displayName = filter(input.displayName, "displayName");
      const status = filter(input.status, "status");
      const identity = { f: sort.field, d: sort.direction };
      // The tenant is NOT in the fingerprint: it comes from the session and is
      // a predicate on every statement, so a cursor cannot carry one.
      const query = fingerprint(["integrations", displayName, status]);
      const page = await pageIntegrations(resolved.deps, resolved.session, {
        sortField: sort.field,
        sortDirection: sort.direction,
        first: sort.first,
        ...cursorSpread(decodeCursor(input.after, identity, query)),
        ...(displayName === undefined ? {} : { displayName }),
        ...(status === undefined ? {} : { status }),
      });
      return {
        value: {
          integrations: page.rows.map(projectIntegration),
          totalCount: page.totalCount,
          nextCursor: encodeCursor(page.nextCursor, identity, query),
        },
      };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async getIntegration(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const integration = await getIntegration(resolved.deps, resolved.session, text(input.integrationId));
      return { value: projectIntegration(integration) };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async listCredentials(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    const now = new Date();
    try {
      const integrationId = text(input.integrationId);
      // The integration is read first so an id this tenant does not hold is a
      // NOT_FOUND rather than an empty page of credentials.
      await getIntegration(resolved.deps, resolved.session, integrationId, now);
      const sort = readSort(input, CREDENTIAL_SORTS, { field: "createdAt", direction: "desc" });
      const displayName = filter(input.displayName, "displayName");
      const status = filter(input.status, "status");
      const identity = { f: sort.field, d: sort.direction };
      // The integration IS in the fingerprint: a cursor issued under one
      // parent must not resume a page under another, even within one tenant.
      const query = fingerprint(["credentials", integrationId, displayName, status]);
      const page = await pageKeys(resolved.deps, resolved.session, { integrationId }, {
        sortField: sort.field,
        sortDirection: sort.direction,
        first: sort.first,
        ...cursorSpread(decodeCursor(input.after, identity, query)),
        ...(displayName === undefined ? {} : { displayName }),
        ...(status === undefined ? {} : { status }),
      }, now);
      return {
        value: {
          credentials: page.rows.map((key) => projectCredential(key, now)),
          totalCount: page.totalCount,
          nextCursor: encodeCursor(page.nextCursor, identity, query),
        },
      };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async getCredential(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const key = await getKey(resolved.deps, resolved.session, {
        keyId: text(input.id),
        integrationId: text(input.integrationId),
      });
      return { value: projectCredential(key, new Date()) };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async createIntegration(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    const now = new Date();
    try {
      // The ceiling bounds `roles` and `roleSubset` against what this caller
      // itself holds, inside the service. Nothing is re-decided here.
      const created = await createIntegration(resolved.deps, resolved.session, {
        displayName: text(input.displayName),
        roles: roleList(input.roles, "roles", true),
        ...lifetime(input.expiresInDays),
        ...(input.roleSubset === undefined
          ? {}
          : { roleSubset: roleList(input.roleSubset, "roleSubset") }),
        ...restrictionInput(input, true),
      }, now);
      // The metadata comes out of the SAME transaction that minted the
      // credential, not from a read-back after it. A read-back is a step
      // between holding the only copy of a secret and handing it over: its
      // failure reports an error for work that committed, and the retry
      // provisions a second realm client and a second credential. These are
      // still the row's own values rather than an echo of the input — the
      // service trims the name and flips the status (service.ts,
      // CreatedApiKey.integration).
      return oneTimeCredential({
        integration: {
          integrationId: created.integrationId,
          displayName: created.integration.displayName,
          status: created.integration.status,
          grantedRoles: created.integration.grantedRoles,
          allowedIps: created.integration.allowedIps,
          allowedOrigins: created.integration.allowedOrigins,
          allowedEndpoints: created.integration.allowedEndpoints,
          createdAt: created.integration.createdAt.toISOString(),
        },
        credential: mintedCredential(created),
      });
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async createIntegrationProfile(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    if (!resolved.deps.admin.hasApiAudience) {
      return declaredFailure(503, "NOT_CONFIGURED", "Integration profiles require a configured API verifier audience.");
    }
    try {
      const value = await createIntegrationProfile(resolved.deps, resolved.session, {
        displayName: text(input.displayName),
        ...restrictionInput(input, true),
      });
      return { value };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async listApprovedIntegrations(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const value = await listApprovedIntegrations(resolved.deps, resolved.session, {
        ...(typeof input.first === "number" ? { first: input.first } : {}),
        ...(typeof input.after === "string" ? { after: input.after } : {}),
      });
      return { value };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async updateIntegrationIssuers(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const integrationId = text(input.integrationId);
      const accountIds = await updateIntegrationIssuers(resolved.deps, resolved.session, {
        integrationId,
        approveAccountIds: (input.approveAccountIds as string[] | undefined) ?? [],
        removeAccountIds: (input.removeAccountIds as string[] | undefined) ?? [],
      });
      return { value: { integrationId, accountIds } };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async issueCredential(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const created = await issueKey(resolved.deps, resolved.session, {
        integrationId: text(input.integrationId),
        displayName: text(input.displayName),
        ...lifetime(input.expiresInDays),
        ...(input.roleSubset === undefined
          ? {}
          : { roleSubset: roleList(input.roleSubset, "roleSubset") }),
      });
      return oneTimeCredential({
        integrationId: created.integrationId,
        credential: mintedCredential(created),
      });
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async revokeCredential(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const revoked = await revokeKey(resolved.deps, resolved.session, text(input.id));
      return { value: { id: revoked.id, status: "revoked", revokedAt: revoked.revokedAt.toISOString() } };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async updateIntegrationRoles(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      // The full new set; the ceiling bounds it inside the service, exactly as
      // at creation.
      const updated = await updateIntegrationRoles(resolved.deps, resolved.session, {
        integrationId: text(input.integrationId),
        roles: roleList(input.roles, "roles", true),
      });
      return { value: projectIntegration(updated) };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async updateIntegrationRestrictions(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      // Each list given replaces that list whole; an omitted list is unchanged.
      const updated = await updateIntegrationRestrictions(resolved.deps, resolved.session, {
        integrationId: text(input.integrationId),
        ...restrictionInput(input, true),
      });
      return { value: projectIntegration(updated) };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },

  async disableIntegration(input, context): Promise<ModuleOperationResult> {
    const resolved = resolve(context);
    if (isFailure(resolved)) return resolved;
    try {
      const disabled = await disableIntegration(
        resolved.deps,
        resolved.session,
        text(input.integrationId),
      );
      return {
        value: {
          integrationId: disabled.id,
          status: "disabled",
          revokedCredentials: disabled.revokedKeys,
        },
      };
    } catch (error) {
      return declaredServiceFailure(error);
    }
  },
};

export function apiKeyOperationHandlerNames(): readonly string[] {
  return Object.keys(HANDLERS).sort();
}

export function apiKeyOperationHandler(
  operation: Pick<OperationContract, "key" | "handler">,
): ModuleOperationHandler {
  const run = HANDLERS[operation.handler];
  if (!run) throw new Error(`Unknown core API key catalog handler "${operation.handler}".`);
  return run;
}
