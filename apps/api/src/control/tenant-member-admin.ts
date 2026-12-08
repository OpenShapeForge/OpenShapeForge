// SPDX-License-Identifier: BUSL-1.1
/**
 * Platform-operator administration of one tenant's members. Membership,
 * credentials and passkey recovery are Keycloak's (the organization's
 * members); a member's ROLES in the tenant are the tenant's own record,
 * `platform.identity_relations.roles` (auth/identity-link.ts) — never a
 * client role on the Keycloak user, which would be user-wide and apply in
 * every organization the account is a member of. The `roles` a member is
 * listed with here are read from that row, and assigning or removing them
 * writes it; a member who has not signed in to the tenant yet has no row and
 * receives their roles from the invitation on first sign-in.
 */
import { sql, type Transaction } from "kysely";
import {
  employeeInvitationRoleGrants,
  recordEmployeeInvitation,
  isEmployeeInvitationRole,
} from "../auth/employee-invitations.js";
import { actingPartyColumns, actingPartyTable, IDENTITY_CONTRACT } from "../auth/identity-contract.js";
import { invalidateIdentityLink } from "../auth/identity-link.js";
import { confirmCandidateLink, relationsWithEmail, writeMembershipRoles } from "../auth/identity-link-store.js";
import type { OpenShapeForgeDatabase } from "../db/connection.js";
import type { DB } from "../generated/db/types.js";
import { withSystemSession } from "../db/session.js";
import type { KeycloakTenantMemberAdminClient } from "./keycloak-organization-members.js";
import { systemSessionForAdministrator, type PlatformAdministrator } from "./platform-admin.js";
import { ControlInputError } from "./organization-naming.js";
import { ControlOperationError } from "./errors.js";
import { invitationOutcome } from "./invitation-outcome.js";

type Dependencies = {
  db: OpenShapeForgeDatabase;
  administrator: PlatformAdministrator;
  members: KeycloakTenantMemberAdminClient;
};

type TenantIdentity = { id: string; slug: string; status: string; keycloak_organization_id: string | null };

function providerId(value: string, label: string): string {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw new ControlInputError(`${label} must be an identifier returned by this tenant administration API.`);
  return value;
}

/**
 * A write serialises operator actions on the tenant with `for no key update`:
 * it conflicts with itself and with `for update`, but not with the
 * `for key share` that every tenant-scoped foreign-key insert takes on this
 * row, so sign-ins, receipts and jobs of the tenant do not wait for the
 * Keycloak calls made under it. A read takes no lock.
 */
async function withTenant<T>(deps: Dependencies, operation: string, slug: string, target: string | undefined, access: "read" | "write",
  work: (tenant: TenantIdentity, trx: Transaction<DB>, afterCommit: (hook: () => void) => void) => Promise<T>): Promise<T> {
  if (!/^[a-z][a-z0-9-]*$/.test(slug)) throw new ControlInputError("slug must be a tenant slug.");
  const reason = `${operation} tenant="${slug}"${target ? ` ${target}` : ""}`;
  const hooks: Array<() => void> = [];
  const result = await withSystemSession(deps.db, systemSessionForAdministrator(deps.administrator, reason), async (trx) => {
    const tenant = (await sql<TenantIdentity>`
      select id::text as id, slug, status, keycloak_organization_id
        from platform.tenants where slug = ${slug}${access === "write" ? sql` for no key update` : sql``}
    `.execute(trx)).rows[0];
    if (!tenant) throw new ControlInputError("The tenant does not exist.");
    if (!tenant.keycloak_organization_id) throw new ControlInputError("The tenant has no linked Keycloak organization.");
    return work(tenant, trx as Transaction<DB>, hook => hooks.push(hook));
  });
  for (const hook of hooks) hook();
  return result;
}

type MembershipRow = {
  identity_id: string; issuer: string; subject: string; roles: string[] | null;
  status: "linked" | "pending_confirmation"; relation_name: string | null; candidate_relation_name: string | null; candidate_relation_id: string | null;
};

