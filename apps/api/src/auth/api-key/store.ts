// SPDX-License-Identifier: BUSL-1.1
/**
 * Reading a presented credential back to the integration it names.
 *
 * Three reads, in this order and for this reason:
 *
 *   1. `app.api_key_tenant(lookup_id)`: which tenant the presented lookup id
 *      belongs to. The tenant is an OUTPUT of authentication, so there is no
 *      tenant context to open a session with yet; this point lookup is the
 *      one statement that runs without one (db/migrations/api-keys.ts). It
 *      answers a tenant id and nothing else.
 *   2. `platform.api_keys` by `lookup_id`, inside
 *      `withCredentialResolutionSession` — RLS ON, scoped to that tenant. The
 *      secret comparison and the expiry/revocation checks happen here.
 *   3. `platform.api_key_integrations` by primary key, same session. The
 *      client secret and the integration's state never leave that boundary.
 *
 * Nothing here decides whether the caller is authorized; it decides whether the
 * credential is real, live, and whose. Role resolution happens against Keycloak
 * afterwards.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import type { OpenShapeForgeDatabase } from "../../db/connection.js";
import { withCredentialResolutionSession } from "../../db/session.js";
import type { StoredSecret } from "../../platform/secrets.js";
import { secretMatches } from "./format.js";
import { storedList, type KeyRestrictions } from "./restrictions.js";

export type ResolvedApiKey = {
  keyId: string;
  tenantId: string;
  integrationId: string;
  /** null means "whatever the integration's service account holds". */
  roleSubset: string[] | null;
  keycloakClientId: string;
  /** The integration's name: what its service account's identity is called. */
  displayName: string;
  /** An integration explicitly configured without general roles. */
  roleFree: boolean;
  /**
   * The integration row's version of its roles: changes whenever its roles,
   * status or realm client do. The exchanged-token cache is keyed on it, so a
   * token minted before a role change is never served after it (exchange.ts).
   */
  rolesVersion: string;
  clientSecret: StoredSecret;
  /** Where the integration's keys may be used from, and what a browser key may call (restrictions.ts). */
  restrictions: KeyRestrictions;
};

/** Why a credential did not resolve. Never returned to the caller verbatim. */
export type ApiKeyRejection =
  | "unknown"
  | "bad-secret"
  | "revoked"
  | "expired"
  | "integration-unavailable";

export type ApiKeyLookupResult =
  | { ok: true; key: ResolvedApiKey }
  | { ok: false; reason: ApiKeyRejection };

type KeyRow = {
  id: string;
  tenant_id: string;
  integration_id: string;
  secret_hash: string;
  role_subset: unknown;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
};

type IntegrationRow = {
  keycloak_client_id: string;
  display_name: string;
  status: string;
  granted_roles: unknown;
  roles_version: string;
  client_secret_ciphertext: string | null;
  client_secret_key_id: string | null;
  client_secret_algorithm: string | null;
  allowed_ips: unknown;
  allowed_origins: unknown;
  allowed_endpoints: unknown;
  scoped_profile: boolean;
};

