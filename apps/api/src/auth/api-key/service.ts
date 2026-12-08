// SPDX-License-Identifier: BUSL-1.1
/**
 * Provisioning: what happens when a customer presses "add API key".
 *
 * Every mutation here starts by calling the ceiling (`ceiling.ts`). Profile
 * issuance additionally checks the current tenant account approval. RLS on
 * `platform.api_key_integrations` confines reads and writes to the tenant.
 *
 * The cross-system ordering is the other thing worth reading carefully. Postgres
 * and Keycloak share no transaction, so a crash between them must not leave a
 * live credential pointing at a client that does not exist. The order is:
 *
 *   insert 'pending'  →  mutate the realm  →  mark 'active'
 *
 * A row stuck at 'pending' authenticates nothing (the store refuses any status
 * but 'active') and is exactly the record the reconciler needs to finish or
 * sweep the attempt. The reverse order would produce the dangerous state.
 *
 * The cost of committing the intent first is that the row is VISIBLE while the
 * realm is being mutated, so the lifecycle can move underneath the attempt: an
 * administrator may disable it before it is ever live. The last step is
 * therefore fenced on the attempt it is finishing — the shared integration
 * lock, then `status = 'pending'` — so a disable that lands first stands, and
 * the realm client created in between is discarded instead of being handed a
 * credential.
 */
import { randomUUID } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import type { OpenShapeForgeDatabase } from "../../db/connection.js";
import { SECURITY_MANAGE } from "../../accounts/security-profiles.js";
import { jsonbLiteral, postgresArrayLiteral } from "../../db/sql-helpers.js";
import {
  activeDbSessionContext,
  withDbSession,
  type DbSessionInput,
} from "../../db/session.js";
import { encryptSecret, type SecretKeyring } from "../../platform/secrets.js";
import {
  containsFilter,
  exactFilter,
  MOVED_ANCHOR,
  pageStatement,
  takePage,
  UNUSABLE_CURSOR,
  type Page,
  type PageAnchor,
  type PageQuery,
  type PageStatementRow,
  type SortColumn,
} from "./catalog-page.js";
import {
  API_KEY_MANAGE_ROLE,
  ApiKeyAuthorizationError,
  assertMayCreateIntegration,
  assertMayIssueProfileKey,
  PROFILE_ISSUE_ROLE,
  INTEGRATION_KEY_CREATE_ROLE,
  assertMayGrantRoles,
  assertMayManageApiKeys,
  type CeilingSession,
} from "./ceiling.js";
import { invalidateIntegrationToken } from "./exchange.js";
import { appendScopedEntityEventInTransaction } from "../../platform/entity-events.js";
import { mintApiKey } from "./format.js";
import { KeycloakAdmin } from "./keycloak-admin.js";
import {
  resolveCredentialExpiry,
  type CredentialLifetimePolicy,
} from "./lifetime.js";
import { parseRoleSubset } from "./store.js";
import {
  ApiKeyRestrictionInputError,
  normalizeAllowedEndpoints,
  normalizeAllowedIps,
  normalizeAllowedOrigins,
  storedList,
} from "./restrictions.js";

export type ProvisioningSession = CeilingSession & {
  tenantId: string;
  userId: string;
  issuer?: string;
  groups?: readonly string[];
};

export type { CeilingSession };

export type ApiKeyServiceDeps = {
  db: OpenShapeForgeDatabase;
  keyring: SecretKeyring;
  admin: KeycloakAdmin;
  /** The Keycloak client entity roles live on (`erp-provider` in the shipped realm). */
  entityRoleClientId: string;
  /**
   * The deployment's credential lifetime rule (lifetime.ts). Required, not
   * optional with a permissive fallback: every minting surface resolves it
   * from the one provisioning configuration, so a surface added later cannot
   * mint outside the host's rule by forgetting to pass it.
   */
  lifetime: CredentialLifetimePolicy;
};

export class ApiKeyProvisioningError extends Error {
  readonly code = "API_KEY_PROVISIONING_FAILED";
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyProvisioningError";
  }
}

export class ApiKeyNotFoundError extends Error {
  readonly code = "NOT_FOUND";
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyNotFoundError";
  }
}

export class ApiKeyValidationError extends Error {
  readonly code = "VALIDATION";
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ApiKeyValidationError";
  }
}

/**
 * The longest display name the catalog's OPERATIONS accept, in Unicode code
 * points: the `maxLength` every `displayName` in
 * `config/authoring/operations/api-key-integrations.yaml` is authored with,
 * named here so a test can pin the two together.
 *
 * It is declared, not enforced below, and that is deliberate. Operations are
 * the canonical contract and the dispatcher applies this bound before a
 * handler runs; the REST and GraphQL mounts, however, have been reaching these
 * same functions since before the Operations existed, and they accept a name
 * of any length — a `String!` and a `typeof body.displayName === "string"`.
 * Enforcing 200 code points here would narrow both of those published
 * contracts, silently, as a side effect of a listing being added.
 *
 * Nothing downstream needs the bound either, which is what makes leaving it to
 * the Operation safe rather than merely compatible:
 *
 *   - the realm's copy of the name is cut to what `CLIENT.NAME` holds
 *     (`keycloak-admin.ts`, `realmClientName`), so a long name provisions;
 *   - the cursor carries the row's ID and not its name
 *     (`operations/api-key-cursor.ts`), so a long name pages.
 *
 * Code points, because that is what `maxLength` counts — 200 emoji are 200
 * characters to the schema and 400 UTF-16 units to JavaScript.
 */
export const MAX_DISPLAY_NAME_LENGTH = 200;

/**
 * The display name as it will be stored: trimmed, and present.
 *
 * Trimmed for every surface, because a name that is only whitespace is absent
 * whichever surface sent it and `minLength: 1` cannot see that. Bounded by
 * none of them — see {@link MAX_DISPLAY_NAME_LENGTH}.
 */
function displayNameOrThrow(value: string, subject: string): string {
  const name = value.trim();
  if (name === "") {
    throw new ApiKeyNotFoundError(`${subject} needs a display name.`);
  }
  return name;
}

/**
 * A subset is a narrowing or it is absent. An EMPTY subset is neither: the
 * store reads `[]` back as "no narrowing recorded" (store.ts, parseRoleSubset),
 * so accepting it here would mint an unrestricted key from a request that
 * looked like the most restricted one possible. Refused instead.
 */
function roleSubsetOrThrow(subset: string[] | null | undefined): string[] | null {
  if (subset === undefined || subset === null) return null;
  const roles = [...new Set(subset.map((role) => role.trim()).filter(Boolean))];
  if (roles.length === 0) {
    throw new ApiKeyValidationError(
      "roleSubset must name at least one role, or be omitted for the integration's full role set.",
    );
  }
  return roles;
}

/**
 * The one place a minted credential's expiry is decided, for every surface.
 *
 * The rule itself lives in lifetime.ts; this turns its refusal into the
 * validation error the three transports already map to 400.
 */
function expiryFrom(
  requested: number | null | undefined,
  policy: CredentialLifetimePolicy,
  now: Date,
): Date | null {
  const verdict = resolveCredentialExpiry(requested, policy, now);
  if ("refused" in verdict) throw new ApiKeyValidationError(verdict.refused);
  return verdict.expiresAt;
}

export type CreateIntegrationInput = {
  displayName: string;
  /** Roles to grant the integration's service account. Bounded by the ceiling. */
  roles: string[];
  /**
   * null → never expires; omitted → the deployment's default. Both are
   * answered by the deployment's lifetime policy, which may refuse the first
   * outright (lifetime.ts).
   */
  expiresInDays?: number | null;
  /** Optional narrowing for the first key. null → the integration's full role set. */
  roleSubset?: string[] | null;
  /** Optional network allowlist (IP addresses and CIDR ranges); restrictions.ts. */
  allowedIps?: string[] | null;
  /** Optional web sites; non-empty makes the keys browser keys; restrictions.ts. */
  allowedOrigins?: string[] | null;
  /** The endpoints a browser key may call; empty means none; restrictions.ts. */
  allowedEndpoints?: string[] | null;
};