/**
 * The tenant's membership rows keyed by Keycloak user id (the token `sub`),
 * with the (candidate) Relation by name. An identity is (issuer, subject), so
 * one `sub` can in principle carry rows from two issuers: every key keeps all
 * of its rows, and `membershipOf` refuses to pick one rather than act on the
 * wrong person.
 */
async function membershipsBySubject(trx: Transaction<DB>, tenantId: string, subject?: string, lock = false): Promise<Map<string, MembershipRow[]>> {
  const party = actingPartyColumns();
  const relations = sql.table(actingPartyTable());
  const rows = await sql<MembershipRow>`
    select ir.identity_id, i.issuer, i.subject, ir.roles, ir.status, ir.candidate_relation_id,
           r.${sql.id(party.name)} as relation_name, c.${sql.id(party.name)} as candidate_relation_name
      from platform.identity_relations ir
      join platform.identities i on i.id = ir.identity_id
      left join ${relations} r on r.${sql.id(party.id)} = ir.relation_id and r.${sql.id(party.tenantId)} = ir.tenant_id
      left join ${relations} c on c.${sql.id(party.id)} = ir.candidate_relation_id and c.${sql.id(party.tenantId)} = ir.tenant_id
     where ir.tenant_id = ${tenantId}::uuid${subject === undefined ? sql`` : sql` and i.subject = ${subject}`}${lock ? sql` for update of ir` : sql``}
  `.execute(trx);
  const bySubject = new Map<string, MembershipRow[]>();
  for (const row of rows.rows) bySubject.set(row.subject, [...(bySubject.get(row.subject) ?? []), row]);
  return bySubject;
}

/** The member's one membership row here, none, or a refusal when the member id is ambiguous across issuers. */
async function membershipOf(trx: Transaction<DB>, tenantId: string, memberId: string, lock = false): Promise<MembershipRow | undefined> {
  const rows = (await membershipsBySubject(trx, tenantId, memberId, lock)).get(memberId) ?? [];
  if (rows.length > 1) {
    throw new ControlOperationError(409, "CONFLICT", "AMBIGUOUS_MEMBER_IDENTITY",
      "Sign-ins from more than one identity provider carry this member id in the tenant; nothing was changed. Resolve the duplicate identity first.");
  }
  return rows[0];
}

/**
 * How the member's sign-in stands in this tenant: `linked` to a Relation,
 * `pending_confirmation` (with the candidate Relation the sign-in matched, by
 * name, when there is one), or `null` — never signed in here, no row.
 */
function linkSummary(membership: MembershipRow | undefined) {
  return {
    roles: [...(membership?.roles ?? [])].sort(),
    linkStatus: membership?.status ?? null,
    relationName: membership?.status === "linked" ? membership.relation_name : null,
    candidateRelationName: membership?.status === "pending_confirmation" ? membership.candidate_relation_name : null,
  };
}

/** Only offer confirmation for a candidate still uniquely matching this member's current verified email. */
async function verifiedLinkSummary(trx: Transaction<DB>, tenantId: string, member: { email?: string | null; emailVerified: boolean }, membership: MembershipRow | undefined) {
  const summary = linkSummary(membership);
  if (summary.candidateRelationName && membership?.candidate_relation_id) {
    const candidates = member.emailVerified && member.email ? await relationsWithEmail(trx, tenantId, member.email) : [];
    if (candidates.length !== 1 || candidates[0]?.id !== membership.candidate_relation_id) summary.candidateRelationName = null;
  }
  return summary;
}

async function memberWithSummary(deps: Dependencies, trx: Transaction<DB>, tenant: TenantIdentity, memberId: string) {
  const member = await deps.members.getMember(tenant.keycloak_organization_id!, memberId);
  if (!member) throw new ControlInputError("The member does not exist in this tenant.");
  const credentials = await deps.members.listCredentials(member.memberId);
  const membership = await membershipOf(trx, tenant.id, memberId);
  return {
    ...member,
    ...await verifiedLinkSummary(trx, tenant.id, member, membership),
    credentialCount: credentials.length,
    credentialTypes: [...new Set(credentials.map((credential) => credential.type))].sort(),
  };
}

/** Per-member Keycloak reads in flight at once while listing a tenant. */
const MEMBER_READ_CONCURRENCY = 8;