/** Only an explicitly stored empty array opts into a role-free session. */
export function isRoleFreeIntegration(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/** A tenant no row belongs to, so a miss still opens the fenced session. */
const DECOY_TENANT_ID = "00000000-0000-4000-8000-000000000000";
const DECOY_SECRET_HASH = "0".repeat(64);

function asDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

/**
 * A stored `role_subset` must be an array of non-empty strings or nothing. A
 * malformed value is treated as "no subset recorded" rather than as an empty
 * subset: an empty array would silently authorize nothing and read as a
 * mysterious 403, while the honest reading of corrupt data is that no narrowing
 * was expressed.
 *
 * Exported because the key-listing in `service.ts` must answer the same
 * question as the key-check here, or a key shows itself as unrestricted in the
 * overview while being restricted in use.
 */
export function parseRoleSubset(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const roles = value.filter(
    (role): role is string => typeof role === "string" && role.trim().length > 0,
  );
  return roles.length > 0 ? roles : null;
}

// A single incoming request may cross both the global route fence and the session
// resolver. Share only the lookup performed for this exact credential and database.
type RequestLookup = { db: OpenShapeForgeDatabase; lookupId: string; secret: string; result: ApiKeyLookupResult };
const requestLookup = new AsyncLocalStorage<RequestLookup>();
export function withApiKeyLookup(lookup: RequestLookup, next: () => void): void {
  requestLookup.run(lookup, next);
}

export async function resolveApiKey(
  db: OpenShapeForgeDatabase,
  lookupId: string,
  secret: string,
  now: Date = new Date(),
): Promise<ApiKeyLookupResult> {
  const cached = requestLookup.getStore();
  if (cached?.db === db && cached.lookupId === lookupId && cached.secret === secret) return cached.result;
  const tenantResult = await sql<{ tenant_id: string | null }>`
    select app.api_key_tenant(${lookupId}) as tenant_id
  `.execute(db);
  // An unknown lookup id and a known one cost the same: the fenced read runs
  // either way (against a tenant that has no such row when the id is unknown)
  // and the hash comparison runs against a decoy. Without that, response time
  // distinguishes "this lookup id exists" from "it does not" — an enumeration
  // oracle over a column an attacker can otherwise only guess.
  const tenantId = tenantResult.rows[0]?.tenant_id ?? DECOY_TENANT_ID;
  const row = await withCredentialResolutionSession(db, tenantId, async (trx) => {
    const keyResult = await sql<KeyRow>`
      select id, tenant_id, integration_id, secret_hash, role_subset, expires_at, revoked_at
        from platform.api_keys
       where lookup_id = ${lookupId}
       limit 1
    `.execute(trx);
    return keyResult.rows[0];
  });
  if (!row) {
    secretMatches(secret, DECOY_SECRET_HASH);
    return { ok: false, reason: "unknown" };
  }

  if (!secretMatches(secret, row.secret_hash)) {
    return { ok: false, reason: "bad-secret" };
  }

  if (asDate(row.revoked_at) !== null) {
    return { ok: false, reason: "revoked" };
  }

  const expiresAt = asDate(row.expires_at);
  if (expiresAt !== null && expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "expired" };
  }

  const integration = await withCredentialResolutionSession(db, row.tenant_id, async (trx) => {
    const result = await sql<IntegrationRow>`
      select keycloak_client_id, display_name, status, granted_roles,
             updated_at::text || '|' || granted_roles::text as roles_version,
             client_secret_ciphertext, client_secret_key_id, client_secret_algorithm,
             scoped_profile,
             allowed_ips, allowed_origins, allowed_endpoints
        from platform.api_key_integrations
       where id = ${row.integration_id}
       limit 1
    `.execute(trx);
    return result.rows[0];
  });

  // 'pending' means provisioning never finished; 'disabled' means the customer
  // turned the whole integration off. Both are the same answer to the holder.
  if (
    !integration ||
    integration.status !== "active" ||
    !integration.client_secret_ciphertext ||
    !integration.client_secret_key_id ||
    !integration.client_secret_algorithm
  ) {
    return { ok: false, reason: "integration-unavailable" };
  }

  return {
    ok: true,
    key: {
      keyId: row.id,
      tenantId: row.tenant_id,
      integrationId: row.integration_id,
      roleSubset: parseRoleSubset(row.role_subset),
      keycloakClientId: integration.keycloak_client_id,
      displayName: integration.display_name,
      roleFree: isRoleFreeIntegration(integration.granted_roles),
      rolesVersion: integration.roles_version,
      clientSecret: {
        ciphertext: integration.client_secret_ciphertext,
        keyId: integration.client_secret_key_id,
        algorithm: integration.client_secret_algorithm,
      },
      restrictions: {
        allowedIps: storedList(integration.allowed_ips),
        allowedOrigins: storedList(integration.allowed_origins),
        allowedEndpoints: storedList(integration.allowed_endpoints),
        scopedProfile: integration.scoped_profile,
      },
    },
  };
}

/**
 * Record that a key was used.
 *
 * `first_used_at` is set once (coalesce), which is what makes "minted but never
 * activated" findable; `last_used_at` moves every time, which is what makes a
 * key that has gone quiet retirable.
 *
 * Deliberately fire-and-forget at the call site: a telemetry write must never
 * fail an authenticated request, and the row is not read on the hot path.
 *
 * `skip locked` keeps that promise when a named record action or a managed
 * authorization profile holds a SHARE lock through the Operation
 * (db/migrations/record-actions.ts). Without it, every request presenting a
 * key whose own long-running Operation is still in flight would park this
 * statement on that lock until the statement timeout, holding a pool
 * connection for a write nothing reads synchronously. Skipping loses one
 * `last_used_at` tick — and, on a key's very first use inside such a window,
 * defers `first_used_at` to its next use. Both are acceptable for a
 * retirement signal; blocking authentication behind telemetry is not.
 */
export async function recordApiKeyUse(
  db: OpenShapeForgeDatabase,
  key: { keyId: string; tenantId: string },
  now: Date = new Date(),
): Promise<void> {
  await withCredentialResolutionSession(db, key.tenantId, async (trx) => {
    await sql`
      update platform.api_keys
         set first_used_at = coalesce(first_used_at, ${now}),
             last_used_at = ${now}
       where id = (
         select k.id from platform.api_keys k
          where k.id = ${key.keyId}
          for no key update skip locked
       )
    `.execute(trx);
  });
}