export type CreatedApiKey = {
  integrationId: string;
  keyId: string;
  /** The credential. Returned exactly once — it is not recoverable afterwards. */
  token: string;
  expiresAt: Date | null;
};

/**
 * What creating an integration returns: the credential, and the integration's
 * own metadata as the row reads once it is live.
 *
 * The metadata comes from the SAME transaction that inserts the key, and is
 * not left for the caller to read back. The read-back is what made this
 * unsafe: the plaintext credential exists exactly once, in this return value,
 * so any step between minting it and handing it over can fail and lose it.
 * The caller then reports a failure for work that committed, and a retry
 * provisions a second realm client and a second credential.
 *
 * These are the row's values, not an echo of the input: the service trims the
 * display name and flips the status, which is why a caller wanted a read in
 * the first place.
 */
export type CreatedIntegration = CreatedApiKey & {
  integration: {
    displayName: string;
    status: IntegrationStatus;
    grantedRoles: string[];
    allowedIps: string[];
    allowedOrigins: string[];
    allowedEndpoints: string[];
    createdAt: Date;
    updatedAt: Date;
  };
};

/**
 * Create an integration and its first key.
 *
 * The Keycloak clientId is derived, not chosen: `osf-int-<uuid>`. A
 * customer-supplied identifier would be an injection surface into the realm's
 * namespace, and would let one tenant squat on a name another expects.
 */
export async function createIntegration(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: CreateIntegrationInput,
  now: Date = new Date(),
): Promise<CreatedIntegration> {
  assertMayCreateIntegration(session);
  const roleSubset = roleSubsetOrThrow(input.roleSubset);
  assertMayCreateIntegration(session, [...input.roles, ...(roleSubset ?? [])]);
  const expiresAt = expiryFrom(input.expiresInDays, deps.lifetime, now);
  const credential = { ...mintApiKey(), keyId: randomUUID(), roleSubset, expiresAt };
  const integration = await provisionIntegration(deps, session, input, credential, now);
  return { ...integration, keyId: credential.keyId, token: credential.token, expiresAt };
}

function assertMayManageIntegrationProfiles(session: ProvisioningSession): void {
  assertMayManageApiKeys(session);
  if (!session.roles.includes(SECURITY_MANAGE)) {
    throw new ApiKeyAuthorizationError("Organization security management permission is required to configure API key profiles.");
  }
}

export async function createIntegrationProfile(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: Omit<CreateIntegrationInput, "roles" | "roleSubset" | "expiresInDays">,
  now: Date = new Date(),
): Promise<{ integrationId: string; displayName: string }> {
  assertMayManageIntegrationProfiles(session);
  const created = await provisionIntegration(deps, session, { ...input, roles: [] }, null, now, input.allowedEndpoints != null);
  return { integrationId: created.integrationId, displayName: created.integration.displayName };
}