/** `items.map(work)` in order, with at most `limit` calls of `work` pending; stops starting new ones after a failure. */
async function mapBounded<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await work(items[index]!); } catch (error) { failed = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Listing only: an ambiguous member id shows no roles or link rather than one issuer's. */
const unique = (rows: MembershipRow[] | undefined) => (rows?.length === 1 ? rows[0] : undefined);

export async function listTenantMembers(deps: Dependencies, slug: string) {
  return withTenant(deps, "control.list-tenant-members", slug, undefined, "read", async (tenant, trx) => {
    const memberships = await membershipsBySubject(trx, tenant.id);
    return {
      tenantSlug: slug,
      members: await mapBounded(await deps.members.listMembers(tenant.keycloak_organization_id!), MEMBER_READ_CONCURRENCY,
        async (member) => {
          const credentials = await deps.members.listCredentials(member.memberId);
          return { tenantSlug: slug, ...member, ...await verifiedLinkSummary(trx, tenant.id, member, unique(memberships.get(member.memberId))),
            credentialCount: credentials.length,
            credentialTypes: [...new Set(credentials.map((credential) => credential.type))].sort() };
        }),
    };
  });
}

export async function getTenantMember(deps: Dependencies, slug: string, memberId: string) {
  providerId(memberId, "memberId");
  return withTenant(deps, "control.get-tenant-member", slug, `member="${memberId}"`, "read", async (tenant, trx) => ({
    tenantSlug: slug,
    ...(await memberWithSummary(deps, trx, tenant, memberId)),
  }));
}

export async function listTenantCredentials(deps: Dependencies, slug: string, memberId: string) {
  providerId(memberId, "memberId");
  return withTenant(deps, "control.list-tenant-credentials", slug, `member="${memberId}"`, "read", async (tenant, trx) => {
    await memberWithSummary(deps, trx, tenant, memberId);
    return { tenantSlug: slug, memberId, credentials: (await deps.members.listCredentials(memberId))
      .map((credential) => ({ tenantSlug: slug, memberId, ...credential })) };
  });
}

export async function getTenantCredential(deps: Dependencies, slug: string, memberId: string, credentialId: string) {
  providerId(memberId, "memberId");
  providerId(credentialId, "credentialId");
  return withTenant(deps, "control.get-tenant-credential", slug, `member="${memberId}" credential="${credentialId}"`, "read", async (tenant, trx) => {
    await memberWithSummary(deps, trx, tenant, memberId);
    const credential = (await deps.members.listCredentials(memberId)).find((item) => item.credentialId === credentialId);
    if (!credential) throw new ControlInputError("The credential does not exist for this member.");
    return { tenantSlug: slug, memberId, ...credential };
  });
}

const linkedMemberGrants = new Set([
  "Platform.ApiKeys.PersonalCreate",
  "Platform.ApiKeys.IntegrationCreate",
  "Platform.ApiKeys.ProfileIssue",
]);

function roles(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.some((role) =>
    typeof role !== "string" ||
    (!isEmployeeInvitationRole(role) && !linkedMemberGrants.has(role)))) {
    throw new ControlInputError("roles must contain only allowlisted tenant member roles.");
  }
  return [...new Set<string>(input)];
}

/**
 * Assign or remove personas on the member's membership row for THIS tenant.
 * Written under the audited bypass session, which the column's trigger
 * accepts; effective on the person's next request (the link cache entry is
 * invalidated here, other replicas pick it up within a minute). No sign-out
 * is needed: the token never carried these.
 */
export async function changeTenantMemberRoles(deps: Dependencies, slug: string, memberId: string, input: unknown, mode: "assign" | "remove") {
  providerId(memberId, "memberId");
  return withTenant(deps, `control.${mode}-tenant-member-roles`, slug, `member="${memberId}"`, "write", async (tenant, trx, afterCommit) => {
    const member = await memberWithSummary(deps, trx, tenant, memberId);
    const selected = roles(input);
    const membership = await membershipOf(trx, tenant.id, memberId, true);
    const creationGrantsOnly = selected.every((role) => linkedMemberGrants.has(role));
    if (!membership) {
      if (mode === "remove") throw new ControlOperationError(409, "MEMBER_NOT_SIGNED_IN", "MEMBER_NOT_SIGNED_IN", "No membership to remove roles from; revoke any pending admission instead.");
      if (selected.some((role) => linkedMemberGrants.has(role))) throw new ControlOperationError(409, "MEMBER_NOT_SIGNED_IN", "MEMBER_NOT_SIGNED_IN", "The member must sign in and be linked before receiving API-key creation grants.");
      if (tenant.status !== "active" || !member.enabled || !member.email) {
        throw new ControlInputError("Assigning admission requires an active tenant and an enabled member with an email address.");
      }
      // A provider account is not an application membership. Record explicit
      // admission rather than inventing a link or taking over an email match.
      const invitation = await recordEmployeeInvitation(trx, tenant.id,
        `${deps.administrator.issuer}#${deps.administrator.subject}`,
        { email: member.email, roles: selected, firstName: member.firstName ?? undefined, lastName: member.lastName ?? undefined });
      return { tenantSlug: slug, memberId, roles: [], action: "awaiting_sign_in", invitationId: invitation.id, ...invitationOutcome(slug, "no_email_existing_account") };
    }
    const grants = new Set(selected.flatMap((role) => employeeInvitationRoleGrants(role)));
    const current = new Set(membership.roles ?? []);
    // Earlier admissions stored these grants beside Employee. Keep revocation
    // of an assigned Employee equivalent for those existing memberships.
    if (mode === "remove" && selected.includes("org_employee") && current.has("org_employee")) {
      for (const role of IDENTITY_CONTRACT.memberRoles) grants.add(role);
    }
    const next = mode === "assign"
      ? [...new Set([...current, ...grants])]
      : [...current].filter((role) => !grants.has(role));
    // Linked rows only, like canonical Account role Operations: roles on an unconfirmed link
    // would be honoured the moment the person confirms a Relation nobody
    // verified is theirs.
    if (!(await writeMembershipRoles(trx, tenant.id, membership.identity_id, next, { preservePendingRoleAssignment: creationGrantsOnly }))) throw memberLinkPending(member.candidateRelationName, membership.candidate_relation_id !== null);
    afterCommit(() => invalidateIdentityLink(membership.issuer, membership.subject, tenant.id));
    return { tenantSlug: slug, memberId, roles: [...next].sort(), action: mode === "assign" ? "assigned" : "removed" };
  });
}

function memberLinkPending(candidate: string | null, recordedCandidate: boolean): ControlOperationError {
  const refusal = "The member's sign-in is not linked to a Relation in this tenant yet, so no roles can be written. ";
  return candidate
    ? new ControlOperationError(409, "MEMBER_LINK_PENDING", "MEMBER_LINK_PENDING", refusal +
        `The current verified email matches candidate Relation "${candidate}"; confirm the link first, then assign roles.`)
    : recordedCandidate
      ? new ControlOperationError(409, "MEMBER_LINK_PENDING", "MEMBER_LINK_PENDING", refusal +
        "The recorded candidate no longer uniquely matches the member's verified email. An organization administrator must review and link the correct Relation explicitly (link_identity).")
      : new ControlOperationError(409, "MEMBER_NOT_LINKED", "MEMBER_NOT_LINKED", refusal +
        "Their sign-in matched no Relation to confirm; an organization administrator of the tenant links them to their Relation first (link_identity).");
}

/**
 * The platform operator confirms, for the member, the candidate Relation the
 * member's own sign-in matched — the same step the member takes with
 * confirm_my_link, and never another Relation. Explicit only: nothing calls
 * this on its own, and roles are written only after it (see above).
 */