async function provisionIntegration(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: CreateIntegrationInput,
  credential: (ReturnType<typeof mintApiKey> & Pick<CreatedApiKey, "keyId" | "expiresAt"> & {
    roleSubset: string[] | null;
  }) | null,
  now: Date,
  scopedProfile = false,
): Promise<Pick<CreatedIntegration, "integrationId" | "integration">> {
  if (input.roles.length === 0 && !deps.admin.hasApiAudience) {
    throw new ApiKeyValidationError("Role-free integrations require a configured API verifier audience.");
  }

  const displayName = displayNameOrThrow(input.displayName, "An integration");
  const restrictions = restrictionsOrThrow(input);
  const integrationId = randomUUID();
  const keycloakClientId = `osf-int-${integrationId}`;

  // 1. Intent, recorded before anything external happens — and COMMITTED
  //    before it, which is what `independent` buys. Nested inside a canonical
  //    Operation this row would otherwise be rolled back together with the
  //    step that failed, leaving the realm client step 2 may have created with
  //    nothing on record: no `keycloak_client_id` anywhere, so reconcile.ts
  //    could neither finish nor sweep it. Its own transaction keeps the
  //    'pending' row the stalled-attempt sweep is built on.
  await withSession(deps, session, async (trx) => {
    await sql`
      insert into platform.api_key_integrations
        (id, tenant_id, display_name, keycloak_client_id, status, granted_roles,
         allowed_ips, allowed_origins, allowed_endpoints, scoped_profile, created_by, created_at, updated_at)
      values
        (${integrationId}, ${session.tenantId}, ${displayName}, ${keycloakClientId},
         'pending', ${jsonbLiteral(input.roles)}, ${storedRestriction(restrictions.allowedIps)},
         ${storedRestriction(restrictions.allowedOrigins)}, ${storedRestriction(restrictions.allowedEndpoints)}, ${scopedProfile},
         ${session.userId}, ${now}, ${now})
    `.execute(trx);
  }, { independent: true });

  // 2. The realm. Anything that throws here leaves a 'pending' row behind, which
  //    is the intended failure mode rather than an accident.
  let provisioned;
  try {
    provisioned = await deps.admin.createServiceAccountClient(keycloakClientId, displayName);
    await deps.admin.setServiceAccountTenant(provisioned.serviceAccountUserId, session.tenantId);
    await deps.admin.grantClientRoles(
      provisioned.serviceAccountUserId,
      deps.entityRoleClientId,
      input.roles,
    );
  } catch (error) {
    throw new ApiKeyProvisioningError(
      `Could not provision the identity for "${displayName}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // 3. Commit the credential and flip the integration live, in ONE transaction:
  //    regular integrations start with their first key and profiles start
  //    without any credentials or approved issuers.
  const encrypted = encryptSecret(
    deps.keyring,
    integrationId,
    "clientSecret",
    provisioned.clientSecret,
  );

  //    The activation RETURNS the row, so the metadata a caller reports comes
  //    out of this transaction with the credential rather than from a second
  //    read after it — see CreatedApiKey.integration.
  //
  //    It is also FENCED on the attempt it is finishing. Between step 1 and
  //    here the row is visible and committed, so an administrator can disable
  //    it mid-flight — and an unconditional `set status = 'active'` would
  //    quietly undo that disable and then mint a credential under it. So this
  //    takes the integration lock `issueKey` and `disableIntegration` share,
  //    requires the row to still be the 'pending' attempt this call recorded,
  //    and repeats that requirement in the UPDATE itself.
  const activated = await withSession(deps, session, async (trx) => {
    const locked = await lockIntegration(trx, session.tenantId, integrationId);
    // Either the row was removed, or a disable (or anything else) has moved it
    // out of 'pending'. Both mean this attempt no longer owns the integration:
    // return rather than throw. When called inside an Operation, the outer
    // transaction still holds this lock until the caller unwinds.
    if (!locked || locked.status !== "pending") {
      return { fenced: locked?.status ?? "absent", rowExists: Boolean(locked) } as const;
    }

    const updated = await sql<{
      display_name: string;
      status: string;
      granted_roles: unknown;
      allowed_ips: unknown;
      allowed_origins: unknown;
      allowed_endpoints: unknown;
      created_at: Date;
      updated_at: Date;
    }>`
      update platform.api_key_integrations
         set status = 'active',
             client_secret_ciphertext = ${encrypted.ciphertext},
             client_secret_key_id = ${encrypted.keyId},
             client_secret_algorithm = ${encrypted.algorithm},
             approved_issuer_identity_ids = ${credential ? sql`null` : sql`'[]'::jsonb`},
             updated_at = ${now}
       where id = ${integrationId}
         and tenant_id = ${session.tenantId}
         and status = 'pending'
      returning display_name, status, granted_roles, allowed_ips, allowed_origins, allowed_endpoints,
                created_at, updated_at
    `.execute(trx);

    const row = updated.rows[0];
    // Unreachable while the lock above is held — nothing can change the status
    // between the two statements — but the fence is what decides, not the
    // lock, so its verdict is handled rather than assumed.
    if (!row) return { fenced: "absent", rowExists: true } as const;

    if (credential) {
      await insertKeyRow(trx, {
        keyId: credential.keyId,
        tenantId: session.tenantId,
        integrationId,
        lookupId: credential.lookupId,
        secretHash: credential.secretHash,
        displayName,
        roleSubset: credential.roleSubset,
        expiresAt: credential.expiresAt,
        createdBy: session.userId,
        now,
      });
    }
    return { row };
  });

  if ("fenced" in activated) {
    // Nothing was activated and nothing was minted, so the credential above
    // was never handed out — but the realm client of step 2 exists. Record
    // that it must not, THEN try to delete it: the delete is best effort, and
    // what makes a failed one recoverable is that a row still names the
    // client. An already disabled row is itself that durable record.
    // An existing row already names the client; rewriting it independently
    // would wait on the outer Operation transaction's own row lock. The
    // reconciler sweeps non-pending rows lacking a client secret.
    if (!activated.rowExists) {
      await recordAbandonedAttempt(deps, session, {
        integrationId,
        keycloakClientId,
        displayName,
        roles: input.roles,
        now,
      });
    }
    await discardRealmClient(deps, keycloakClientId);
    throw new ApiKeyNotFoundError(
      `The integration "${displayName}" was ${
        activated.fenced === "absent" ? "removed" : activated.fenced
      } while it was being provisioned, so nothing was activated and no credential was issued.`,
    );
  }

  return {
    integrationId,
    integration: {
      displayName: activated.row.display_name,
      status: integrationStatus(activated.row.status),
      grantedRoles: grantedRolesOf(activated.row.granted_roles),
      allowedIps: storedList(activated.row.allowed_ips),
      allowedOrigins: storedList(activated.row.allowed_origins),
      allowedEndpoints: storedList(activated.row.allowed_endpoints),
      createdAt: activated.row.created_at,
      updatedAt: activated.row.updated_at,
    },
  };
}

/**
 * Leave a row that NAMES the realm client step 2 created, before anything
 * tries to delete it.
 *
 * This is what makes the compensation below recoverable rather than merely
 * attempted. `reconcile.ts` finds an orphaned client through the row that
 * carries its derived `keycloak_client_id`, so the row has to be there — and
 * for two of the fence's three verdicts it already is:
 *
 *   - 'disabled' — the ordinary case. A disable committed the row into exactly
 *     the never-activated state the sweep looks for, so this is a no-op bar
 *     the timestamp.
 *   - 'absent' — the row was deleted out from under the attempt. Nothing names
 *     the client any more, so a failed delete would orphan a confidential
 *     client with roles granted, past every later run. The row is written
 *     again, as the record of an attempt that was made: 'disabled', with no
 *     client secret and no key under it, so it authenticates nothing. It is a
 *     cleanup record, not a restored integration — and leaving a swept
 *     attempt's row behind is what `sweepStalled` does for the same reason.
 *   - anything else — a status this version does not write. Treated as the
 *     never-activated attempt it is, so a status added later cannot make the
 *     orphan invisible by default.
 *
 * `client_secret_ciphertext is null` is the guard on the update, and it is the
 * one that matters: it is also what "never activated" means to the reconciler,
 * so this can only ever move a row that was never live, and can never disable
 * or re-enable an integration that was.
 *
 * Its own transaction, like the intent row of step 1 — the caller's answer is
 * already decided, and this has to outlive it.
 */
async function recordAbandonedAttempt(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  attempt: {
    integrationId: string;
    keycloakClientId: string;
    displayName: string;
    roles: string[];
    now: Date;
  },
): Promise<void> {
  try {
    await withSession(deps, session, async (trx) => {
      await sql`
        insert into platform.api_key_integrations
          (id, tenant_id, display_name, keycloak_client_id, status, granted_roles,
           created_by, created_at, updated_at)
        values
          (${attempt.integrationId}, ${session.tenantId}, ${attempt.displayName},
           ${attempt.keycloakClientId}, 'disabled', ${jsonbLiteral(attempt.roles)},
           ${session.userId}, ${attempt.now}, ${attempt.now})
        on conflict (id) do update
           set status = 'disabled', updated_at = ${attempt.now}
         where platform.api_key_integrations.client_secret_ciphertext is null
      `.execute(trx);
    }, { independent: true });
  } catch {
    // Best effort, like the delete below, and for the same reason: the
    // caller's answer is already decided and a database that cannot be
    // reached must not turn it into a different, misleading failure. The
    // delete is still attempted.
  }
}

/**
 * Undo step 2 after the activation refused to finish the attempt.
 *
 * Best effort on purpose. The caller's answer is already decided — the
 * integration they asked for is not theirs to activate — and a realm that
 * cannot be reached must not turn that into a different, misleading failure.
 * What is NOT best effort is that the orphan stays findable: the row written
 * just above keeps the derived `keycloak_client_id`, and `reconcile.ts` sweeps
 * a never-activated integration whose realm client still exists, so a delete
 * that fails here is retried there rather than forgotten.
 */
async function discardRealmClient(
  deps: ApiKeyServiceDeps,
  keycloakClientId: string,
): Promise<void> {
  try {
    await deps.admin.deleteClient(keycloakClientId);
  } catch {
    // Left to the reconciler, as described above.
  }
}

function requiresScopedProfile(session: ProvisioningSession): boolean {
  return session.roles.includes(PROFILE_ISSUE_ROLE) && !session.roles.includes(INTEGRATION_KEY_CREATE_ROLE)
    && !session.roles.includes(API_KEY_MANAGE_ROLE);
}

/**
 * Take the integration's row lock, tenant-fenced, before deciding anything
 * about the keys under it.
 *
 * This is the serialization point `createIntegration`'s activation, `issueKey`,
 * `updateIntegrationRoles` and `disableIntegration` SHARE, and sharing it is
 * the whole point. Without it
 * two of them interleave into a credential nobody asked for: disable reads the
 * integration, revokes the keys
 * it can see and commits, while a concurrent issue — which read the same
 * integration as 'active' before that commit — inserts a key afterwards. The
 * result is a live credential under a disabled parent, which the exchange path
 * then has to be trusted to notice. With both statements taking this lock
 * first, in this order (integration, then its keys), one of the two waits and
 * then sees the other's committed status: a disable that lands first makes the
 * issue a NOT_FOUND, and an issue that lands first has its key revoked by the
 * disable.
 *
 * `for update` is on the integration row only. RLS already confines the row to
 * the caller's tenant; the explicit `tenant_id` predicate is the same
 * defense-in-depth the generated engine applies, and it keeps the lock from
 * ever being taken on another tenant's row even if a policy were relaxed.
 */

type LockedIntegration = {
  id: string;
  status: string;
  granted_roles: unknown;
  keycloak_client_id: string;
  approved_issuer_identity_ids: unknown;
  scoped_profile: boolean;
};

async function lockIntegration(
  trx: unknown,
  tenantId: string,
  integrationId: string,
): Promise<LockedIntegration | undefined> {
  const found = await sql<LockedIntegration>`
    select id, status, granted_roles, keycloak_client_id, approved_issuer_identity_ids, scoped_profile
      from platform.api_key_integrations
     where id = ${integrationId}
       and tenant_id = ${tenantId}
     limit 1
     for update
  `.execute(trx as never);
  return found.rows[0];
}

/** Account ids come from the membership, while authentication uses its verified issuer and subject. */
function approvedIssuer(
  session: ProvisioningSession,
  approvedIds: RawBuilder<unknown>,
) {
  return sql`exists (
    select 1
      from platform.identity_relations membership
      join platform.identities identity on identity.id = membership.identity_id
     where membership.tenant_id = ${session.tenantId}
       and membership.status = 'linked'
       and not membership.access_blocked
       and identity.issuer = ${session.issuer ?? null}
       and identity.subject = ${session.userId}
       and ${approvedIds} @> jsonb_build_array(identity.id)
  )`;
}

export async function listApprovedIntegrations(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  query: { first?: number; after?: string },
): Promise<{ integrations: { integrationId: string; displayName: string }[]; nextCursor: string | null }> {
  assertMayIssueProfileKey(session);
  const first = boundedFirst(query.first ?? 25);
  return withSession(deps, session, async (trx) => {
    const result = await sql<{ integrationId: string; displayName: string }>`
      select i.id as "integrationId", i.display_name as "displayName"
        from platform.api_key_integrations i
       where i.tenant_id = ${session.tenantId}
         and i.status = 'active'
         and i.granted_roles = '[]'::jsonb
         and (${!requiresScopedProfile(session)} or i.scoped_profile)
         and ${approvedIssuer(session, sql`i.approved_issuer_identity_ids`)}
         ${query.after ? sql`and i.id > ${query.after}::uuid` : sql``}
       order by i.id
       limit ${first + 1}
    `.execute(trx);
    const integrations = result.rows.slice(0, first);
    return {
      integrations,
      nextCursor: result.rows.length > first ? integrations.at(-1)!.integrationId : null,
    };
  });
}

export async function updateIntegrationIssuers(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: { integrationId: string; approveAccountIds: string[]; removeAccountIds: string[] },
  now = new Date(),
): Promise<string[]> {
  assertMayManageIntegrationProfiles(session);
  const approve = [...new Set(input.approveAccountIds.map(id => id.toLowerCase()))];
  const remove = new Set(input.removeAccountIds.map(id => id.toLowerCase()));
  if (approve.some(id => remove.has(id))) {
    throw new ApiKeyValidationError("An account cannot be approved and removed in the same change.");
  }
  return withSession(deps, session, async (trx) => {
    const integration = await lockIntegration(trx, session.tenantId, input.integrationId);
    if (integration?.status !== "active" || !Array.isArray(integration.approved_issuer_identity_ids)) {
      throw new ApiKeyNotFoundError("No such active integration profile.");
    }
    const previous = storedList(integration.approved_issuer_identity_ids);
    const accountIds = [...new Set([...previous.filter(id => !remove.has(id)), ...approve])].sort();
    if (accountIds.length > 100) throw new ApiKeyValidationError("A profile may have at most 100 approved issuers.");
    const eligible = await sql<{ id: string }>`
      select identity_id as id from platform.identity_relations
       where tenant_id = ${session.tenantId}
         and identity_id = any(${postgresArrayLiteral(approve)}::uuid[])
         and status = 'linked'
         and not access_blocked
    `.execute(trx);
    if (eligible.rows.length !== approve.length) {
      throw new ApiKeyValidationError("Each approved issuer must have an active linked account in this organization.");
    }
    if (accountIds.length === previous.length && accountIds.every((id, index) => id === previous[index])) {
      return accountIds;
    }
    await sql`
      update platform.api_key_integrations
         set approved_issuer_identity_ids = ${jsonbLiteral(accountIds)}, updated_at = ${now}
       where tenant_id = ${session.tenantId} and id = ${input.integrationId}
    `.execute(trx);
    await appendScopedEntityEventInTransaction(trx, {
      aggregateType: API_KEY_INTEGRATION_AGGREGATE,
      aggregateId: input.integrationId,
      eventType: "api_key_integration_issuers_changed",
      payload: { previousAccountIds: previous, accountIds, actor: session.userId },
    });
    return accountIds;
  });
}

export type IssueKeyInput = {
  integrationId: string;
  displayName: string;
  expiresInDays?: number | null;
  roleSubset?: string[] | null;
};

/**
 * Issue an additional key against an existing integration — the rotation
 * primitive. Two keys live at once, the old one is revoked after the external
 * party has cut over.
 *
 * The ceiling applies to what the KEY WILL HOLD, not just to creation: with a
 * subset that is the subset, without one it is the integration's full granted
 * set — a caller who has since lost a role the integration holds may not mint
 * a fresh key carrying it. Checking it here is what keeps `update`-shaped
 * paths from being the weak one.
 */
export async function issueKey(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: IssueKeyInput,
  now: Date = new Date(),
): Promise<CreatedApiKey> {
  const manager = session.roles.includes(API_KEY_MANAGE_ROLE);
  if (manager) assertMayManageApiKeys(session);
  else assertMayIssueProfileKey(session);
  const roleSubset = roleSubsetOrThrow(input.roleSubset);
  if (!manager && roleSubset) {
    throw new ApiKeyAuthorizationError("An approved integration credential uses the profile's operation grants.");
  }
  // Trimmed only. A credential's name is a label on a row the caller already
  // identified by its integration, so an empty one is not an ambiguity — and
  // the REST and GraphQL mounts have been storing it that way since before
  // these Operations existed (REST even substitutes "rotated" when the field
  // is absent, so an explicit empty string is the caller's own choice). The
  // Operation's `minLength: 1` is what asks for more than that, on the surface
  // that declares it. An integration's name is checked instead, because that
  // one names the realm client and the row everything else is addressed by.
  const displayName = input.displayName.trim();

  const minted = mintApiKey();
  const keyId = randomUUID();
  const expiresAt = expiryFrom(input.expiresInDays, deps.lifetime, now);

  await withSession(deps, session, async (trx) => {
    const parent = await lockIntegration(trx, session.tenantId, input.integrationId);
    if (!parent || parent.status !== "active") {
      throw new ApiKeyNotFoundError(manager ? "No such active integration." : "No such approved integration.");
    }
    if (Array.isArray(parent.approved_issuer_identity_ids)) {
      if ((requiresScopedProfile(session) && !parent.scoped_profile) || !Array.isArray(parent.granted_roles) || parent.granted_roles.length !== 0) {
        throw new ApiKeyNotFoundError("No such approved integration.");
      }
      const approval = await sql<{ approved: boolean }>`
        select ${approvedIssuer(session, jsonbLiteral(parent.approved_issuer_identity_ids))} as approved
      `.execute(trx);
      if (!approval.rows[0]?.approved) throw new ApiKeyNotFoundError("No such approved integration.");
      if (roleSubset) {
        throw new ApiKeyAuthorizationError("An approved integration credential uses the profile's operation grants.");
      }
    } else if (manager) {
      assertMayGrantRoles(session, roleSubset ?? (parseRoleSubset(parent.granted_roles) ?? []));
    } else {
      throw new ApiKeyNotFoundError("No such approved integration.");
    }

    await insertKeyRow(trx, {
      keyId,
      tenantId: session.tenantId,
      integrationId: input.integrationId,
      lookupId: minted.lookupId,
      secretHash: minted.secretHash,
      displayName,
      roleSubset,
      expiresAt,
      createdBy: session.userId,
      now,
    });
  });

  return { integrationId: input.integrationId, keyId, token: minted.token, expiresAt };
}

export type ListedKey = {
  id: string;
  integrationId: string;
  integrationName: string;
  displayName: string;
  roleSubset: string[] | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
};

type KeyRow = {
  id: string;
  integration_id: string;
  integration_name: string;
  display_name: string;
  role_subset: unknown;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
};

/** The columns a management read may select. No secret_hash, no lookup_id. */
const KEY_METADATA_COLUMNS = sql`
  k.id, k.integration_id, i.display_name as integration_name,
  k.display_name, k.role_subset, k.created_at, k.expires_at,
  k.revoked_at, k.last_used_at
`;

/**
 * A credential's lifecycle status, as ONE expression.
 *
 * It is derived rather than stored, so it has to be derived in the database:
 * deriving it afterwards would mean filtering and sorting a page that was
 * already cut, which is how an "active only" list ends up a page short. `now`
 * is bound once per request, so the sort, the filter and the keyset all agree
 * about where the expiry boundary is even if the request spans it.
 */
function credentialStatusExpr(now: Date) {
  return sql`case
    when k.revoked_at is not null then 'revoked'
    when k.expires_at is not null and k.expires_at <= ${now} then 'expired'
    else 'active'
  end`;
}

export type CredentialSortField =
  | "displayName" | "status" | "createdAt" | "expiresAt" | "lastUsedAt";

function credentialSort(field: CredentialSortField, now: Date): SortColumn {
  switch (field) {
    case "status": return { expr: credentialStatusExpr(now) };
    case "createdAt": return { expr: sql`k.created_at`, cast: "timestamptz" };
    case "expiresAt": return { expr: sql`k.expires_at`, cast: "timestamptz" };
    case "lastUsedAt": return { expr: sql`k.last_used_at`, cast: "timestamptz" };
    // Case-insensitive, and the same expression the cursor value is rendered
    // from, so paging by name is not sensitive to the display casing.
    default: return { expr: sql`lower(k.display_name)` };
  }
}

function listedKey(row: KeyRow): ListedKey {
  return {
    id: row.id,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    displayName: row.display_name,
    roleSubset: parseRoleSubset(row.role_subset),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

/**
 * List the tenant's keys, or those of one integration.
 *
 * The join through `api_key_integrations` is deliberate: that table carries the
 * tenant policy, so the join is what confines the result set even though
 * `api_keys` has no policy of its own.
 *
 * `integrationId` is a SUBJECT BINDING, not a filter the caller may widen: it
 * is matched alongside the tenant predicate, so naming another tenant's
 * integration yields an empty page rather than its keys.
 *
 * Unpaged, and kept that way: the existing REST and GraphQL surfaces return
 * the whole set and changing that would break their published contracts. The
 * canonical catalog Operations use {@link pageKeys} instead.
 */
export async function listKeys(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  scope: { integrationId?: string } = {},
): Promise<ListedKey[]> {
  assertMayManageApiKeys(session);

  return withSession(deps, session, async (trx) => {
    const result = await sql<KeyRow>`
      select ${KEY_METADATA_COLUMNS}
        from platform.api_keys k
        join platform.api_key_integrations i on i.id = k.integration_id
       where k.tenant_id = ${session.tenantId}
         ${scope.integrationId === undefined
           ? sql``
           : sql`and k.integration_id = ${scope.integrationId}`}
       order by k.created_at desc
    `.execute(trx);

    return result.rows.map(listedKey);
  });
}

/** How many rows one page may carry, whatever a caller asks for. */
export const MAX_PAGE_SIZE = 100;

function boundedFirst(first: number): number {
  if (!Number.isFinite(first)) return 1;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(first)));
}

/**
 * Refuse the cursor, or let the page it was read with stand.
 *
 * The anchor's verdict comes out of the page's OWN statement
 * (`catalog-page.ts`, `pageStatement`), so it is read under the snapshot the
 * page was cut from rather than one statement earlier. That is what makes the
 * two refusals below mean anything: checked separately, the anchor could move
 * after its digest matched and before the page was selected, and the page
 * would then resume after the row's new value — handing back the row the
 * caller was just given as the end of the previous page, or skipping rows.
 *
 * No row of this set answering to the anchor means the cursor is unusable: an
 * anchor outside this set, which a forged id, another tenant's id and a row
 * removed out from under the caller all look like. Refused as a client error
 * rather than resumed from a guess.
 *
 * A row whose sort value no longer digests to what the cursor carries is the
 * other refusal: the anchor is still a row of this set, but it has MOVED in
 * the order, so resuming after its current value would end the walk early or
 * repeat rows the caller already has (`catalog-page.ts`, `sortValueDigest`).
 * Reported as {@link MOVED_ANCHOR}, which is distinguishable because it only
 * ever concerns a row this caller just read. Both digests come out of the same
 * SQL expression, so there is no second implementation of it to drift.
 */
function assertAnchorStood(
  row: PageStatementRow | undefined,
  anchor: PageAnchor | undefined,
): void {
  if (!anchor) return;
  if (!row?.anchor_found) throw new ApiKeyValidationError(UNUSABLE_CURSOR);
  if (row.anchor_digest !== anchor.value) throw new ApiKeyValidationError(MOVED_ANCHOR);
}

export type ListedKeyPage = Page<ListedKey>;

/**
 * One keyset page of the credentials under ONE integration.
 *
 * The integration is required rather than optional: a credential page is
 * always read in the context of its parent, and requiring it keeps the cursor
 * from ever addressing a row outside the subject it was issued for. Both the
 * tenant and the integration are predicates on every statement here, so
 * neither a forged cursor nor a tampered sort can widen the set — the worst a
 * tampered cursor can do is move the resume point inside a set the caller was
 * already entitled to read.
 */
export async function pageKeys(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  scope: { integrationId: string },
  query: PageQuery<CredentialSortField>,
  now: Date = new Date(),
): Promise<ListedKeyPage> {
  assertMayManageApiKeys(session);

  const first = boundedFirst(query.first);
  const column = credentialSort(query.sortField, now);
  const status = credentialStatusExpr(now);

  return withSession(deps, session, async (trx) => {
    // The fence, written once as a fragment so the count can never drift from
    // the page it describes.
    const fence = sql`
      k.tenant_id = ${session.tenantId}
        and k.integration_id = ${scope.integrationId}
        ${containsFilter(sql`k.display_name`, query.displayName)}
        ${exactFilter(status, query.status)}
    `;

    // One statement: the count, the anchor's verdict and the rows, under one
    // snapshot (`catalog-page.ts`, `pageStatement`). The anchor's fence leaves
    // the FILTERS out on purpose — the anchor only has to be a row of this
    // subject, and a name edited out of the filter since the cursor was issued
    // is still a definite point in the order.
    const result = await sql<KeyRow & { sort_digest: string } & PageStatementRow>`
      ${pageStatement({
        column,
        id: sql`k.id`,
        direction: query.sortDirection,
        first,
        from: sql`platform.api_keys k`,
        pageFrom: sql`
          platform.api_keys k
          join platform.api_key_integrations i on i.id = k.integration_id`,
        fence,
        columns: KEY_METADATA_COLUMNS,
        ...(query.after
          ? {
            anchor: {
              cursor: query.after,
              fence: sql`
                k.tenant_id = ${session.tenantId}
                  and k.integration_id = ${scope.integrationId}
                  and k.id = ${query.after.id}`,
            },
          }
          : {}),
      })}
    `.execute(trx);

    assertAnchorStood(result.rows[0], query.after);
    const page = takePage(result.rows, first);
    return { ...page, rows: page.rows.map(listedKey) };
  });
}

/**
 * One key by id, bound to the integration it was issued under.
 *
 * Both identifiers are predicates: a key id that exists but belongs to another
 * integration is reported as absent, so the nested read cannot be used to walk
 * out of the integration it was opened on.
 */
export async function getKey(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  target: { keyId: string; integrationId: string },
): Promise<ListedKey> {
  assertMayManageApiKeys(session);

  return withSession(deps, session, async (trx) => {
    const result = await sql<KeyRow>`
      select ${KEY_METADATA_COLUMNS}
        from platform.api_keys k
        join platform.api_key_integrations i on i.id = k.integration_id
       where k.tenant_id = ${session.tenantId}
         and k.id = ${target.keyId}
         and k.integration_id = ${target.integrationId}
       limit 1
    `.execute(trx);

    const row = result.rows[0];
    if (!row) throw new ApiKeyNotFoundError("No such key.");
    return listedKey(row);
  });
}

/** What a reader may see as an integration's status. */
export type IntegrationStatus = "pending" | "active" | "disabled";

/**
 * The status the row carries, narrowed.
 *
 * Anything outside the three known words reads as 'pending' — the state that
 * authenticates nothing — so an unrecognised value can never be mistaken for
 * 'active'.
 */
function integrationStatus(value: unknown): IntegrationStatus {
  return value === "active" || value === "disabled" ? value : "pending";
}

/** An absent or malformed array is no roles, never "every role". */
function grantedRolesOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((role): role is string => typeof role === "string")
    : [];
}

export type ListedIntegration = {
  id: string;
  displayName: string;
  status: IntegrationStatus;
  /** Roles the service account holds, as the provisioning caller authorized them. */
  grantedRoles: string[];
  /** Network allowlist; empty means any address. */
  allowedIps: string[];
  /** Web sites; non-empty means its keys are browser keys. */
  allowedOrigins: string[];
  /** Endpoints a browser key may call; empty means none. */
  allowedEndpoints: string[];
  scopedProfile?: boolean;
  createdAt: Date;
  updatedAt: Date;
  keyCount: number;
  /** Keys that are neither revoked nor past their expiry. */
  activeKeyCount: number;
};

type IntegrationRow = {
  id: string;
  display_name: string;
  status: string;
  granted_roles: unknown;
  allowed_ips: unknown;
  allowed_origins: unknown;
  allowed_endpoints: unknown;
  scoped_profile: boolean;
  created_at: Date;
  updated_at: Date;
  key_count: string | number;
  active_key_count: string | number;
};

/**
 * The integration columns a management read may select.
 *
 * The encrypted client secret is deliberately absent, and so is
 * `keycloak_client_id`: it is derived (`osf-int-<id>`) and is realm internals,
 * while `id` is the stable identifier the realm reconciler rebuilds a missing
 * client UNDER rather than replaces.
 */
function integrationMetadataColumns(now: Date) {
  return sql`
    i.id, i.display_name, i.status, i.granted_roles, i.allowed_ips, i.allowed_origins, i.allowed_endpoints, i.scoped_profile,
    i.created_at, i.updated_at,
    count(k.id) as key_count,
    count(k.id) filter (
      where k.revoked_at is null and (k.expires_at is null or k.expires_at > ${now})
    ) as active_key_count
  `;
}

export type IntegrationSortField = "displayName" | "status" | "createdAt" | "updatedAt";

function integrationSort(field: IntegrationSortField): SortColumn {
  switch (field) {
    case "status": return { expr: sql`i.status` };
    case "createdAt": return { expr: sql`i.created_at`, cast: "timestamptz" };
    case "updatedAt": return { expr: sql`i.updated_at`, cast: "timestamptz" };
    default: return { expr: sql`lower(i.display_name)` };
  }
}

function listedIntegration(row: IntegrationRow): ListedIntegration {
  return {
    id: row.id,
    displayName: row.display_name,
    status: integrationStatus(row.status),
    grantedRoles: grantedRolesOf(row.granted_roles),
    allowedIps: storedList(row.allowed_ips),
    allowedOrigins: storedList(row.allowed_origins),
    allowedEndpoints: storedList(row.allowed_endpoints),
    ...(row.scoped_profile ? { scopedProfile: true } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Postgres counts arrive as bigint, which the driver hands back as text.
    keyCount: Number(row.key_count),
    activeKeyCount: Number(row.active_key_count),
  };
}

export type ListedIntegrationPage = Page<ListedIntegration>;

/**
 * One keyset page of the caller's integrations, with each one's key counts.
 *
 * The counts come from a LEFT JOIN that is aggregated AFTER the fence and the
 * keyset have selected the page's integrations, so an account with many keys
 * pays for the page's keys and not for the tenant's. `totalCount` is a
 * separate count over `api_key_integrations` alone — counting the joined rows
 * would report keys, not integrations.
 */
export async function pageIntegrations(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  query: PageQuery<IntegrationSortField>,
  now: Date = new Date(),
): Promise<ListedIntegrationPage> {
  assertMayManageApiKeys(session);

  const first = boundedFirst(query.first);
  const column = integrationSort(query.sortField);

  return withSession(deps, session, async (trx) => {
    const fence = sql`
      i.tenant_id = ${session.tenantId}
        ${containsFilter(sql`i.display_name`, query.displayName)}
        ${exactFilter(sql`i.status`, query.status)}
    `;

    // See pageKeys: one statement, one snapshot, and the anchor resolved under
    // the tenant predicate alone — the filters are not part of what makes an
    // anchor a row of this tenant's catalog. The digest is functionally
    // dependent on the grouping key (`i.id` is the primary key), so it needs
    // no place in `group by`.
    const result = await sql<IntegrationRow & { sort_digest: string } & PageStatementRow>`
      ${pageStatement({
        column,
        id: sql`i.id`,
        direction: query.sortDirection,
        first,
        from: sql`platform.api_key_integrations i`,
        pageFrom: sql`
          platform.api_key_integrations i
          left join platform.api_keys k
            on k.integration_id = i.id and k.tenant_id = i.tenant_id`,
        fence,
        columns: integrationMetadataColumns(now),
        groupBy: sql`group by i.id`,
        ...(query.after
          ? {
            anchor: {
              cursor: query.after,
              fence: sql`i.tenant_id = ${session.tenantId} and i.id = ${query.after.id}`,
            },
          }
          : {}),
      })}
    `.execute(trx);

    assertAnchorStood(result.rows[0], query.after);
    const page = takePage(result.rows, first);
    return { ...page, rows: page.rows.map(listedIntegration) };
  });
}

/** One integration by its stable id. Absent in this tenant reads as absent. */
export async function getIntegration(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  integrationId: string,
  now: Date = new Date(),
): Promise<ListedIntegration> {
  assertMayManageApiKeys(session);

  return withSession(deps, session, async (trx) => {
    const result = await sql<IntegrationRow>`
      select ${integrationMetadataColumns(now)}
        from platform.api_key_integrations i
        left join platform.api_keys k
          on k.integration_id = i.id and k.tenant_id = i.tenant_id
       where i.tenant_id = ${session.tenantId}
         and i.id = ${integrationId}
       group by i.id
       limit 1
    `.execute(trx);

    const row = result.rows[0];
    if (!row) throw new ApiKeyNotFoundError("No such integration.");
    return listedIntegration(row);
  });
}

/**
 * Revoke a key. Idempotent, and never deletes: the row is the only evidence
 * that the credential existed and when it was last used.
 *
 * Returns the revocation instant as it now stands — the earlier one when the
 * key was already revoked, which is what makes a repeated call honest rather
 * than silently rewriting history.
 */
export async function revokeKey(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  keyId: string,
  now: Date = new Date(),
): Promise<{ id: string; revokedAt: Date }> {
  assertMayManageApiKeys(session);

  return withSession(deps, session, async (trx) => {
    const result = await sql<{ id: string; revoked_at: Date }>`
      update platform.api_keys k
         set revoked_at = coalesce(k.revoked_at, ${now})
        from platform.api_key_integrations i
       where k.id = ${keyId}
         and i.id = k.integration_id
         and k.tenant_id = ${session.tenantId}
      returning k.id, k.revoked_at
    `.execute(trx);
    const row = result.rows[0];
    if (!row) {
      throw new ApiKeyNotFoundError("No such key.");
    }
    return { id: row.id, revokedAt: row.revoked_at };
  });
}

/**
 * Disable an integration and every key under it.
 *
 * Drops the cached token as well, so the change takes effect on the next
 * request rather than at the end of the current token's 15-minute life.
 */
export async function disableIntegration(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  integrationId: string,
  now: Date = new Date(),
): Promise<{ id: string; revokedKeys: number }> {
  assertMayManageApiKeys(session);

  const revokedKeys = await withSession(deps, session, async (trx) => {
    // The same lock `issueKey` takes, in the same order, so a concurrent issue
    // either waits and then finds this integration disabled, or commits first
    // and has its key revoked below. See `lockIntegration`.
    if (!await lockIntegration(trx, session.tenantId, integrationId)) {
      throw new ApiKeyNotFoundError("No such integration.");
    }
    await sql`
      update platform.api_key_integrations
         set status = 'disabled', updated_at = ${now}
       where id = ${integrationId}
         and tenant_id = ${session.tenantId}
    `.execute(trx);

    // Only rows that were not already revoked are stamped and counted — an
    // expired key included, because expiry is not revocation. The predicate is
    // what makes a second disable report 0 instead of the whole history again.
    const revoked = await sql<{ id: string }>`
      update platform.api_keys
         set revoked_at = ${now}
       where integration_id = ${integrationId}
         and tenant_id = ${session.tenantId}
         and revoked_at is null
      returning id
    `.execute(trx);
    return revoked.rows.length;
  });

  invalidateIntegrationToken(integrationId);
  return { id: integrationId, revokedKeys };
}

/** The audit trail's name for an integration, in `platform.entity_events`. */
export const API_KEY_INTEGRATION_AGGREGATE = "ApiKeyIntegration";

type Restrictions = { allowedIps: string[]; allowedOrigins: string[]; allowedEndpoints: string[] };

/** Run a restriction validator, turning its refusal into the caller's 400. */
function validated<T>(normalize: () => T): T {
  try {
    return normalize();
  } catch (error) {
    if (error instanceof ApiKeyRestrictionInputError) throw new ApiKeyValidationError(error.message);
    throw error;
  }
}

/** Validate all three lists of a create request (restrictions.ts). */
function restrictionsOrThrow(input: {
  allowedIps?: unknown; allowedOrigins?: unknown; allowedEndpoints?: unknown;
}): Restrictions {
  return {
    allowedIps: validated(() => normalizeAllowedIps(input.allowedIps)),
    allowedOrigins: validated(() => normalizeAllowedOrigins(input.allowedOrigins)),
    allowedEndpoints: validated(() => normalizeAllowedEndpoints(input.allowedEndpoints)),
  };
}

/** An empty list is stored as NULL: one spelling for "none". */
function storedRestriction(list: readonly string[]) {
  return list.length === 0 ? null : jsonbLiteral([...list]);
}

export type UpdateIntegrationRestrictionsInput = {
  integrationId: string;
  /** The complete new network allowlist. Omitted: unchanged; empty: any address. */
  allowedIps?: string[] | null;
  /** The complete new web sites. Omitted: unchanged; empty: a server key again. */
  allowedOrigins?: string[] | null;
  /** The complete new endpoints for browser keys and explicitly scoped profiles. Omitted: unchanged; empty: none. */
  allowedEndpoints?: string[] | null;
};

/**
 * Replace where an integration's keys may be used from, and what its browser
 * keys may call. A list that is omitted keeps its current value; a list that is
 * given replaces it whole. Takes effect on the next request of every key of the
 * integration: the resolver reads the row on every request.
 */
export async function updateIntegrationRestrictions(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: UpdateIntegrationRestrictionsInput,
  now: Date = new Date(),
): Promise<ListedIntegration> {
  assertMayManageApiKeys(session);
  const given = {
    allowedIps: input.allowedIps === undefined ? undefined : validated(() => normalizeAllowedIps(input.allowedIps)),
    allowedOrigins: input.allowedOrigins === undefined ? undefined : validated(() => normalizeAllowedOrigins(input.allowedOrigins)),
    allowedEndpoints: input.allowedEndpoints === undefined
      ? undefined
      : validated(() => normalizeAllowedEndpoints(input.allowedEndpoints)),
  };
  return withSession(deps, session, async (trx) => {
    const locked = await lockIntegration(trx, session.tenantId, input.integrationId);
    if (!locked || locked.status === "pending") {
      throw new ApiKeyNotFoundError("No such integration in this organization.");
    }
    if (locked.scoped_profile) assertMayManageIntegrationProfiles(session);
    const previousRow = (await sql<{ allowed_ips: unknown; allowed_origins: unknown; allowed_endpoints: unknown }>`
      select allowed_ips, allowed_origins, allowed_endpoints
        from platform.api_key_integrations
       where id = ${input.integrationId} and tenant_id = ${session.tenantId}
    `.execute(trx)).rows[0];
    const previous: Restrictions = {
      allowedIps: storedList(previousRow?.allowed_ips),
      allowedOrigins: storedList(previousRow?.allowed_origins),
      allowedEndpoints: storedList(previousRow?.allowed_endpoints),
    };
    const next: Restrictions = {
      allowedIps: given.allowedIps ?? previous.allowedIps,
      allowedOrigins: given.allowedOrigins ?? previous.allowedOrigins,
      allowedEndpoints: given.allowedEndpoints ?? previous.allowedEndpoints,
    };
    await sql`
      update platform.api_key_integrations
         set allowed_ips = ${storedRestriction(next.allowedIps)},
             allowed_origins = ${storedRestriction(next.allowedOrigins)},
             allowed_endpoints = ${storedRestriction(next.allowedEndpoints)},
             updated_at = ${now}
       where id = ${input.integrationId}
         and tenant_id = ${session.tenantId}
    `.execute(trx);
    await appendScopedEntityEventInTransaction(trx, {
      aggregateType: API_KEY_INTEGRATION_AGGREGATE,
      aggregateId: input.integrationId,
      eventType: "api_key_integration_restrictions_changed",
      payload: { previous, ...next, scopedProfile: locked.scoped_profile, actor: session.userId },
    });
    const result = await sql<IntegrationRow>`
      select ${integrationMetadataColumns(now)}
        from platform.api_key_integrations i
        left join platform.api_keys k
          on k.integration_id = i.id and k.tenant_id = i.tenant_id
       where i.tenant_id = ${session.tenantId}
         and i.id = ${input.integrationId}
       group by i.id
       limit 1
    `.execute(trx);
    return listedIntegration(result.rows[0]!);
  });
}

export type UpdateIntegrationRolesInput = {
  integrationId: string;
  /** The complete new role set, not a delta. Bounded by the ceiling. */
  roles: string[];
};

/**
 * Replace an active integration's roles.
 *
 * The same ceiling as creation: every role in the NEW set must be held by the
 * caller. Withdrawing a role is not checked against the caller — narrowing
 * grants nothing — but keeping one is, so an administrator who has since lost
 * a role the integration holds cannot re-confirm it by saving the set.
 *
 * Postgres and Keycloak share no transaction, so the order is chosen for the
 * failure it leaves behind:
 *
 *   lock the row (and check it is live)  →  set the realm  →  record the set
 *
 * The row lock is the one `issueKey`, `disableIntegration` and creation's
 * activation share, so a concurrent disable either lands first (and this is
 * refused) or waits for this to finish. The realm is set from what it maps
 * NOW (`KeycloakAdmin.setClientRoles`), withdrawing before granting, so a
 * failure there leaves the account with no role that neither set authorized
 * and the stored roles unchanged, and a repeat converges. Once the realm has
 * moved, the row and its audit event commit in their own transaction; if that
 * fails, the realm is put back to the roles the database records
 * (`restoreRecordedRealmRoles`), and a restore the realm refuses is logged.
 *
 * Existing keys are not touched. A key carries no roles of its own — the
 * exchange turns it into the service account's token (exchange.ts) and a
 * subset is intersected with that token's roles (resolve.ts) — so the cached
 * token is dropped and every key gets the new roles on its next request. A
 * key narrowed to roles that are withdrawn keeps only the ones that remain.
 */
export async function updateIntegrationRoles(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  input: UpdateIntegrationRolesInput,
  now: Date = new Date(),
): Promise<ListedIntegration> {
  assertMayManageApiKeys(session);
  const roles = [...new Set(input.roles)];
  assertMayGrantRoles(session, roles);
  if (roles.length === 0 && !deps.admin.hasApiAudience) {
    throw new ApiKeyValidationError("Role-free integrations require a configured API verifier audience.");
  }

  /** Set once the realm holds the new set; from then on a failure must undo it. */
  let realmMoved: { serviceAccount: string } | null = null;
  try {
    // Its own transaction, like creation's intent row: the realm is about to
    // move, so the row and its audit event must commit WITH that move rather
    // than wait on whatever Operation transaction this is nested in, whose
    // later rollback would otherwise erase the record of a change the realm
    // keeps.
    return await withSession(deps, session, async (trx) => {
      const locked = await lockIntegration(trx, session.tenantId, input.integrationId);
      // A disabled or still provisioning integration answers like it does to
      // `issueKey`: there is no active integration by that id to change.
      if (!locked || locked.status !== "active") {
        throw new ApiKeyNotFoundError(
          "No such active integration. A disabled or still provisioning integration's roles cannot be changed.",
        );
      }
      if (Array.isArray(locked.approved_issuer_identity_ids)) {
        throw new ApiKeyValidationError("Configure access for integration profiles through operation and record grants.");
      }
      const previous = grantedRolesOf(locked.granted_roles);

      let changed: { added: string[]; removed: string[] };
      try {
        const serviceAccount = await deps.admin.serviceAccountUserId(locked.keycloak_client_id);
        // A role-free integration is admitted only by the API audience. A
        // client created before that mapper existed would lose its only
        // audience with its last role, so it is attached first.
        if (roles.length === 0) await deps.admin.ensureApiAudience(locked.keycloak_client_id);
        // A failed response can follow a successful remote write; compensate
        // even when setClientRoles rejects after sending the mutation.
        realmMoved = { serviceAccount };
        changed = await deps.admin.setClientRoles(serviceAccount, deps.entityRoleClientId, roles);
      } catch (error) {
        // The realm's own message names internal client and user ids and
        // admin paths; it is logged for the operator, not returned.
        console.warn(
          "[api-keys] Changing an integration's realm roles failed:",
          error instanceof Error ? error.message : String(error),
        );
        throw new ApiKeyProvisioningError(
          "The identity provider could not change this integration's roles; its recorded roles are unchanged.",
        );
      }

      await sql`
        update platform.api_key_integrations
           set granted_roles = ${jsonbLiteral(roles)}, updated_at = ${now}
         where id = ${input.integrationId}
           and tenant_id = ${session.tenantId}
      `.execute(trx);

      await appendScopedEntityEventInTransaction(trx, {
        aggregateType: API_KEY_INTEGRATION_AGGREGATE,
        aggregateId: input.integrationId,
        eventType: "api_key_integration_roles_changed",
        payload: {
          previousRoles: previous,
          grantedRoles: roles,
          // What the realm actually changed, which differs from the stored
          // difference only when the two had drifted apart.
          added: changed.added,
          removed: changed.removed,
          actor: session.userId,
        },
      });

      const result = await sql<IntegrationRow>`
        select ${integrationMetadataColumns(now)}
          from platform.api_key_integrations i
          left join platform.api_keys k
            on k.integration_id = i.id and k.tenant_id = i.tenant_id
         where i.tenant_id = ${session.tenantId}
           and i.id = ${input.integrationId}
         group by i.id
         limit 1
      `.execute(trx);
      return listedIntegration(result.rows[0]!);
    }, { independent: true });
  } catch (error) {
    // The realm moved but the row and its event did not commit: put the realm
    // back to what the database records, so the two cannot drift silently.
    const moved = realmMoved as { serviceAccount: string } | null;
    if (moved) await restoreRecordedRealmRoles(deps, session, input.integrationId, moved.serviceAccount);
    throw error;
  } finally {
    // Also after a failure: the realm may already have withdrawn roles, and a
    // cached token minted before that must not outlive it. Tokens are cached
    // under the row's roles version as well (exchange.ts), so this only
    // shortens what a committed change already retired, on this process.
    invalidateIntegrationToken(input.integrationId);
  }
}

/**
 * Best effort: make the realm hold exactly the roles the database records for
 * an integration, after a role change moved the realm and then failed to
 * commit. Taken under the integration lock and read from the committed row, so
 * a change that committed meanwhile is what the realm converges on, not the
 * set this attempt started from. A failure is logged, never thrown: the caller
 * is already reporting the original error.
 */
async function restoreRecordedRealmRoles(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  integrationId: string,
  serviceAccount: string,
): Promise<void> {
  try {
    await withSession(deps, session, async (trx) => {
      const locked = await lockIntegration(trx, session.tenantId, integrationId);
      if (!locked || locked.status !== "active") return;
      await deps.admin.setClientRoles(
        serviceAccount,
        deps.entityRoleClientId,
        grantedRolesOf(locked.granted_roles),
      );
    }, { independent: true });
  } catch (error) {
    console.error(
      `[api-keys] Could not restore the realm roles of integration ${integrationId} after a failed role change; ` +
        "its realm roles may differ from its recorded roles until the change is repeated.",
      error instanceof Error ? error.message : String(error),
    );
  }
}

type InsertKeyArgs = {
  keyId: string;
  tenantId: string;
  integrationId: string;
  lookupId: string;
  secretHash: string;
  displayName: string;
  roleSubset: string[] | null;
  expiresAt: Date | null;
  createdBy: string;
  now: Date;
};

async function insertKeyRow(trx: unknown, args: InsertKeyArgs): Promise<void> {
  await sql`
    insert into platform.api_keys
      (id, tenant_id, integration_id, lookup_id, secret_hash, display_name,
       role_subset, expires_at, created_by, created_at)
    values
      (${args.keyId}, ${args.tenantId}, ${args.integrationId}, ${args.lookupId},
       ${args.secretHash}, ${args.displayName},
       ${jsonbLiteral(args.roleSubset)},
       ${args.expiresAt}, ${args.createdBy}, ${args.now})
  `.execute(trx as never);
}

/**
 * Every management statement runs inside the caller's own tenant session, so
 * the RLS policy on `api_key_integrations` is doing real work rather than being
 * bypassed by a service-level connection.
 *
 * Which session that is depends on who called. On the REST and GraphQL mounts
 * this service IS the request, so it opens the caller's tenant session itself.
 * Inside a canonical Operation the dispatcher has ALREADY opened one — for
 * the person core verified, carrying the identity link, the audit identity and
 * the RelationGroup memberships the resolver resolved — and the right thing to
 * do is JOIN it, not open a second one beside it.
 *
 * Rebuilding a session from `ProvisioningSession` is what this used to do, and
 * it could not work nested: a rebuilt session has none of those three fields,
 * and `withDbSession` (correctly) refuses to let nested work replace the
 * active session with a different one. The effect was that a verified person
 * who actually HAS a Relation — the ordinary case for anyone who can manage
 * credentials — could not reach any writing Operation in this catalog at all.
 * So the active session is passed back verbatim; nothing about it is rebuilt,
 * widened or re-derived.
 *
 * Authorization does not come from the joined session. The ceiling has already
 * decided on `session`, the one core verified and handed the handler, and the
 * tenant and user of the active session are checked against it here — so
 * joining can only ever continue the same principal's transaction, and a
 * mismatch is this service's bug rather than something to accommodate.
 *
 * The active session's PRINCIPAL CLASS is checked for the same reason
 * (db/session.ts). The ceiling admits one carrier class — a positively
 * verified person — so an active session that the server classified as an
 * application or a service names a different principal than the one admitted,
 * however its tenant and user read. Refusing that disagreement is not a second
 * authorization rule: a class the ceiling already refused cannot arrive here,
 * so this can only fire on a wiring mistake, and it fires before any statement
 * runs rather than after a credential is minted inside the wrong transaction.
 *
 * `independent` opens a separate transaction even when nested, for the one
 * write that must be durable BEFORE an external system is touched. It still
 * runs under the same joined session.
 */
function withSession<T>(
  deps: ApiKeyServiceDeps,
  session: ProvisioningSession,
  callback: (trx: never) => Promise<T>,
  options: { independent?: boolean } = {},
): Promise<T> {
  const active = activeDbSessionContext(deps.db);
  if (active && (active.tenantId !== session.tenantId || active.userId !== session.userId ||
    active.principalClass !== "person" || active.appPrincipalId !== null)) {
    throw new Error(
      "API key management cannot run inside another principal's database session.",
    );
  }
  // Both api-key tables are fenced on the tenant alone (db/migrations/api-keys.ts
  // and the generated {table}_tenant_isolation), so joining a session whose
  // scope is narrower than "tenant" changes no row this service may read.
  const input: DbSessionInput = active ?? {
    tenantId: session.tenantId,
    userId: session.userId,
    roles: [...session.roles],
    groups: session.groups ? [...session.groups] : [],
    scope: "tenant",
  };
  return withDbSession(deps.db, input, (trx) => callback(trx as never), options);
}