export async function confirmTenantMemberLink(deps: Dependencies, slug: string, memberId: string) {
  providerId(memberId, "memberId");
  const operation = "control.confirm-tenant-member-link";
  return withTenant(deps, operation, slug, `member="${memberId}"`, "write", async (tenant, trx, afterCommit) => {
    const member = await memberWithSummary(deps, trx, tenant, memberId);
    const membership = await membershipOf(trx, tenant.id, memberId);
    if (!membership || membership.status !== "pending_confirmation" || !membership.candidate_relation_name || !membership.candidate_relation_id) {
      throw new ControlOperationError(409, "CONFLICT", "NO_PENDING_LINK", membership?.status === "linked"
        ? "The member is already linked to a Relation in this tenant."
        : "The member has no pending link with a candidate Relation to confirm.");
    }
    const candidates = member.emailVerified && member.email ? await relationsWithEmail(trx, tenant.id, member.email) : [];
    if (candidates.length !== 1 || candidates[0]?.id !== membership.candidate_relation_id) {
      throw new ControlOperationError(409, "CONFLICT", "NO_PENDING_LINK", "The candidate no longer matches the member's verified email; link the correct Relation explicitly.");
    }
    const actor = systemSessionForAdministrator(deps.administrator, operation).actorSubject;
    if (!(await confirmCandidateLink(trx, membership.identity_id, tenant.id, actor, membership.candidate_relation_id))) {
      throw new ControlOperationError(409, "CONFLICT", "NO_PENDING_LINK", "The pending link changed while confirming it; reload the member.");
    }
    afterCommit(() => invalidateIdentityLink(membership.issuer, membership.subject, tenant.id));
    return { tenantSlug: slug, ...(await memberWithSummary(deps, trx, tenant, memberId)) };
  });
}

/**
 * Remove a member from the tenant in both systems: the Keycloak Organization
 * membership AND the tenant's membership row with its roles, so a later
 * re-invitation starts from nothing rather than restoring the old persona.
 * The row goes first, inside this transaction — if Keycloak then refuses,
 * the transaction rolls back and nothing changed; if Keycloak already had no
 * such member (a retry), the row is still removed and the call reports
 * `removed: false` for the provider half. Idempotent either way. The link
 * cache entry is dropped so an open session loses the membership on its
 * next request.
 */
export async function removeTenantMembership(deps: Dependencies, slug: string, memberId: string) {
  providerId(memberId, "memberId");
  return withTenant(deps, "control.remove-tenant-membership", slug, `member="${memberId}"`, "write", async (tenant, trx, afterCommit) => {
    const membership = await membershipOf(trx, tenant.id, memberId);
    if (membership) {
      await sql`
        delete from platform.identity_relations
         where identity_id = ${membership.identity_id}::uuid and tenant_id = ${tenant.id}::uuid
      `.execute(trx);
    }
    const removed = await deps.members.removeMember(tenant.keycloak_organization_id!, memberId);
    if (membership) afterCommit(() => invalidateIdentityLink(membership.issuer, membership.subject, tenant.id));
    return { tenantSlug: slug, memberId, removed, membershipRowRemoved: membership !== undefined };
  });
}

export async function requestPasskeyRecovery(deps: Dependencies, slug: string, memberId: string) {
  providerId(memberId, "memberId");
  return withTenant(deps, "control.request-passkey-recovery", slug, `member="${memberId}"`, "write", async (tenant, trx) => {
    const member = await memberWithSummary(deps, trx, tenant, memberId);
    if (!member.enabled || !member.email) throw new ControlInputError("Passkey recovery requires an enabled member with an email address.");
    await deps.members.sendPasskeyRecovery(memberId);
    return { tenantSlug: slug, memberId, email: member.email, action: "recovery_email_sent", expiresInSeconds: 900 };
  });
}

export async function revokeTenantCredential(deps: Dependencies, slug: string, memberId: string, credentialId: string, recoveryConfirmed: boolean) {
  providerId(memberId, "memberId");
  providerId(credentialId, "credentialId");
  return withTenant(deps, "control.revoke-tenant-credential", slug, `member="${memberId}" credential="${credentialId}"`, "write", async (tenant, trx) => {
    await memberWithSummary(deps, trx, tenant, memberId);
    const credentials = await deps.members.listCredentials(memberId);
    if (!credentials.some((credential) => credential.credentialId === credentialId)) throw new ControlInputError("The credential does not exist for this member.");
    if (credentials.length === 1 && !recoveryConfirmed) throw new ControlInputError("The last credential requires a confirmed recovery route.");
    return { tenantSlug: slug, memberId, credentialId, revoked: await deps.members.deleteCredential(memberId, credentialId) };
  });
}
