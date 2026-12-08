# The API

`apps/api` is a Bun + Fastify + graphql-yoga service whose entire entity
surface is derived from the generated manifest
(`apps/api/src/generated/db/manifest.json`) at module load. There is no
per-entity resolver code; a new entity YAML plus `bun run generate` extends
the schema automatically.

Endpoints (`src/roles/api.ts`):

| Route | Purpose |
| --- | --- |
| `POST/GET /api/graphql` | GraphQL (GraphiQL enabled unless `NODE_ENV=production`) |
| `/api/rest/v1/<basePath>[/:id]` | Generated REST (entities that opt in via `interfaces.rest`) |
| `GET /api/rest/openapi.json` | OpenAPI 3.1 operations visible to the caller |
| `GET /api/health`, `/api/ready`, `/api/metrics` | liveness, readiness, and metrics |

On startup (`onReady`) the API compares the database's applied
generated-schema checksum with the bundled manifest — see
[migrations.md](migrations.md#drift-signals).

## The generic CRUD engine

`src/graphql/generated-entity-schema.ts` builds the SDL and resolvers from
every manifest table with `generatedCrudEligible: true`, not `domainInternal`, a
primary key, and a `source.graphql` block. The entity's common
`source.crud.operations` policy decides which root queries and mutations are
actually emitted and is enforced again inside the shared CRUD service before
SQL. Per entity `Thing` it can emit:

- `type Thing` — one field per column (snake_case → camelCase via
  `sourceField`), plus relationship fields and `<rel>Aggregate:
  AggregateResult!` (`{ count }`).
- `ThingFilter`, `ThingSort`, `CreateThingInput`, `UpdateThingInput`
  (`id` plus the writable values) and `DeleteThingInput` (`id` plus the
  mutation controls).
- Queries `thing(id: ID!): ThingOperationResult` and `things(filter, sort,
  first, after): ThingCollectionOperationResult` when `get` and `list` are
  enabled.
- Mutations `createThing(input)` and `updateThing(input)`, each answering
  `ThingOperationResult`, and `deleteThing(input): ThingDeleteOperationResult`.

Every query and mutation answers the one canonical result envelope shared
with REST, MCP and Web: `{ data, operations }` on success, `{ error }` on a
refusal, where `data` is the record (`get`, `create`, `update`), the page
`{ items: [{ data, operations }], nextCursor, totalCount }` (`list`) or
`{ deleted: true }` (`delete`), and `operations` lists the Operation offers
the current identity holds on that record. Version, edit-lease,
acknowledgement and confirmation-challenge values use the same canonical
control names in the GraphQL inputs as everywhere else. The resolver
dispatches through `executeEntityOperation`; GraphQL does not implement a
parallel write path.

An `interfaces.graphql` block on an entity means "project every canonical
Operation declared by this entity"; its optional `operations` map contains
only interface-specific instructions or `false` exclusions — there is no
`operations: all` authoring value.

Engine semantics (`src/graphql/generated-crud.ts`):

- **Filters** — for every field the filter input has `field` and `fieldIn`.
  Text fields match `ilike '%value%'`; other types match equality; `fieldIn`
  is a SQL `IN` list. Null/empty filter values are ignored. Unknown filter
  fields are `BAD_USER_INPUT` errors.
- **Sort** — single field + direction; unknown fields fall back to the
  primary key; direction defaults to `asc`.
- **Cursor pagination** — `first` is clamped to 1..200 (default 50);
  `after` is a base64url-encoded offset cursor. A list answers
  `data { items { data operations } nextCursor totalCount }`.
- **`totalCount` is opt-in and costs a second pass.** It is a real `count(*)`
  under the same filter, so it cannot stop at `first`, and a text filter
  compiles to an unanchored `ilike '%value%'` that no b-tree index answers. On
  a large tenant it is a sequential scan. It therefore runs **only when the
  query selects the field** (through a fragment or an alias too) — a page that
  does not ask for it issues one statement, not two. REST and MCP always
  publish a count in their list bodies, so they always pay for it; a GraphQL
  client that wants a cheap page simply omits the field.
- **Relationship traversal** — `belongsTo` resolves the single parent via
  the FK on the row; `hasMany` resolves an embedded list (limit 50) filtered
  on the target's FK column, ordered by the target's compiler-derived
  `defaultSort` (from its list presentation) when one exists.
- **Writes** — writable columns exclude the primary key, identity columns,
  `tenant_id`, `created_at`, and `updated_at`. Create injects `tenant_id`
  from the session; update always sets `updated_at = now()`; delete returns
  `true` only when a row (visible to this tenant) was actually removed.
- **The compiled write contract is enforced once, for every interface.**
  `executeEntityOperation` validates create and update `values` against the
  Operation's compiled `inputSchema` (`operations/entity/input-validation.ts`)
  before any SQL runs, so an authored `options` list, `validation.pattern`,
  length or range bound holds over REST, GraphQL and MCP alike. A refusal is
  the canonical `VALIDATION` error (REST 422) with one `violations[]` entry per
  field: `{ field, code, message }`, codes such as `NOT_IN_OPTIONS`,
  `PATTERN_MISMATCH`, `INVALID_TYPE`, `TOO_LONG`, `REQUIRED`, `UNKNOWN_FIELD`.
  An update validates only the keys it carries; `null` clears a nullable
  column and is a type violation on a required one. MCP checks only the argument
  envelope (identity, controls, fields its session's tool advertises) at its
  edge and relays this failure as it is. Collection Operations and blueprint
  creates (the merged record) go through the same check.
  The database carries `CHECK` constraints for static options and the
  POSIX-safe subset of patterns (see [migrations.md](migrations.md)) as a
  backstop; the runtime check is the one that names the field.

## The generated REST surface

`src/rest/generated-rest-routes.ts` is the REST counterpart of the GraphQL
schema builder. Entities opt in per entity with an `interfaces.rest` block in their YAML
(see [authoring.md](authoring.md#interfacesrest--generated-rest-exposure)); the compiler
bridges it to `source.rest` in the manifest, and every such table gets routes
under `/api/rest/v1/<basePath>`:

| Route | Operation flag | Success |
| --- | --- | --- |
| `GET /api/rest/v1/<basePath>` | `list` | `200 { data: { items, totalCount, nextCursor }, operations }` |
| `GET /api/rest/v1/<basePath>/:id` | `get` | `200 { data, operations }` (`404` if not visible) |
| `POST /api/rest/v1/<basePath>` | `create` | `201 { data, operations }` |
| `PATCH /api/rest/v1/<basePath>/:id` | `update` | `200 { data, operations }` (partial update) |
| `DELETE /api/rest/v1/<basePath>/:id` | `delete` | `200 { data: { deleted }, operations }` |

Numbers on the wire: an `integer` column is a JSON integer; a `numeric`
(money, quantities) or `bigint` column is a **decimal string** (`"12.50"`,
`"9007199254740993"`) on REST, MCP and GraphQL (the `Decimal` scalar),
because a JSON number and a GraphQL Float are the same IEEE double and would
round both. The row serializer prints every such value as text whatever the
driver or a handler produced, and the record schemas declare `type: string`
with the decimal pattern (`packages/operations/src/scalar-projection.ts` is
the one table every projection reads). Inputs take the JSON number a form
sends; GraphQL's `Decimal` also accepts the string.

Every route is a projection of the entity's canonical Operation: the record,
the writable values, the list page and the mutation controls are built once
(`packages/compiler/src/entity-operation-json-schema.ts`) and `openapi.json`
spells them flat, with the errors the Operation declares as its `4xx`
responses (`packages/compiler/src/authoring/compiler/entity-operation-errors.ts`
derives that list from the Operation's concurrency, confirmation and
record-permission flags; MCP tools carry the same list).

Handlers delegate to the same `generated-crud.ts` functions as the GraphQL
resolvers — same auth (`resolveSessionContext`), same tenant scoping and RLS
session, same role enforcement and field-level classification (see
[below](#authentication--authorization)), same filter/sort/cursor semantics,
same camelCase field names. Disabled operations simply have no route (404).
The transport-specific `rest.operations` flags are intersected with the common
`crud.operations` policy, so REST can narrow but never widen entity exposure.

REST-specific semantics:

- **List query params** — `first`, `after`, `sortField`, `sortDirection` are
  reserved; every other query parameter is an equality filter on the field of
  that name (text fields: `ilike '%value%'`). Repeating a parameter
  (`?status=a&status=b`) or naming it explicitly (`?statusIn=a`, single or
  repeated — the GraphQL filter convention) becomes the `<field>In`
  IN-filter. Values are coerced to the column type; unknown fields are `400`.
- **Bodies** — stricter than GraphQL parity: unknown or non-writable keys in a
  JSON body are rejected with `400` instead of being silently dropped.
  Malformed JSON is `400`. Server-managed fields (`id`, `tenantId`,
  `createdAt`, `updatedAt`) are non-writable on both `POST` and `PATCH`; a field
  authored `immutable` is accepted on `POST` and rejected on `PATCH`, and
  `openapi.json` carries the difference as a separate `<Entity>UpdateInput`
  schema (#177).
- **Errors** — `{ "error": { "code", "message" } }`; the CRUD layer's
  GraphQL error codes map to statuses in `src/rest/http-error.ts`
  (`BAD_USER_INPUT` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403,
  `GENERATED_CRUD_NOT_ENABLED` / `GENERATED_CRUD_OPERATION_NOT_ENABLED` 404,
  `DATABASE_NOT_CONFIGURED` 503; anything
  unexpected is a redacted 500). A write the database itself refuses — an
  authored trigger or guard function that RAISEs, or a system constraint —
  is answered in the same vocabulary on every transport
  (`src/db/database-refusals.ts`): `NOT_PUBLISHABLE` 400, `REFERENCE_NOT_FOUND`
  404, `OPERATION_REFUSED` / `REFERENCE_IN_USE` / `ALREADY_EXISTS` 409, with the
  authored message forwarded and the driver's text, constraint and table names
  never. A transaction the database gave up on, a deadlock or a serialization
  failure, is `CONFLICT` 409 with `retryable: true`: nothing in it happened and
  repeating the request is safe.
- **OpenAPI** — `bun run generate` also emits
  `apps/api/src/generated/rest/openapi.json` (always, empty `paths` when no
  entity opts in). Use this build artifact for the full static inventory.
  `GET /api/rest/openapi.json` serves public operations anonymously and resolves
  bearer credentials for the tenant view. A malformed bearer returns 401.
  Responses use `Cache-Control: private, no-store` and `Vary: Authorization`.
  Swagger reloads the document on authorization and logout.
  Browser keys need an explicit `GET /api/rest/openapi.json` grant and an
  allowed origin. The document only includes granted operation templates.
  Runtime authorization still checks the concrete path and record on each call.
  Control-plane operations require their separate control identity. They and
  transports without canonical operation IDs (file staging and edit leases)
  remain in the full build artifact and are omitted from this tenant view.

## The generated MCP surface

A third transport over the same CRUD core, for language models and agents.
Entities opt in with an `interfaces.mcp` block; the compiler emits a tool
catalog whose JSON Schemas are built from the authored field definitions
(validation bounds, enumerations, labels), and `POST /api/mcp` serves it over
Streamable HTTP. An entity may set `interfaces.mcp.tools` to `generic` to use
the five shared `osf_*` CRUD tools; omission keeps the dedicated
per-operation default.

It differs from REST in two ways that matter for authorization: `tools/list` is
resolved per session, so a caller is never shown a tool it lacks the roles for,
and classified fields are withheld from the advertised schemas as well as
redacted from responses. See [mcp.md](mcp.md).

## Document version commands

`Document` is the stable metadata container. Binary and version facts
(`fileName`, `mimeType`, `storageLocation`, `versionLabel`, `checksum`) exist
only on `DocumentVersion`. A version always has a `documentId`; the database
enforces tenant-consistent ownership, unique `(tenant, document, versionLabel)`
and a `currentVersion` pointer to that same document.

`currentVersionId` is server-managed: generated update inputs and workflow
forms do not expose it, and a database guard rejects direct application-role
changes. Optional `caseFileId`, `caseId`, `relationId`, and version `accountId`
references must also resolve inside the authenticated tenant.

A `DocumentVersion` is immutable once written. The restricted application
database role cannot update or delete its rows directly, even if a broad
grant is accidentally restored: a database trigger refuses the write. The two
writes that exist are the plugin-implemented Entity Operations
`Document.create` and `DocumentVersion.create`, projected like any other —
`POST /api/rest/v1/documents` and `POST /api/rest/v1/document-versions`,
their MCP tools and GraphQL mutations — with an idempotency key, under an
authenticated tenant/user session holding `CaseFile.All.ReadWrite`.
`Document.create` takes the container and its first version and sets
`currentVersion` in one transaction, so a container never exists without a
version; `DocumentVersion.create` locks the container, inserts the immutable
version and advances `currentVersion` in one transaction, which serializes
concurrent appends. A duplicate version label is `409`; bad references or
values are `400`; an invisible document is `404`. A failure while creating
the first version rolls back the document too. There is no separate document
command envelope: the generic projection is the transport.

## Runtime Operation session selection

`GET /api/operations` returns one session-filtered catalog. When the same
verified identity has both an admitted organization session and platform
operator authority, discovery selects the organization catalog. It does not
merge the catalogs or their roles. A pure operator credential continues to
receive the control catalog; platform administration also exposes the explicit
control surface below.

`GET /api/operations/{id}` and `POST /api/operations/{id}/execute` select the
available canonical Operation before invocation. Organization Operations use
the independently verified organization session and its existing admission,
roles and tenant binding. A canonical control Operation uses the independently
verified control credential. A tenant session cannot stand in for a control
credential, and an operator role cannot grant organization access. A business
refusal is returned once, without retry under another session.

### Compact record offers on a list

A list execute answers every row with its full offers, most of which repeat on
every row. A caller that sends `"offerFormat": "compact"` beside `intent` and
`input` receives each Operation's shared parts once, in
`data.offerTemplates`, and per row only `target` (the record id and version)
and `offers` (each `{ id }`, `{ id, input }` for record-bound values beyond
the id, `{ id, error }` when unavailable, or `{ offer }` for an offer no
template expresses), with `data.offerFormat: "compact"`. The collection's own
`operations` are unchanged. `expandCompactRecordOffers` in
`@openshapeforge/operations` rebuilds exactly the default page and returns a
default page unchanged, so a client may send the option to a server that
predates it. Without the option, or with `"full"`, the answer is unchanged;
any other value, or `"compact"` on another intent, is refused as
`BAD_USER_INPUT`.

## The tenant control surface

The platform's own administration is a catalog of canonical Operations
(`osf-control`, authored in `packages/compiler/config/authoring/operations/
control.yaml`, handlers in `src/control/operations.ts`), served here by the
same operations runtime that serves every other Operation and, as tools, by
the platform administrator MCP. The routes are the Operations' REST
projections:

| Route | Operation |
| --- | --- |
| `GET /api/control/v1/whoami`, `GET /api/control/v1/guide` | The signed-in operator; the administration guide. |
| `GET /api/control/v1/tenants` | `{ tenants: [...] }` — slug, name, status, Organization alias, catalog counts. |
| `GET /api/control/v1/tenants/{slug}` | One tenant, the same projection. |
| `POST /api/control/v1/tenants` | Provision a tenant; `201` with `"created": false` on an idempotent replay. |
| `PATCH /api/control/v1/tenants/{slug}` | Change `status` and/or `name`, with `confirmed: true`. Nothing else is mutable. |
| `GET`/`PUT /api/control/v1/tenants/{slug}/blueprint-library` | Read or assign (`{ blueprintTenantSlug }`, null to clear) the tenant's blueprint library. |
| `POST /api/control/v1/tenants/{slug}/first-administrator` | Invite the first `org_admin` by email, with `confirmed: true`. |
| `GET /api/control/v1/tenants/{slug}/organizations` | The tenant's sub-organisation tree, nested, in one query off `org_unit` + `org_unit_closure`. |
| `POST /api/control/v1/tenants/{tenantSlug}/organizations` | Provision a sub-organisation. |
| `PATCH /api/control/v1/tenants/{tenantSlug}/organizations/{orgUnitId}` | Rename and/or reparent one, with `confirmed: true`. `parentOrgUnitId: null` means the top level; the slug is refused. |
| `GET /api/control/v1/reconciliation`, `POST …/reconciliation/reapply` | The drift report; the repair, with `confirmed: true`. |
| `GET /api/control/v1/audit` | The platform audit projection, filtered by actor, action (an Operation key), result and window. |
| `GET`/`POST /api/control/v1/catalog…`, `…/notices…` | The Service catalog and the update notices — `platform-operator` only. |

Errors come in the Operations' declared vocabulary (`VALIDATION`,
`NOT_FOUND`, `CONFLICT`, `IDENTITY_PROVIDER_ERROR`,
`CONTROL_PLANE_NOT_CONFIGURED`, …) with the control plane's finer code kept in
`error.detail` (`CONTROL_TENANT_NOT_FOUND`, `KEYCLOAK_ADMIN_UNAVAILABLE`, …).

Everything about this surface is deliberately unlike the three above, because it
is the one surface that is **not** per-tenant.

- **Not on the GraphQL schema.** Every type there is fenced by a tenant
  predicate, and a registry whose rows *are* tenants has no predicate to
  satisfy. Its own mount rather than a segment of `/api/rest/v1`, so keeping the
  control plane off a public ingress is a path rule rather than an exception
  list.
- **Its own realm.** Operators authenticate against `openshapeforge-control`,
  never the tenant realm (`src/control/control-session.ts`), and each
  Operation names the single realm role that may invoke it:
  `platform-operator`. It covers tenant lifecycle, organization state,
  reconciliation, catalog, notices and audit. The pin is on `azp` rather than `aud`: the
  control realm has no resource-server client, so operator tokens carry no
  audience, and without the pin a token from Keycloak's built-in public
  `admin-cli` client would be accepted.
- **DB-first, Keycloak-second, link-third.** The row is written, then the
  Organization is created through the identity-configuration SPI, then
  `keycloak_organization_id` is stamped back. A failure between steps leaves a
  row with a null link — a state that is queryable and that replaying the
  identical request heals. Both halves are upsert-shaped, so a replay is a no-op
  that answers `200` with `"created": false` instead of `201`.
- **Audited — reads included.** Every database access runs inside
  `withSystemSession`, so each one leaves a `platform.system_bypass_audit` row
  naming the Operation by its canonical key, its target, and the
  issuer-qualified operator. Reads go
  through it for two reasons: `platform.tenants` carries
  `USING (app.bypass_rls() OR id = app.current_tenant())`, so a session with no
  tenant sees nothing at all without the bypass; and a cross-tenant *read* of
  the registry is not a lesser act than a write to it.
  `Platform.SystemBypass` is never minted into a login token; mapping an
  authenticated operator onto it is a server-side decision made in one place
  (`src/control/authorization.ts`).
- **Cross-realm is structural.** The SPI authenticates its bearer against the
  *target* realm and requires `realm-management` `manage-realm`, so an operator
  token can never call it. `apps/api` reaches it as the
  `openshapeforge-auth-api` service account; the operator's token is never
  forwarded.
- **Not deployed.** The routes are registered unconditionally, but the Helm
  chart sets none of the `OPENSHAPEFORGE_CONTROL_*` variables and does not
  deploy `apps/admin` or the control realm, so `/api/control/v1` answers `503`
  in every deployment the chart produces. `apps/admin` is dev and CI only —
  see [deploy/README.md](../deploy/README.md) for the reasoning and for what
  configuring the control plane would require first.

Keycloak constrains the identifiers more than the SPI does: organization names
and aliases are both unique per realm, the alias validator rejects `/`, and an
alias **cannot be changed once set** (`PUT` with a different one answers
`400 "Cannot change the alias"`). So the derivation splits in two:

- `organizationPath` is the root-to-leaf slug chain — `acme/emea/nl` — and is
  the only derived value that MOVES. A reparent recomputes it for the moved node
  and every descendant.
- alias = name is a value that never moves: the tenant slug for a root
  Organization (`acme`, and a tenant slug is immutable), and
  `<tenant-slug>--<org_unit id>` for a sub-organisation. Binding it to the path
  instead would make a reparent impossible — the alias could not follow, and the
  stale one would still be claimed.

The human-readable name stays in `platform.tenants` / `platform.org_unit`, which
are the system of record for it. Slugs are lowercase alphanumerics in
single-hyphen groups, which is what makes `--` an unambiguous separator.

### The platform administrator MCP

The control plane has one more surface, for a different job: `/api/control/mcp`
(Streamable HTTP, `src/mcp/control-mcp-server.ts`) lets an authorized
**control-realm user** — not a tenant member — perform the bounded platform
Operations allowed by the single `platform-operator` role: tenant lifecycle,
organization changes, reconciliation, catalog, notices and audit. It is a
separate small MCP server beside the generated one rather than a mode of it,
for the reason the REST control plane is not on the GraphQL schema: the
generated server is per-tenant by construction and a platform session names
no tenant.

- **Same realm, its own gate.** A verified control-realm bearer, minted for
  a party on `OPENSHAPEFORGE_CONTROL_MCP_AUTHORIZED_PARTIES` (default: the
  operator client; the reference realm setup adds a public PKCE client
  `codex-platform` for interactive sign-in from an MCP client), holding the
  realm role `platform-operator` — looked for in
  `realm_access` only. The Operation's own role list then filters both discovery
  and execution. API keys
  and trusted-context headers name a tenant and are refused; a tenant-realm
  token fails verification and is refused with the same 401 as no token.
  Its metadata document,
  `/.well-known/oauth-protected-resource/api/control/mcp`, names the
  **control** realm as authorization server, so a client that follows the
  challenge signs the person in against the right realm.
- **Audited per call.** Every tool runs inside `withSystemSession` with the
  reason `platform-mcp: <tool> <kind>/<key>`, so
  `platform.system_bypass_audit` reads as a log of what the administrator did.
  `list_platform_audit` exposes a paginated projection of that register with
  exact actor/action/result and time-window filters. It returns only actor,
  timestamps, action, target and result: never application logs, credentials,
  invitation links, or request/response bodies. The read writes its own audit
  row but excludes that in-progress row from its answer.
- **The catalog is a module's.** Core has no integration catalog; the module
  that owns one supplies `RuntimeModule.platformCatalog` (a small API: list,
  get, publish, retire, apply for one tenant, installation counts) and
  `src/control/platform-catalog.ts` calls it with the cross-tenant session,
  mapping tenant ids to slugs so no id reaches a client.
- **Tenant, organisation, and identity tools** (`src/control/operations.ts`,
  `platform-operator`):
  `list_tenants`, `get_tenant`, `create_tenant`, `update_tenant` (name and
  lifecycle state), `get_tenant_organization_tree`,
  `create_tenant_organization`, and `update_tenant_organization` (rename or
  reparent). Member, invitation, role, passkey-recovery, and credential
  Operations expose the same bounded organization administration as REST.
  Stable reads return only their closed, non-secret schemas. Sensitive
  one-time material is created by explicit actions and delivered through its
  secure handoff; tokens, credential material, and invitation links are never
  returned by ordinary read Operations.
- **Reconciliation tools:** `platform-operator` may inspect
  `get_reconciliation_report` and invoke `reapply_reconciliation`. A tenant-bound re-apply may change only that
  tenant's Organization tree and audience scopes and never performs orphan
  cleanup. An all-tenant re-apply may reconcile realm-wide audience scopes and
  remove derived orphan scopes; it still never deletes an unclaimed Keycloak
  Organization.
- **Identity and guide tools:** `platform-operator` receives `whoami` (role
  `Platform operator`; scope `platform`; tenant count) and `platform_guide`, whose
  instructions tell the client to use only Operations offered to the session.
- **Catalog, notice and audit tools** (`platform-operator`):
  `list_catalog_entries`, `get_catalog_entry`, `list_platform_audit`,
  `publish_catalog_entry` (version N+1 from a whole definition; tenants
  without overrides updated in place, overridden ones flagged),
  `retire_catalog_entry`, `apply_catalog_update_for_tenant` (forces one
  tenant, discarding its overrides). A refusal is a tool result with a code
  (`CATALOG_INVALID_DEFINITION` with `problems`, `CATALOG_ENTRY_NOT_FOUND`,
  `CATALOG_UNCHANGED`, `CATALOG_NOT_INSTALLED`, `CATALOG_UPDATE_FAILED`,
  `PLATFORM_CATALOG_UNAVAILABLE` when no loaded module administers a catalog).

### Moving a sub-organisation

A reparent is atomic in the registry — one `UPDATE platform.org_unit SET
parent_id`, with the closure trigger rewriting `platform.org_unit_closure` in the
same transaction — and a depth-ordered best effort in Keycloak, which cannot join
that transaction. Everything refusable is refused before the write (unknown unit,
foreign or unprovisioned parent, cycle, the depth cap measured at the deepest
descendant, sibling slug collision). If a node's reprojection then fails, the
call answers `409 CONTROL_ORG_UNIT_PROJECTION_INCOMPLETE` naming each node that
did not land: the move is committed, the mirror is behind, and re-sending the
identical request finishes it. The expected `organizationPath` of every node is
derivable from the registry alone, which is what makes that state reportable.

### What a tenant's lifecycle state means

`status` holds a TENANTSTATUS value — `active`, `inactive` or `suspended` — and
the registry is authoritative for it. The Keycloak projection is one rule: **the
tenant's Organization is enabled if and only if the tenant is `active`.** One
rule rather than a per-status table, so a state added to the catalog cannot land
on "enabled" by omission.

It is applied through **Keycloak's own admin API**
(`PUT /admin/realms/{realm}/organizations/{id}`), not through a new SPI route.
`OrganizationModel.enabled` is a native field with a native endpoint; the SPI
exists for what Keycloak has no concept of, and every method added to it costs a
jar and image rebuild against a runtime whose non-public server SPIs have no
cross-minor stability. The same `openshapeforge-auth-api` service account
reaches both, and its `realm-management` `manage-realm` is exactly what the
organizations admin resource requires. Writes are read-modify-write so the
`openshapeforge.*` hierarchy attributes ride along untouched.

What disabling an Organization does, verified against Keycloak 26.5.3 rather
than inferred: it stops the organization's identity configuration — its identity
providers and the org-aware login flow — from being used. It is **not** a
session kill, and a member can still obtain a token with its own password.
Refusing sign-in for a suspended tenant is an application-side gate and nothing
reads `tenants.status` at session setup yet.

Two consequences worth knowing:

- Provisioning re-applies the projection. The SPI calls `setEnabled(true)` on
  every create and is upsert-shaped, so replaying the create of a suspended
  tenant would otherwise re-enable its Organization silently.
- `PATCH` writes the row first and mirrors second. If Keycloak fails, the status
  is already changed and the call reports why — the same recoverable, replayable
  half-applied state provisioning produces, not a rollback that would pretend
  Keycloak participates in a transaction.

`slug` is **immutable**, in the surface and not only in the console: it is the
Organization alias, the segment every descendant sub-org's path is built from,
and the URL key. A `PATCH` body carrying `slug` (or `id`, or either
`keycloak_*` column) is refused with `400 CONTROL_INVALID_INPUT` naming the
reason, rather than silently dropped — a caller that sends one and receives
`200` would reasonably believe it took effect.

The surface refuses every request with `503 CONTROL_PLANE_NOT_CONFIGURED`,
naming each missing variable, unless the whole `OPENSHAPEFORGE_CONTROL_*` block
is set. There is no partial mode: the dangerous shape is a working operator
login with an unset SPI secret, where provisioning writes the database and
Keycloak silently never happens.

## The page-config catalog

One hand-written query sits beside the generated entity surface:

```graphql
entityPageConfigs(entitySlug: String!): EntityPageConfigs
```

It returns the presentation configuration for one entity's generated web pages
— `listConfigs`, `detailConfigs`, `workspaceConfigs`, `createFormConfigBases`,
`editFormConfigBases`, each a `JSON` blob keyed by context — out of
`platform.entity_page_configs`, which `db:migrate` seeds from the compiler's
catalog. An unknown slug returns `null` so the caller can 404.

It is **authenticated but not role-gated**, deliberately: this is compiler
output describing how to lay out a page, identical for every tenant, and the
renderer needs it before it knows whether the user may read any row. What the
user can actually see is decided by the entity queries, which are role- and
RLS-enforced. The table is `tenantScoped: false` — no tenant column, no RLS —
because there is nothing tenant-specific in it.

## Multi-tenancy and the RLS session

Every operation runs inside `withDbSession` (`src/db/session.ts`): a
transaction that first sets the Postgres GUCs

```
app.tenant_id   app.user_id   app.roles   app.user_groups   app.scope
```

and then executes the query. The generated schema enables **FORCE ROW LEVEL
SECURITY** on every tenant-scoped table with a
`tenant_id = app.current_tenant()` policy (`app.*` helper functions are
created by the migration chain, STABLE/PARALLEL SAFE so the planner evaluates
them once per query). The engine additionally adds explicit
`tenant_id = $session` predicates to its SQL — defense in depth on top of
RLS.

Session rules:

- `tenantId` and `userId` are **required and must be UUIDs**; the session
  layer refuses unscoped/anonymous access before any SQL runs. GraphQL
  resolvers reject sessions without both as `UNAUTHENTICATED` (and missing
  DB config as `DATABASE_NOT_CONFIGURED`).
- `groups` only accepts UUIDs (max 256). Keycloak group *paths* arriving from
  tokens are silently filtered out — path → org-unit-UUID translation is a
  planned, separate concern.
- The richer multi-axis `rowScope` policies (group/user/bypass branches) and
  `app.scope` exist in the emitter and helpers but **no current table declares
  a rowScope** — all authored entities get the plain tenant-isolation policy
  today.
- `withSystemSession` is an audited break-glass wrapper (requires the
  `Platform.SystemBypass` role and a reason; writes
  `platform.system_bypass_audit` rows). It sets `app.bypass_rls`, which every
  emitted policy honours — plain and `rowScope` alike — so it is
  all-or-nothing over every tenant-scoped table in the manifest. In the local
  compose stack the `openshapeforge` superuser is exempt from RLS anyway.
- `app.bypass_rls` is not a flag a runtime connection can raise by naming it.
  A session that logged in as a runtime role (the API, a worker, or a login
  that is a member of one) is admitted only when the setting holds the
  credential derived from `OPENSHAPEFORGE_RLS_BYPASS_SECRET`, whose digest
  `db:migrate` bakes into `app.bypass_rls()`; `withSystemSession` and
  `withTenantBypassInTransaction` present it and nothing else in the runtime
  can; a runtime session that names the literal `'true'` gets an error, not an
  empty result. The literal is honoured only for a connection that did not log
  in as a runtime role (an administrator's seed) and for the migrate role and
  the `SECURITY DEFINER` functions it owns, which is how plugin SQL lifts RLS
  for one fixed statement. Such a function must name the tenant in every
  statement: a caller that already wrote `'true'` is honoured inside it.
  `app.tenant_id` remains a setting the runtime writes, so the credential
  removes enumerating or sweeping tenants, not naming a tenant whose id is
  known. See `apps/api/src/db/rls-bypass.ts`.

### The worker axis

A background worker that drains a queue is cross-tenant by nature: it claims
every tenant's pending rows so no tenant needs a worker of its own. Doing that
with `app.bypass_rls` works, but the grant is far wider than the need — a
worker that has to read 3 tables would get read *and write* on all 20
tenant-scoped ones, business data included.

So a table may instead name the worker role permitted to reach it across
tenants:

```yaml
- schema: platform
  name: jobs
  tenantScoped: true
  workerAccess: job-worker
```

which emits one extra disjunct in **that table's** policy and nowhere else:

```sql
USING (app.bypass_rls()
       OR (current_user = 'openshapeforge_worker'
           AND app.current_worker_role() = 'job-worker')
       OR (tenant_id = app.current_tenant()))
```

The two conditions answer different questions, and only one of them is a
question the database can answer.

- `current_user` is the **connected login role**. A worker process connects as
  `openshapeforge_worker`, provisioned with `openshapeforge_app` by
  `db:provision-roles` and equally `NOSUPERUSER NOBYPASSRLS`. A
  session cannot assume it: no membership is granted, so `SET ROLE
  openshapeforge_worker` from the app role is refused by PostgreSQL.
- `app.current_worker_role()` reads the `app.worker_role` GUC, which a worker
  sets on its own transaction (`withJobWorkerSession` in
  `apps/api/src/jobs/worker.ts`). It says *which* worker, so two plugins'
  workers sharing one login role keep separate queues.

Nothing is bypassed, so nothing is audited — the break-glass trail stays
readable rather than being buried under a poll loop's heartbeat.

Core declares this on `platform.jobs`, `platform.inbound_deliveries`,
`platform.extension_field_recomputes`, and `platform.mcp_event_subscriptions`.
The MCP worker claims subscription delivery state and sealed callback details.
`platform.entity_events` stays tenant-scoped and the target record read uses the
current subscriber's authorization.

Two properties worth being explicit about:

- **It widens.** Every other axis narrows within a tenant; this one crosses
  the boundary. It belongs on queue-shaped tables a worker drains, never on
  one holding tenant business data. The compiler rejects it on a table that is
  not `tenantScoped`, where it would grant nothing while reading as a grant.
- **It is a database boundary, since #223.** It was not always: with the GUC
  alone, anything that could set a GUC could claim to be a worker, and the
  only thing holding the line was that the API's request path never set it —
  a code boundary. Both processes connected as the same role, so PostgreSQL
  could not tell them apart. The role comparison is what changed that. The
  verification is a raw count: connected as `openshapeforge_app` with
  `app.worker_role = 'job-worker'` set by hand, `platform.jobs`
  counts **0** (`db/__tests__/worker-role-rls.test.ts`).

### The worker's grants

A second role is only worth having if it holds less. `openshapeforge_app` gets a
whole-schema DML sweep, so a newly generated entity is covered without a bespoke
migration; `openshapeforge_worker` gets an **enumeration** derived from the
manifest instead (`db/migrations/worker-role.ts`):

| source | what it covers |
| --- | --- |
| `workerAccess` | the queue a worker claims across tenants |
| `workerDml: true` | everything reached inside one tenant's session — the entity journal, a plugin's run tables and catalogs |

`workerDml` is the second declaration, a boolean rather than a role name: the
grant is made to the single worker LOGIN role, and it is legal on a **global**
table, where there is no policy at all and the grant is the only gate.

What that leaves out is the point. The worker holds nothing in the platform
control plane — `platform.connector_secrets`, `platform.api_keys`,
`platform.api_key_integrations`, `platform.tenants`,
`platform.entity_page_configs`, `platform.org_unit` and the connector
installation tables. It
also gets **no `ALTER DEFAULT PRIVILEGES`**: that is what makes the app role's
sweep future-proof, and giving the worker the same would auto-grant it every
table generated from that day on. A new table reaches the worker by declaring
`workerDml` and being picked up by the next migrate.

### The worker's connection string

`OPENSHAPEFORGE_WORKER_DATABASE_URL`, and `apps/api/src/roles/worker.ts`
**refuses to fall back to `DATABASE_URL`** — unset, set to the same value, or
naming any role other than `openshapeforge_worker` are all fatal at boot. A
silent fallback would put both processes back on one database identity, and it
would do it invisibly: the queue reads as empty and the poll loop reports
healthy.

## Authentication / authorization

`resolveSessionContext` (`src/auth/identity.ts`) supports three paths:

**1. Keycloak bearer** — active when `OPENSHAPEFORGE_API_VERIFY_BEARER_JWKS_URI`
and `..._ISSUER` are set (`..._AUDIENCE` optional). When an
`Authorization: Bearer` header is present, the token is verified against the
JWKS; **verification failure fails closed** to an empty session — it never
falls back to trusted-context, so bearer auth is not downgrade-attackable.
`OPENSHAPEFORGE_API_VERIFY_BEARER_AUTHORIZED_PARTIES` optionally pins the
token's `azp` claim to a comma-separated allowlist of OAuth client IDs. When
the variable is configured, a missing or unlisted `azp` is rejected while
issuer and audience checks remain in force; when it is absent, existing bearer
behavior is unchanged. A configured empty value admits no client.
Claims used: `tid` (tenant UUID — the test fixture sets it as a user attribute
mapped to the `tid` claim), `sub` (user id), `realm_access.roles`, and
`groups` (requires the group-membership protocol mapper). **A person's
organization roles do not come from the token.** They are the tenant's own
record, `platform.identity_relations.roles` for that (identity, tenant) — the
persona an invitation admitted them as (`org_admin`, `org_employee`) and the
OSF baseline beside it — expanded by the API through the realm's composites
(`generated/compiler/role-composites.json`, emitted beside the realm export)
exactly as Keycloak would have expanded them, and unioned with the token's
realm roles (`apps/api/src/auth/person-roles.ts`). `resource_access` is read
for **service identities only** (configured service accounts and API-key
exchanges, whose clients belong to one tenant): a client role on a Keycloak
user would be user-wide and apply in every organization the account is a
member of.

**Tenant from Organization membership.** A token with no `tid` names its
tenant through Keycloak's own `organization` claim instead — the Organization
Membership mapper of the built-in `organization` client scope, configured with
"add organization id", emits `organization.<alias>.id`. The Organization id is
not the tenant id; the link is the registry row the control plane stamps
(`platform.tenants.keycloak_organization_id`, matched together with
`keycloak_realm` against the token's `iss`). That one lookup happens before
the session has a tenant to scope by, so it goes through
`app.tenant_for_keycloak_organization(realm, organization_id)` — a point
lookup with a function-scoped RLS bypass, answering one id for one pair. It is
fail-closed: no membership id, no linked row, several memberships without an
`organization:<alias>` scope selecting one, or a surface that resolves sessions
without a database (`db` not passed) all leave the tenant unresolved. When both
are present `tid` wins, so a realm that still maps the attribute is unchanged.
Organization-local roles nested under a membership are parsed
(`identity.organizations`) but never merged into the effective role set.

**2. Customer-provisioned API keys** — `Authorization: Bearer osf_live_…`.
Routed by prefix BEFORE the JWKS path and never falling through, for the same
non-downgradable reason. A key is not a second source of roles: it names an
INTEGRATION, whose Keycloak service account is the identity, and the token
obtained for that service account is verified by the verifier above — same
JWKS, same pinned audience, same claim parsing. An optional per-key
`role_subset` is INTERSECTED with the resulting roles, never unioned, so a
subset written when the integration held more roles cannot resurrect them.
Requires `OPENSHAPEFORGE_API_KEY_SECRET_KEYS` (its own keyring, deliberately
not the connector one) and a complete bearer verifier; absent either, keys are
rejected rather than half-honoured. When the public issuer is unreachable from
the API runtime, `OPENSHAPEFORGE_API_KEY_TOKEN_URL` can name the trusted realm's
internal token endpoint. Without it, the endpoint is derived from the public
issuer. Token verification still pins the configured issuer and audience.
Provisioning lives at `/api/api-keys` and
on the GraphQL surface. Management requires `Platform.ApiKeys.Manage`.
`Platform.ApiKeys.IntegrationCreate` also authorizes creating an integration and
its first key via REST or MCP. A caller can grant only roles it holds, and only a session this
deployment can show to be a PERSON may manage keys at all. That carrier rule is
decided before any role (`auth/api-key/ceiling.ts`) and it asks ONE question of
the two admitted carriers: did this deployment classify the principal as a
person? A bearer carries the bearer path's own `principalKind: "person"`
verdict, which refuses a Keycloak service account holding
`Platform.ApiKeys.Manage` and a verified token whose principal could not be
named. The deployment's own HMAC-signed in-mesh bundle carries the class its
SIGNER established, inside the signature: trusted-context payload v3 adds a
`x-user-principal-kind` field to the signed bundle, so a caller cannot assert
it and a producer that authenticated nobody cannot borrow one. apps/web signs
`person` on one property it can check — the session holds the id token of an
OIDC authorization-code login, which a client-credentials grant never mints;
the health probe and every other internal producer sign no class and are
refused here. Every other credential is refused outright.

The verifier accepts **both v3 and v2** (`ACCEPTED_PAYLOAD_VERSIONS` in
`packages/auth/src/trusted-context.ts`), because the tiers that produce bundles
release separately from this package: a host's web tier, its MCP app and its
operational scripts sign v2 until they are redeployed, and rejecting v2 does
not fail those hops closed in some harmless way — it reads every one of them as
unauthenticated, so ordinary work stops across a deployment mid-upgrade. What
v2 can never do is carry a principal class. The class is not in its signed
payload, so a v2 bundle names an identity and says NOTHING about how it was
authenticated; the verifier therefore discards the `x-user-principal-kind`
header on a v2 match rather than reading it off the wire. Honouring it would
invert the whole control: anyone able to replay a captured v2 bundle could
append `person` and reach this surface. A v2 hop keeps doing the ordinary work
it always did and reaches credential management — or anything else reserved for
a verified human — only once its producer signs v3. The two payloads cannot be
confused (six fields beginning `v2` against seven beginning `v3`), and v1,
whose groups sat outside the signature, stays refused.

Nothing else may stand in for that class. In particular an identity link is
not evidence of an interactive human login: a Relation can be linked by an
administrator, can sit at `pending_confirmation`, and belongs to a service
identity as readily as to a person. `ceiling.ts` asks for the signed class and
for nothing else.

Every response that carries a credential — the two `/api/api-keys` 201s, the
canonical minting Operations and the two GraphQL mint mutations — is sent with
`cache-control: private, no-store, max-age=0` and `pragma: no-cache`. The
secret is returned once and is not retrievable afterwards, so a shared cache or
a browser's back button holding the only copy is both a disclosure and the only
place it still exists. Metadata reads on the same mounts are left cacheable.

The same feature is also reachable as canonical Operations, authored in
`packages/compiler/config/authoring/operations/api-key-integrations.yaml` under
the core `osf-api-keys` plugin and bound by
`apps/api/src/operations/api-key-operations.ts`:
`api-keys.create-integration`, `api-keys.list-integrations`,
`api-keys.get-integration`, `api-keys.list-credentials`,
`api-keys.get-credential`, `api-keys.issue-credential`,
`api-keys.revoke-credential`, `api-keys.update-integration-roles` and
`api-keys.disable-integration`, projected to REST under
`/api/api-key-integrations/*`. They are a third projection of the
same authority, not a second implementation: every handler calls
`auth/api-key/service.ts` and therefore the one ceiling, and an integration is
named by its stable `platform.api_key_integrations.id` — never by the derived
Keycloak clientId, which the realm reconciler rebuilds under the same row.
Reads select metadata only; a deployment without provisioning configuration
answers every one of them with a declared `503 NOT_CONFIGURED` rather than
half-managing its integrations.

`create-integration` registers an external party and hands over its first
credential. Its result keeps the two halves apart: `integration` is ordinary
metadata and `credential` is the one-time secret. The metadata comes out of the
SAME transaction that mints the key, from the activation statement's own
`RETURNING`, and not from a read-back afterwards — the plaintext credential
exists exactly once, in that answer, so any statement between minting it and
returning it is a step whose failure loses the secret while the mint has
committed, and whose retry provisions a second realm client and a second
credential. It and `update-integration-roles` are the only Operations here
that declare `external: write` and the only ones that can report
`502 PROVISIONING_FAILED`; a realm that refuses creation leaves the intent row
at `pending`, which authenticates nothing and is what the reconciler sweeps.

**Changing an integration's roles.** `update-integration-roles`
(`POST /api/api-key-integrations/update-roles`, input `integrationId`, `roles`
and the acknowledgement `confirmed`) replaces the role set of an `active`
integration; `roles` is the complete new set, not a delta, and an empty set is
admitted only where creation admits one. The ceiling is creation's: every role
in the new set must be held by the caller, while withdrawing a role is not
checked against the caller. A `pending` or `disabled` integration is refused
with `404 NOT_FOUND`, like key issuance. The service takes the integration lock that issue and
disable share, sets the service account's client roles on the entity-role
client to exactly the new set, and only then records `granted_roles` and
appends an `ApiKeyIntegration` / `api_key_integration_roles_changed` event to
`platform.entity_events`. The realm is set from what it maps now, withdrawing
before granting, so a refused realm call leaves the stored roles unchanged, the
account with no role neither set authorized, and a repeated request
converging. Keys are not touched: a key names an integration and its roles are
the service account's token roles (intersected with its `role_subset`), so the
change applies from the next request that reads the committed row, on every API
replica: both cached and in-flight exchanges are bound to the row's roles
version, read on each request. Local invalidation also stops new requests
joining the previous exchange. A key narrowed to roles that are
withdrawn keeps only the ones that remain, possibly none. The web integration
view offers it as the "Edit roles" record action on active integrations,
prefilled from `grantedRoles`.

Role updates commit their row and audit event in an independent transaction;
a later outer Operation failure cannot erase the record of a realm change.
If a row write, event write, read-back or commit fails after the realm changes,
compensation reacquires the integration lock and restores the currently recorded
roles, preserving any concurrent committed edit. Compensation is best effort:
if Keycloak or PostgreSQL remains unavailable, an operator error records that
reconciliation is required; the original failure is returned. An empty role set
first ensures that the existing client has the configured API audience mapper.
A key subset can also gain a previously named role when that role is later added
to the integration; the subset still never grants anything the service account
itself lacks.

**A fenced activation compensates recoverably.** The intent row commits before
the realm is touched, so the integration is visible and mutable while the
external call is in flight: an administrator can disable it, and the activation
is fenced on still finding its own `pending` attempt. When the fence refuses,
the realm client created in that window has to go — and that delete is best
effort, because the caller's answer is already decided and a realm that will
not cooperate must not become a different, misleading failure. What makes a
failed delete recoverable is that a row still carries the derived
`keycloak_client_id`, so the activation now WRITES that record before it tries
the delete, in its own transaction: `disabled`, with no client secret and no
credential under it. For the ordinary verdict the disable already wrote it; for
a row deleted out from under the attempt nothing named the client at all, and a
refused delete orphaned a confidential client with roles granted past every
later run. The record is a cleanup record, not a restored integration: it
authenticates nothing, and the update is guarded on
`client_secret_ciphertext is null`, so it can only ever move a row that was
never live. The reconciler picks such rows up by that same missing secret
rather than by a list of statuses, and for the same reason never rebuilds one —
minting a realm client and a fresh secret for an integration nobody activated
would be an enable nobody asked for.

**One transaction per request.** A writing canonical Operation is dispatched
inside the database session core opened for the session it verified — carrying
the identity link, the audit identity and the resolved access scope — and the
provisioning service JOINS that session rather than opening a second one next
to it (`activeDbSessionContext` in `apps/api/src/db/session.ts`). It passes the
active session back verbatim, after checking that its tenant and user are the
ones the ceiling already decided on; the joined session is never an
authorization source, and a mismatch fails loudly rather than running one
principal's statements under another's. Rebuilding a session from what the
service holds cannot work here: a rebuilt one has none of those three fields,
and a trusted-context person resolves to scope `self` rather than `tenant`, so
`withDbSession` refuses the substitution. Both api-key tables are fenced on the
tenant alone, so joining a narrower scope changes no row the service may read.

That session is handed out FROZEN, and a rejoin is recognised by its identity
rather than by its contents. The object reaches code outside `db/session.ts`
twice — as the second argument of every `withDbSession` callback and through
`activeDbSessionContext` — and while it was mutable, a holder could write
another tenant, a longer role set or a `person` class onto it and hand it back
with `independent: true`: a second transaction then opened with the edited
fields, and the nested fence, comparing the object against itself field by
field, agreed every time. Frozen, that assignment throws; a caller's own object
with the fields it wants is not the active session, so it is derived from the
carrier's facts and held to the fence as before.

The one exception is the intent row, which keeps its own transaction. It has to
be durable BEFORE the realm is touched: nested, it would roll back together
with the step that failed, leaving a realm client that no `pending` row names
and that the reconciler could therefore neither finish nor sweep.

**One page request is one statement, and so one snapshot.** The count, the
anchor's digest check and the page's own select are a single statement with
three CTEs, not three statements. Separately they took three snapshots of a
READ COMMITTED transaction, and a commit landing between them was visible to
the later ones and not the earlier: the digest matched, the page then resumed
after the anchor's *new* value, and a rename that moved the anchor later in the
order handed the caller back the very row the previous page had ended on — past
the refusal written for that case. `totalCount` could likewise describe fewer
rows than the page carried. One statement is what makes those three answers
agree regardless of isolation level, which matters because inside a canonical
Operation this listing joins the dispatcher's transaction and does not choose
its isolation. Proven with a real second connection committing inside the
request, at every statement boundary it has
(`apps/api/src/operations/api-key-cursor-db.test.ts`, "one page request is one
snapshot").

**Cursors are opaque, bounded, and not trusted.** A keyset cursor names the
previous page's last row by id and by a 16-character digest of that row's sort
value, never by the value itself. That is what makes it a fixed size: a cursor
that carried the value was as long as the value, and `display_name` is
unbounded `text` which the older REST and GraphQL mints accept any length of —
so every bound on such a cursor was also a bound on a name some row already
holds, and a row past it was a page the listing emitted and would not take
back. The value to resume after is read back out of the anchor row per request,
under the same tenant and subject predicates the page itself carries, so an id
outside that set resolves to no row and is refused rather than guessed at. The
only caller-supplied text left is the uuid, checked against what the `uuid`
type accepts before it is bound; the digest reaches no expression at all, being
compared for equality against one the database computes from the same ordering
expression. The query fingerprint does not cover any of this: it keeps a cursor
from resuming the wrong SET and is deliberately not a security boundary, being
derived from public inputs. A payload that will not parse, a sort or filter the
cursor was not issued under and an anchor no row answers to are the same
declared `400 VALIDATION` with the same message, so a cursor is not a probe for
another tenant's ids.

The digest is **required**, so a cursor issued before it existed — the
four-field payload this listing used to emit — is refused with that same
`400 VALIDATION`. A caller mid-walk across the deploy that added it reads the
listing again from its first page. A cursor is a page token with the lifetime
of one walk and nothing persists it, so there is nothing to migrate; accepting
a digest-less cursor and skipping the anchor check for it would keep the
silently-short page below reachable for as long as any client held one.

**A listing is not stable across a mutation of the row a cursor anchors on, and
says so.** Resolving the resume value from the anchor row per request means
resolving its CURRENT value. Rename the row a page ended on to a name that
sorts after everything left and the next page is empty: the listing would end
there with every remaining row unread, and a caller could not tell. Rename it
earlier and rows repeat. Carrying the value would fix it and is the option the
unbounded `display_name` rules out, so the cursor carries the digest instead —
enough to notice the move, not enough to undo it. Such a page is refused with
its own `400 VALIDATION` ("after names a row whose sort value changed…") and
the caller reads the listing from its first page again. What a keyset does give
and an offset does not is that an insert or a removal before the cursor cannot
shift a later page, which an offset answers with one row skipped and one
repeated.

That is a claim about inserts and removals, and not a snapshot of the catalog
across page requests: a row whose own sort value changes between two requests
moves in the order, and a walk may then reach it twice or not at all. That is
ordinary keyset pagination rather than an anomaly this listing closes — only
the anchor row's own movement is refused, because resuming from it is what
would end a walk early with rows unread. This is the listing's one accepted
anomaly in the sense that it is the one it refuses rather than absorbs, and it
is a visible one — see
`apps/api/src/operations/api-key-cursor-db.test.ts` ("a cursor whose anchor
moved in the order"). Paging a catalog while it is being renamed may therefore
need a retry from the first page; nothing silently answers short.

**The catalog's input bounds are the Operations', not the service's.** Both
minting Operations declare `displayName` as 1..200 characters and the
dispatcher applies that before a handler runs. The service does not repeat it:
`/api/api-keys` and the GraphQL mint mutations reach the same functions and have
accepted a name of any length since before the Operations existed, and an empty
credential name besides (the REST mount substitutes `rotated` only when the
field is absent). Adding the Operations' bound to the service would narrow both
published contracts without either of them changing. Nothing downstream needs
it: the realm's copy of the name is cut to what `CLIENT.NAME` holds, and the
cursor carries the row's id. An integration still needs a non-empty name, which
those surfaces also required — it names the realm client.

**Credential lifetime.** Three bounds, kept apart in
`auth/api-key/lifetime.ts` because they answer different questions.

*The contract's bound.* This is the canonical catalog's OWN policy and applies
to nothing else. The older `/api/api-keys` REST mount and the GraphQL mint
mutations keep no host maximum of their own and still accept any positive
number of days and `null`; the catalog's 366 is not retroactively imposed on
them, and adopting the catalog does not change what an existing client of those
endpoints may ask for. Both minting Operations bound `expiresInDays` to
1..366 and do not accept `null`. `null` reached the service as "never
expires", which is not something a generic integration form may request on
anyone's behalf; omitting the field takes the deployment default. The bound is
stated in the authored input schema, so every transport is refused before the
handler, and restated as `MAX_CREDENTIAL_TTL_DAYS` for a direct caller. It
belongs to the contract: no deployment can raise it, and it is never imposed
on the long-lived `/api/api-keys` and GraphQL mounts.

*The deployment's bound.* A host that needs a tighter rule declares one in
`OPENSHAPEFORGE_API_KEY_MAX_TTL_DAYS`, with an optional
`OPENSHAPEFORGE_API_KEY_DEFAULT_TTL_DAYS` beside it. Both are read with the
other provisioning variables (`runtime-config.ts`) and travel to the service
through `ApiKeyProvisioningConfig`, so all three surfaces resolve one rule and
a surface added later cannot mint outside it by forgetting to pass it. They may
only NARROW: a maximum above 366, a value below one day, a non-integer, or a
default outside the declared maximum is a configuration error that disables
provisioning (`503 NOT_CONFIGURED`) rather than one that widens anything. When
a maximum is declared, a refusal names the deployment's number rather than the
product's, and `null` stops being offered on the mounts that had it — declaring
a maximum lifetime says every credential expires.

*Defaults, and what an existing deployment sees.* The shipped default is 365
days, narrowed to the declared maximum when there is one. **Declaring nothing
changes nothing**: with neither variable set the long-lived REST and GraphQL
mounts keep accepting any positive number of days and `null`, exactly as
before, so no existing consumer is silently moved onto the contract's 366. No
migration is required to adopt this change; declaring a maximum is the
migration, and it applies from that moment on. Nothing is retroactive and
nothing is per-application: the policy is read at mint time and written into
one `expires_at`, rows that already exist — including non-expiring ones — are
never revisited, and authentication keeps reading the instant stored on the row
(`auth/api-key/store.ts`). A workflow application registers as an ordinary
integration and meets exactly these bounds; a host that needs a different rule
from its neighbours is a different deployment, not an exception list.

The reads also carry generic `interfaces.web.entities` declarations
(`ApiKeyIntegration`, and `ApiKeyCredential` nested under it), with keyset
cursor paging, sorting and name/status filters, plus the revoke and disable
record actions.

**What is proven, and what is not.** The suites below run against a real
PostgreSQL and, where stated, a booted application; the realm half is a stub
HTTP server speaking the slice of the Keycloak Admin API the provisioning path
calls.

Proven:

- a v2 producer reproduced literally reaches the current verifier, verifies,
  and arrives unclassified — including with `x-user-principal-kind` appended —
  while forged, tampered, stale, unsigned and v1 bundles are refused
  (`packages/auth/src/trusted-context-v2-compat.test.ts`);
- the four writing Operations and the reads succeed over the booted HTTP
  dispatcher for a signed v3 person whose login is linked to a Relation, with
  the service's rows shown to belong to the dispatcher's transaction by
  comparing each row's `xmin` against that transaction's `txid_current()`
  (`apps/api/src/operations/api-key-dispatcher-db.test.ts`);
- a failure after the handler discards the credential with the caller's
  transaction while the `pending` intent row survives; a realm that refuses
  leaves one `pending` row, no credential, one realm client and a declared
  `502`;
- both interleavings of create against a concurrent disable, with the realm
  held open inside `POST /clients`; and, with the realm refusing every delete,
  a never-activated `disabled` record left behind for a row that was disabled
  AND for one deleted out from under the attempt, each then swept by a later
  reconciler run against the same realm — swept and not rebuilt
  (`apps/api/src/operations/api-key-catalog-db.test.ts`);
- a malformed cursor anchor, and an anchor no row of the set answers to
  (forged, another tenant's, or deleted mid-walk), are the declared `400`
  before any cast; every cursor either listing issues walks to the end of every
  sort in both directions, one row per page, under four `DateStyle`/`TimeZone`
  pairs and over display names of 200, 1,000 and 20,000 code points — the last
  two being what the older surfaces accept and no value-carrying cursor could
  have taken back; and an anchor RENAMED mid-walk (forwards past the rest of
  the listing, backwards behind rows already read) or moved out of its derived
  status block is that same declared `400` rather than a silently short page,
  while an insert before the cursor and a rename of a row already delivered
  leave the walk reaching every row exactly once; and a cursor from before the
  digest existed is that same declared `400`
  (`apps/api/src/operations/api-key-cursor-db.test.ts`,
  `apps/api/src/operations/api-key-cursor.test.ts`);
- the page's three answers agree under a real second connection committing
  INSIDE one request, at every statement boundary it has: a rename that moves
  the anchor cannot hand the anchor row back, and `totalCount` cannot describe
  fewer rows than the page carries
  (`apps/api/src/operations/api-key-cursor-db.test.ts`);
- a verified identity link whose party is not a person does not classify its
  session as one, so a payload-v2 carrier with such a link holds no named
  action's person subjects and no person-only generic route; the audit identity
  it carries is unaffected
  (`apps/api/src/auth/principal-class.unit.test.ts`,
  `apps/api/src/db/__tests__/principal-class-session.test.ts`);
- the session a rejoin is recognised by is frozen, so neither the callback's
  argument nor `activeDbSessionContext` can be edited into another tenant,
  role set, principal class or application principal and handed back — nested
  or `independent`
  (`apps/api/src/db/__tests__/principal-class-session.test.ts`);
- `no-store` on both minting surfaces of a booted stack, and the carrier
  refusal of an unclassified bundle on both
  (`apps/api/src/auth/api-key/credential-no-store-db.test.ts`).

Not proven here, and still open:

- **No real interactive login is exercised.** Every suite signs its own
  in-mesh bundle with the deployment secret. That the web tier signs `person`
  for exactly an authorization-code session, and for nothing else, rests on
  `apps/web/src/lib/server/principal-kind.ts` and its unit test, not on a
  browser login against a real Keycloak. A host upgrade that reaches
  credential management therefore needs its own end-to-end login evidence.
- **No real Keycloak.** The realm is a stub, so realm-side behaviour under
  partial failure, concurrency or a realm reset is not covered beyond what the
  reconciler's own tests assert. The stub is what the interleavings need — a
  real server cannot be paused inside `POST /clients`, nor made to answer every
  read and refuse every delete — so the compensation and retry evidence above
  is stub evidence. That the admin paths it speaks are the right ones, and that
  a second delete of an already-deleted client is the no-op the compensation
  relies on, is the e2e suite's job and is reported separately.
- **A crash, as opposed to an error, is not simulated.** The `pending` row is
  shown durable across a failed realm call and a rolled-back caller
  transaction; a process killed mid-provisioning is reasoned about, not tested.
- **The web projection of the two minting Operations is still absent** — see
  below.

**Neither minting Operation is projected to web.** The secret property of both
carries the existing schema marker `x-osf-presentation: {component:
FieldSecret}`, which the compiler carries through verbatim into the canonical
contract and — as `packages/compiler/src/api-key-catalog.test.ts` shows by
building the projection under test — would carry into the web manifest on that
property and on no other. The marker is not yet enough on its own: the shared
web implementation that honours it is still being built, and until it has been
independently security-reviewed a generic entity form would render whatever its
Operation returns. Enabling the two actions afterwards is exactly this diff in
the catalog's `interfaces.web.entities.ApiKeyIntegration.operations`, and
nothing else — no renderer, no second entity, no change to any Operation:

```yaml
          create: { operation: createIntegration }
          recordActions: [disableIntegration, issueCredential]
```

Before that diff lands, the generic frontend must mask a `FieldSecret` result
property, keep it out of history, telemetry and any client-side store, and the
union and identity changes it depends on must pass.

A resolved key is also the ONLY carrier that produces an *application
principal*: the `integration_id` of the row the store resolved, carried as
`session.appPrincipal` and projected into `app.app_principal_id`, with the
session's class fixed at `application`. A named record action
([authoring.md](authoring.md)) matches an `integrations` subject against that
and nothing else, so:

- the grant follows the INTEGRATION, not the credential. Rotating or revoking
  one key does not move it; deleting the integration ends it.
- which CREDENTIAL resolved the session is carried too, as
  `session.appPrincipal.credentialId` (`platform.api_keys.id`, projected into
  `app.app_credential_id`). It is not what a grant names — it is what the
  action check re-reads. Because the grant survives rotation, the integration
  id alone cannot tell a live key from one revoked a second ago, so every
  record-action check verifies and locks that credential row and its
  integration inside the action's own transaction: unrevoked, unexpired
  against the wall clock, integration `active`, and the two naming each other.
  A revoke or a disable therefore either waits for an effect already in flight
  or is read by one that starts after it, and a credential withdrawn before
  the action authorizes nothing. No other principal class is affected — none
  of them carries an API-key credential to withdraw. The identity is the row's
  primary key and never the secret, and only the resolver writes it.
- that check is **point-in-time, at the gate**. Revocation and disabling
  cannot interleave with an effect, because each is an update the gate's locks
  serialize against. Expiry is the passage of time and no lock holds it back:
  an invocation admitted while the credential was live commits even if the
  credential expires while its effect runs, and every later check — including
  the bounded read's own, inside that same transaction — refuses. A holder
  may check again later in the transaction, but that establishes validity
  only at the later check, not at commit. The platform does not promise
  continuous validity for an admission it has already given.
- a direct bearer token of the same integration's Keycloak service account is
  classified `service`, not `application`, and satisfies no record action.
  Mapping `azp` back to an integration row would mean trusting a claim-to-row
  lookup that cannot distinguish a re-pointed or separately created realm
  client, so it is deliberately not done. An application that needs a record
  action presents its key.
- organization automation and every other configured service account are
  likewise `service`. Nothing about their existing access changes; they simply
  hold no named action, which is the default for every principal.
- a trusted-context bundle names no application principal at all, however it
  is spelled in the headers. The reader builds the session from the bundle's
  tenant, user, roles and groups and nothing else.

An entity may also decide which classes reach its generated CRUD and derived
search at all (`authorization.principalClasses`, [authoring.md](authoring.md)).
That is the enforced answer to "do not grant a workflow role to an API key's
service account": an entity that declares a record action for integrations
excludes `application` from its generic routes by default, so a broad role on a
key no longer reaches the collection behind the per-record grant.

### Self-service integration profiles

Administrators with organization security and key management access set up profiles
through the canonical REST or MCP Operations. Use `api-keys.create-integration-profile`,
configure the integration's Operation and record grants, then approve linked accounts
with `api-keys.update-integration-issuers`. Profiles start with no keys or service
account roles. Use the security and record-grant interfaces to configure access.

A verified person with integration key creation access uses
`api-keys.list-approved-integrations` and issues a key for the selected profile with
`api-keys.issue-credential`. Issuance requires account approval for every person,
including key managers. Issuing a key leaves the person's session permissions
intact. Removing an approval blocks further issuance. Revoke existing credentials
separately when they should stop working.

For an issuer who can only issue keys for approved profiles, assign
`Platform.ApiKeys.ProfileIssue` to their linked membership. Supply
`allowedEndpoints` when creating the profile to opt into the REST ceiling. Only profiles created
with that ceiling are eligible for this permission. A profile administrator can
replace its endpoints through the integration restrictions operation. An empty list denies business calls. Omitting the list on
an existing unrestricted profile preserves its original issuance policy.

For a server-side profile key, each call must satisfy the method and path list
and the underlying Operation and record permissions. The same key can read
`GET /api/rest/openapi.json` to discover its permitted methods. Keep server
keys in the integrating application's secret store.

### Personal API keys

An integration key (above) is the ORGANIZATION's credential for an external
party: it names an integration, runs as that integration's own service account,
and outlives whoever created it. A personal key is the other kind: a person
mints it for THEMSELVES, and a request made with it acts as that person.

**Format and routing.** `osf_user_<lookupId>_<secret><crc>` — the integration
format with its own prefix, so a secret scanner can tell the kinds apart and the
session resolver routes on the prefix alone; neither kind is ever resolved by
the other's path. The stored half is a SHA-256 hash in
`platform.personal_api_keys`, a table of its own beside `platform.api_keys`.

**What a request with one may do.** Resolution
(`auth/api-key/personal-resolve.ts`) reads the CURRENT state on every request:
the key row (secret, expiry, revocation, and dormancy — a key unused for 90
days stops working), the owner's realm account (it must exist and be enabled;
read through the provisioner's admin client, cached 30 seconds per process),
and the owner's membership row in the tenant (it must be `linked`, read
uncached). The roles are then computed exactly as for that person's own login —
`personOrganizationAuthority` in `auth/bearer-session.ts`, shared by both paths:
membership roles expanded through the realm composites, RelationGroup roles and
custom-role permissions — and intersected with the key's `role_subset`, which
narrows and never widens. Issuer-wide realm roles are NOT carried: a key is
bound to one organization. So withdrawing a role from the person withdraws it
from all their keys on the next request, and disabling the account or blocking
the membership (`MEMBER_ACCESS_BLOCKED`) stops every key they hold, with
nothing to revoke. An unreachable realm is a `503`, not a refusal.

The session's `credential` is `personal-key` and its `principalKind` is
`person`: audit records the person (`actorKind: person`), row ownership and
named-person record actions see them, and `personalKeyId` records which key
they acted through. Everything that needs a person to be PRESENT refuses the
credential: no API key, personal or not, reaches any key management
(`auth/api-key/ceiling.ts`), and OAuth-scoped Operations refuse it as they
refuse an integration key.

**Who sees and manages them.** Personal API-key permissions are `Platform.*` client roles.

| Role | Grants |
|---|---|
| `Platform.ApiKeys.Personal` | Mint, list, read and revoke your OWN personal keys. |
| `Platform.ApiKeys.PersonalCreate` | Mint your own personal key through REST or MCP. An administrator with `PersonalRevoke` can retire that key. |
| `Platform.ApiKeys.PersonalRead` | See every person's personal keys in the organization — metadata only. |
| `Platform.ApiKeys.PersonalRevoke` | Revoke any person's personal key in the organization. |

Nobody mints a key for somebody else; there is no Operation for it. Holding
The shipped `org_admin` composite carries `Personal`, `PersonalRead` and
`PersonalRevoke`. The `org_employee` composite carries `Personal`.
The service states the owner or oversight predicate on every statement, and RLS
on `platform.personal_api_keys` (`db/migrations/api-keys.ts`) carries the same
one: a session reads its own rows, or every row of its tenant with an oversight
role; it updates its own, or any with the revoke role; it inserts only rows it
owns; nothing deletes outside an audited bypass. The single tenant-without-user
session — credential resolution — is the one that reads before an owner is
known, through `app.personal_api_key_tenant(lookup_id)` as for integration keys.

**Operations** (`operations/personal-api-keys.yaml`, the core `osf-api-keys`
plugin), REST under `/api/personal-api-keys/*` and MCP:

| Operation | REST | Role |
|---|---|---|
| `api-keys.list-my-personal-keys` | `POST mine/list` | `Personal` |
| `api-keys.get-my-personal-key` | `POST mine/get` | `Personal` |
| `api-keys.create-my-personal-key` | `POST mine/create` | `Personal` or `PersonalCreate` |
| `api-keys.revoke-my-personal-key` | `POST mine/revoke` | `Personal` |
| `api-keys.list-personal-keys` | `POST list` | `PersonalRead` |
| `api-keys.get-personal-key` | `POST get` | `PersonalRead` |
| `api-keys.revoke-personal-key` | `POST revoke` | `PersonalRevoke` |

`create-my-personal-key` takes `displayName`, an optional `roleSubset` (every
role named must be held by the caller now) and `expiresInDays` (default 30,
at most 90 — a personal key always expires), and returns the secret once with
`no-store` headers. Writes take the acknowledgement `confirmed: true`. Another
person's key is `404` on the owner Operations, and an organization is never
crossed. Revocation is idempotent and keeps the first instant and actor;
`revokedByAdministrator` tells the owner when somebody else withdrew a key, and
`platform.entity_events` records a `PersonalApiKey` event —
`personal_api_key_created`, `personal_api_key_revoked` or
`personal_api_key_revoked_by_administrator`, with the owner and the actor. The
web projection has two entities: `MyPersonalApiKey` (`/my-api-keys`) and the
oversight list `PersonalApiKey` (`/personal-api-keys`). Personal keys need only
a database to be managed — no keyring and no realm write — and the resolver
needs the bearer issuer and the `OPENSHAPEFORGE_KEYCLOAK_*` admin settings,
without which it answers `503` rather than accepting a key it cannot check.

A personal key also works on MCP: the shared `/api/mcp` mount (in host mode as
well) and the organization's own resource `/<alias>`, as `Authorization: Bearer
osf_user_…`. On `/<alias>` the key's tenant must be that organization, or the
request is refused with `403 ORGANIZATION_RESOURCE_FORBIDDEN`. The key acts as
its owner there as everywhere: the same roles, minus any narrowing, and no OAuth
scopes. Integration keys remain refused on the MCP resources.

The end-to-end proof is
`apps/api/src/auth/api-key/__tests__/personal-api-key.e2e.test.ts`, against the
real realm and database.

### Where an API key may be used from, and browser keys

Both key kinds take an optional network allowlist, `allowedIps`. Integration
keys also take `allowedOrigins` (web sites) and `allowedEndpoints`, which
together make a **browser key**. All are set at creation
(`api-keys.create-integration`; personal: `allowedIps` on
`api-keys.create-my-personal-key`). An integration's lists are edited with
`api-keys.update-integration-restrictions`
(`POST /api/api-key-integrations/update-restrictions`, the management role): a
list that is given replaces that list whole, a list left out keeps its value.
Changes apply to every key of the integration from its next request. The rules
live in `apps/api/src/auth/api-key/restrictions.ts`:

- **`allowedIps`** — at most 20 IPv4/IPv6 addresses or CIDR ranges; any other
  address is refused with `403 API_KEY_RESTRICTED`. The address is the one the
  API derived through its trusted proxy hops (`API_TRUST_PROXY`, default one
  hop): the server stamps `request.ip` into `x-openshapeforge-client-address`
  on every request and discards whatever a client sent under that name. A
  deployment whose proxy chain does not put the caller's address in the
  trusted `X-Forwarded-For` hop must fix that first.
- **Browser keys** — non-empty `allowedOrigins` (at most 10 exact origins,
  https except for localhost, no paths or wildcards). A key in a web page is
  public, so origins do not protect the key; they stop other sites from using
  it in their visitors' browsers. What protects the organization is that a
  browser key is **deny by default**: it may call only the endpoints in
  `allowedEndpoints` (at most 50, each `<GET|POST> /api/<path>`, a `:name`
  segment matching one path segment, e.g. `GET /api/rest/v1/relations/:id`).
  An empty list means it can call nothing. The request is matched against
  `x-openshapeforge-request-target`, which the server stamps from the routed
  method and path (after the `/<alias>/api/...` short-address rewrite) and a
  client cannot set. GraphQL, MCP, the control plane and key management can
  never be listed. The key also needs an `Origin` naming one of its sites, and
  its roles still apply on top.
- **Every other key** — an integration without web sites and every personal
  key — is refused when a browser presents it (any `Origin` header).

CORS (`apps/api/src/rest/api-key-cors.ts`) covers the REST surface under
`/api/`, not GraphQL, MCP, the control plane or routes with their own
`OPTIONS`. The preflight carries no key, so it is answered for any origin with
`GET, POST` and the `authorization, content-type` headers, never with
`Access-Control-Allow-Credentials`. Only a response to a request carrying an
integration key gets `Access-Control-Allow-Origin`; the resolver has already
refused every such key that does not admit that origin and endpoint.

The end-to-end proof is
`apps/api/src/auth/api-key/__tests__/api-key-restrictions.e2e.test.ts` (and the
allowlist case in `personal-api-key.e2e.test.ts`).

### What makes a session a `person`

The `person` class is the server's own positive verdict that a HUMAN
authenticated, and it has exactly two sources: the bearer path's reading of
verified token claims (`auth/bearer-session.ts`), and the class a
trusted-context producer signed inside its bundle's HMAC (payload v3, above).
A carrier that states neither is `unknown`.

Nothing a session merely *carries* reaches the class, and the identity ↔
Relation link in particular does not — not even when the party it names is of
the deployment's person type. The link is a row this server read under RLS
rather than a claim, which is what makes it tempting, and it is still the
wrong question:

- a link row exists for MACHINES. `ensureServiceIdentityLink` records one for
  every API-key service account on its first session.
- the party a link names is administrator input. `link_identity` admits any
  identity against any Relation the tenant holds, so a party's
  `relation_type` is a fact about a row somebody chose — and a machine
  identity linked to a person Relation is a permitted, ordinary arrangement.
- a `pending_confirmation` link names a candidate an e-mail matched and
  nobody has confirmed.

So `resolvePrincipalClass` (`db/session.ts`) never consults it. Which identity
acted (`app.audit_identity_id`) and which party it acts as
(`app.relation_id`) are different questions and are still answered from that
same link, for every carrier that has one.

**What this costs a producer that still signs v2.** Its sessions are
`unknown`, so they reach none of the surfaces that depend on the person class:
a named record action's `users`, `roles` or `groups` subjects; an entity whose
`principalClasses` omits `unknown`; and `platform.principals.classOf`, which
answers `unknown` rather than inventing a person. Redeploying the producer so
it signs v3 is what admits those surfaces — the same remedy as for credential
management, and the same one in both directions.

**What it does not cost.** Everything else behaves exactly as before: roles,
scopes, the view/edit/delete axis of the record ACL, tenant isolation, the
acting Relation and the audit identity. The compiler's derived
`principalClasses` default always includes `unknown`, and an entity that
declares no policy admits every class, so ordinary generated CRUD, generated
search and the generic MCP tools are unaffected for these sessions.

A runtime module reads the same classification through
`platform.principals` ([plugins.md](plugins.md)): `classOf(session)` answers
`person`, `application`, `service` or `unknown`, and `application(session)`
answers the verified integration id or `undefined`. Both refuse any session
object but the live one this invocation was handed, and neither authorizes
anything — a module that needs a permission asks `platform.records`.

**3. Trusted-context HMAC headers (v2)** — the internal service-to-service
path (`packages/auth/src/trusted-context.ts`). Header names:

| Header | Content |
| --- | --- |
| `x-tenant-id` | tenant UUID |
| `x-user-id` | user UUID |
| `x-user-roles` | comma-separated roles |
| `x-user-groups` | comma-separated Keycloak group paths |
| `x-openshapeforge-context-timestamp` | `Date.now()` milliseconds |
| `x-openshapeforge-context-signature` | hex HMAC-SHA256 |

The signature covers the newline-joined payload
`"v2" \n timestamp \n tenantId \n userId \n roles \n groups` using
`OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET`; verification enforces a ±5-minute
timestamp window and constant-time comparison. v1 (unsigned-groups) payloads
are no longer accepted. **If the secret env var is unset, all
trusted-context headers are rejected** (signed or not); the `allowUnsigned`
escape hatch is honored only when no secret is configured and is meant for
unit tests. The signing scripts in this repo (`scripts/e2e-crud-proof.ts`,
the e2e harness, the k6 suite) default the secret to
`openshapeforge-local-dev-context-secret`; `apps/api/.env.example` ships the
same value, so an `.env` copied from the example works with them against a
running API out of the box.

**Role enforcement:** the generated CRUD engine enforces the per-entity
`authorization.roles` lists at request time, **fail closed**, for GraphQL and
REST alike (`requireEntityOperation` in `src/graphql/generated-crud.ts` —
both APIs delegate to the same functions). Per operation (list/get → `read`,
create, update, delete) the session's roles must intersect the entity's
allow-list or the request is rejected with `FORBIDDEN` (HTTP 403 on REST)
**before any SQL runs** — forbidden mutations open no transaction and journal
no entity events. Details:

- The allow-lists come from the manifest's `source.authorization.roles`
  block: per operation, the deduplicated sorted **union of the authored
  (Dutch) role names and their Keycloak-normalized (English) forms** — bearer
  tokens carry the normalized names from the generated realm, trusted-context
  callers typically send the authored names; both match. Comparison is exact
  and case-sensitive.
- A generated-CRUD-eligible table without role metadata (stale artifacts predating the
  bridge) is **denied** with a distinct "no role metadata" message.
- Error messages name only the entity and operation, never the allowed role
  list (no role enumeration for authenticated probes).
- Relationship traversal requires the **target** entity's `read` roles.
- An empty-body update is authorized by the `update` role alone.
- Profile-level read roles (`profileAuthorizations`) are **not** enforced —
  deferred; no profile surface exists in the generic CRUD engine today.
- Trusted-context callers MUST send (and sign) `x-user-roles`; a session with
  no matching role is 403 on every entity operation.

**Explicit field permissions:** persisted fields retain their own
`authorization.roles.read` and `authorization.roles.write` rules in the
runtime manifest, including nested JSON members and collection items. An
entity write grant does not override an explicit field role. A permitted
record remains readable, with unauthorized values returned as `null`; required
protected output properties remain present but nullable. Filtering or sorting
by a value containing unreadable members is refused rather than exposing an
ordering or count oracle.

Caller writes to unauthorized fields are refused, including a guessed value
equal to the stored value. Entity web update forms submit only changed fields,
including ordinary unprotected fields. Updates can omit protected values. At JSON object
nodes with protected children, an update is a member patch: omitted members
remain stored, and the complete merged value is validated before saving.
Protected object collection items carry an opaque compiler-managed
`__osfItemId`, generated by the runtime on create. Include that identity when
editing or moving an existing row: patches match by identity within that
collection, so reordering cannot transfer hidden information to another row.
A new row omits the identity. Unknown or duplicate identities are refused;
removing a row containing values the caller cannot remove is refused. The
web renderer carries identities automatically and hides them from the form.
JSON values without protected children keep their ordinary replacement
semantics. Trusted writers also retain object replacement semantics, subject
to immutability. Nested `immutable` and
`writtenBy` rules retain their complete paths and cannot affect an unrelated
top-level field with the same name. Trusted operation writers remain an
internal boundary; caller input is checked before a plugin handler receives
those write services.

Runtime object-merge writes on protected JSON columns materialize the merged
value against the locked stored row before checking its full saved schema and
immutable members. Hidden or encrypted siblings stay stored and are never
returned through that internal merge operation without read permission.

**Field-level classification:** columns carrying a restricting data
classification (`pii` / `bsn` / `confidential`, from the field's own
`classification` block or its semantic type) are enforced in that same shared
layer — `redactRow` and `assertClassifiedQueryFieldsAllowed` in
`src/graphql/generated-authz.ts`, called from `generated-crud.ts` — so every
transport inherits them:

- A session holding **no write grant** on the entity (none of the roles listed
  under `create`/`update`/`delete`) reads those columns as `null` on the
  single, list and relationship-traversal paths.
- The same session is refused with `FORBIDDEN` (HTTP 403 on REST) when it
  filters or sorts a list by a classified field — `totalCount` and ordering
  would otherwise recover the value redaction withheld. A `<field>In` filter
  counts as that field.
- A compiler-derived embedded default sort on a classified column is dropped
  for such a session (falling back to primary-key order) rather than failing
  an otherwise legitimate traversal.
- Create/update responses can expose classified values because the operation
  already required an entity write grant. Explicit field read roles are still
  enforced on those responses.
- **A classified column is nullable in the GraphQL schema however it is
  authored.** Redaction produces a `null` the read contract has to admit;
  rendering a `required: true` classified column as `String!` would turn that
  null into a non-null execution error that propagates to the nearest nullable
  parent, so one redacted field would null the whole row — and inside a
  non-null connection, the whole page. The column stays `NOT NULL` in Postgres
  and required on create; only reads may answer `null`.
- Shipped entities declare live classifications, including confidential
  `Relation.notes`; these controls protect current data and are not merely an
  extension hook.

Entity-derived roles are appended to the `erp-provider` client during realm
generation (deduplicated against the hand-authored role list, first wins);
with the current entities they all coincide with hand-authored roles, so they
act as a safety net for future entities rather than adding rows today.

Scope resolution: a role listed in `APP_TENANT_BYPASS_ROLES` (env,
comma-separated) yields scope `tenant`; else `group` when groups exist; else
`self`. With no rowScope policies live, scope currently has no effect on
visibility.

**4. Capability grants** — `Authorization: Grant <grantId>.<secret>`, accepted
only by Operations declared with `auth.mode: capability`. Not a session
resolver path: the operations runtime resolves the token into a grant
session with a tenant, no user and no roles, so a grant reaches only the
Operations it lists, on its subject record and on the records it delegates (at
most sixteen, each for the intents written on the grant), and nothing else on
this surface.
See [capability-grants.md](capability-grants.md).

## The entity-event journal

`platform.entity_events` (defined in `config/platform-schema.yaml`;
tenant-scoped, RLS'd, `domainInternal` so it has no GraphQL surface):
`id, tenant_id, aggregate_type, aggregate_id, event_type, payload (jsonb),
sequence (identity bigint), occurred_at`.

**What emits:** every generated CRUD `create`/`update`/`delete` appends
exactly one event **inside the mutating transaction**
(`src/platform/entity-events.ts`), with `aggregate_type` = the entity's
single-query name (e.g. `relation`), `aggregate_id` = the row id, and payload
`{ table, schema, operation }`. Reads append nothing; failed cross-tenant
mutations journal nothing (the e2e suite asserts all of this).

**Realtime consumer:** authenticated `GET /api/events` streams committed entity
changes across API replicas. Each `resource.changed` frame carries a canonical
`entity`, record `id`, and `change` (`created`, `updated`, `deleted`), with the
delivery cursor in the SSE `id`. Clients refetch through their existing Operations.
Bearer credentials belong in request headers, never query parameters. Reconnect
with `Last-Event-ID`; unavailable or expired cursors (24 hours), and initial
connections, receive `stream.reset` with `reason: cursor_expired` and a current
cursor. Refetch active views on reset. Comment heartbeats also carry checkpoints;
clients retain these even when no visible change was emitted. Streams rotate
after 55 seconds and revalidate the session while connected.

Generated CRUD writes event and policy-column snapshots in its transaction.
A short tenant-local projector transaction assigns delivery cursors only to
committed journal rows. Writer transactions never wait for the projector lock;
late commits receive later delivery cursors. Live reads enforce entity roles
and current database RLS; deletion hints evaluate the generated read predicate
against the retained policy columns with the reader's current session. No titles,
record bodies, secrets, or mutation instructions are sent. Plugin event append
joins the active Operation transaction; plugin writers must explicitly append
events for their own mutations. Dynamic Service dependencies and native browser
notification presentation are outside this transport.

There is **no general API query**
over the journal; `listEntityEvents` exists in code and is used by the e2e
suite reading Postgres directly through the same RLS session layer. The
journal is append-only by convention: no core path deletes events
(`test:perf` runs accumulate rows), and the only core update assigns the
delivery cursor. The database does not enforce it — the tenant-isolation
policy on `platform.entity_events` covers all commands, so code running as the
application role can update or delete its own tenant's events.

## Environment configuration

From `apps/api/.env.example` (copy to `apps/api/.env`; defaults match the
compose stack):

| Variable | Purpose |
| --- | --- |
| `OPENSHAPEFORGE_ROLE` | which role `src/index.ts` starts; `api` (default) is this server, any other value names a module-contributed worker role ([plugins.md](plugins.md#worker-roles)) |
| `PORT` / `HOST` | listen address (default `3001` / `0.0.0.0`) |
| `NODE_ENV` | `production` disables GraphiQL and makes schema drift fatal |
| `LOG_LEVEL` | fastify log level (`debug` surfaces the drift-ok line) |
| `DATABASE_URL` | Postgres; without it the API serves `DATABASE_NOT_CONFIGURED` errors |
| `OPENSHAPEFORGE_API_VERIFY_BEARER_JWKS_URI` / `_ISSUER` / `_AUDIENCE` | Keycloak bearer signature, issuer, and audience verification (JWKS URI or issuer unset ⇒ a request presenting a bearer is refused as unavailable, 503 — never downgraded to trusted-context, never run as nobody; the web host forwards the person's token, so set these wherever a web app runs) |
| `OPENSHAPEFORGE_API_VERIFY_BEARER_AUTHORIZED_PARTIES` | optional comma-separated exact allowlist for the verified token's `azp`; configured empty rejects every party |
| `OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET` | trusted-context HMAC secret; the example default matches the repo's signing scripts (unset ⇒ trusted-context rejected) |
| `OPENSHAPEFORGE_RLS_BYPASS_SECRET` | operator secret behind the credential a runtime presents to lift row-level security for an audited system session; `db:migrate`, the API and every worker of one database must share it (unset in production ⇒ derived from `OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET`; unset elsewhere ⇒ the local default). After changing it, run `db:migrate` and restart the runtimes |
| `APP_TENANT_BYPASS_ROLES` | comma-separated roles that grant `tenant` scope |
| `OPENSHAPEFORGE_CONTROL_VERIFY_BEARER_ISSUER` / `_JWKS_URI` / `_CLIENT_ID` | control-realm operator verification; `_CLIENT_ID` pins `azp`, not `aud` |
| `OPENSHAPEFORGE_CONTROL_KEYCLOAK_BASE_URL` + `KEYCLOAK_CLIENT_SECRET_OPENSHAPEFORGE_AUTH_API` | how provisioning reaches the SPI in the tenant realm; the secret shares its name with the realm generator's |
| `OPENSHAPEFORGE_CONTROL_KEYCLOAK_TENANT_REALM` / `_CLIENT_ID` | optional overrides (default `openshapeforge` / `openshapeforge-auth-api`) |
| `OPENSHAPEFORGE_PUBLIC_ORIGIN` + `OPENSHAPEFORGE_MCP_RESOURCE_ORIGINS` / `OPENSHAPEFORGE_MCP_CLIENTS` | the audiences and clients of the per-organization `mcp-resource:<alias>` scope the control plane provisions with every Organization; the public origin is required for the control plane, the other two optional — see [mcp.md](mcp.md#per-organization-resources) |
| `OPENSHAPEFORGE_PRODUCT_NAME` | the name the deployment calls itself where a person or a model reads it: MCP browser handoff pages, the upload tool, the gateway client's name in `whoami` (default `OpenShapeForge`); `OSF_INTEGRATION_HOST_NAME` narrows the handoff pages' host name beside it |
| `OPENSHAPEFORGE_CONTROL_MCP_AUTHORIZED_PARTIES` | comma-separated `azp` allow-list of the platform administrator MCP (`/api/control/mcp`); default: the operator client |
| `API_RATE_LIMIT_MAX` / `_WINDOW_MS` | anonymous budget per window (default 600 / 60s) |
| `API_RATE_LIMIT_MAX_TRUSTED` | budget for a signed trusted-context caller (default 5× the anonymous budget) |
| `API_RATE_LIMIT_MAX_SUBJECT` | budget per verified bearer subject, i.e. per person (default: the anonymous budget) |
| `API_RATE_LIMIT_MAX_SERVICE` | budget per organization service identity, e.g. the durable workflow worker (default: the trusted budget) |
| `API_RATE_LIMIT_REDIS_URL` | shared limiter store; unset ⇒ in-memory, budget enforced per instance |
| `API_REQUEST_TIMEOUT_MS` / `DB_STATEMENT_TIMEOUT_MS` | whole-request and per-request statement budgets |
| `DB_SHARED_READ_TRANSACTION_TIMEOUT_MS` | shared-read metadata transaction budget; positive milliseconds, default `1000`; remains bounded when the ordinary statement budget is disabled |
| `DB_SHARED_READ_ADMISSION_PROBE_MS` | ordinary-slot strategy probe for shared-read metadata; positive milliseconds, default `5`; cold/busy admission falls back to the reserved backend, without replaying or cancelling admitted work |
| `DB_MAINTENANCE_ADMISSION_TIMEOUT_MS` | connection admission budget for atomic maintenance during shared reads; positive milliseconds, default `1000`; expiry is an internal retryable database-busy error, before provider I/O |
| `GRAPHQL_MAX_DEPTH` / `_ALIASES` / `_COST` / `_TOKENS` / `_DIRECTIVES` | query-hardening caps |

## Rate limiting

The limiter runs **before** authentication — that ordering is the control, not
an accident: it is what protects the authentication path itself. So the budget
a request gets is chosen from what it can prove about itself *there*, with no
database read and at most a bounded local signature check.

| Tier | Key | Budget |
| --- | --- | --- |
| anonymous | client IP (via `trustProxy`) | `API_RATE_LIMIT_MAX` |
| trusted | tenant + user from a trusted-context header whose **HMAC verifies** | `API_RATE_LIMIT_MAX_TRUSTED` |
| subject | issuer + `sub` of a bearer token whose **signature and issuer verify** and whose `aud` names this API or an organization resource | `API_RATE_LIMIT_MAX_SUBJECT` |
| service | issuer + `azp` of such a token from a **configured** organization service identity (`OPENSHAPEFORGE_ORGANIZATION_SERVICE_IDENTITIES`, `preferred_username` = `service-account-<azp>`) | `API_RATE_LIMIT_MAX_SERVICE` |

`API_TRUST_PROXY` defaults to one reverse-proxy hop. A hop count trusts the
immediate socket peer: use it only when every route to the API passes through
the trusted ingress. A direct peer can otherwise supply its own forwarded IP.
Where ingress addresses are known, prefer the supported IP/CIDR allowlist.
`0` or `false` uses the socket address; hops beyond the configured count remain
untrusted.

Sending the identity headers without a valid signature does not buy the higher
tier — it falls back to the IP-keyed anonymous budget. Trusted callers are keyed
per tenant+user rather than per service, so one runaway integration cannot
consume the allowance of everything else holding the same secret.

Bearer callers are keyed on the **verified** subject (#886). Keyed on the
client IP, every person behind one proxy address — a web app forwarding for all
its users, or one office NAT — and the durable workflow worker shared a single
anonymous budget, and the long-lived `/api/events` stream was refused. Keying on
an unverified `sub` would hand out a fresh budget per forged token, so the
token's signature and issuer are checked with the cached JWKS (the
issuer-bound verifier; no audience, no database). The check is bounded at
`VERIFY_BUDGET_MS` (250 ms): a cold or unreachable JWKS, a forged, expired or
foreign token, or a token without `sub` all fall back to the IP-keyed anonymous
budget, so the protection in front of the authentication path is unchanged.
A token minted for another client of the realm (an `aud` that is neither
`OPENSHAPEFORGE_API_VERIFY_BEARER_AUDIENCE` nor a URL under
`OPENSHAPEFORGE_PUBLIC_ORIGIN` / `OPENSHAPEFORGE_MCP_RESOURCE_ORIGINS`) earns no
bucket of its own either.
Unknown key ids trigger at most one JWKS refetch per cooldown.

**How big a person's budget is (#939).** The subject default stays the
anonymous budget, 600 requests a minute, and that is a deliberate choice from
real use, not from the automated journeys. Since the web client stopped
re-reading pages for every change hint (#954), a full page load costs a person
about ten to fifteen requests and navigating inside the app fewer; 600 is
forty or more page loads a minute, every minute, which no person clicking
reaches, while a client that loops is stopped within the minute. The sales-flow
browser journey (`bun run test:evidence --journey sales-flow`) is not a person:
it does sixteen full page loads in about twenty seconds, about 260 requests of
the seller's bucket per flow (its `request-budget` attachment records them),
and three flows back to back put about 700 into one minute. Sandboxes therefore
set `API_RATE_LIMIT_MAX_SUBJECT=1200` explicitly in their `.env` (written by
`bun run dev:sandbox`); the journey itself asserts that one flow stays well
inside the production budget, so a chatty client still fails the evidence.

`/api/events` (also under an organization's short address) is counted in its
own bucket per key, with the same tier: the stream reconnects about once a
minute and is additionally capped per person by concurrent streams, so it can
neither starve nor be starved by the same caller's ordinary requests.

The limiter's 429 body carries `code: "RATE_LIMITED"` (besides the
`x-ratelimit-*` headers). It is answered before any handler runs, which is how
a caller such as the durable workflow worker tells it from an Operation's own
429 and knows a write was not executed.

**API keys get no tier of their own either**, for the same reason. It is
tempting: a key is checksum-verifiable with no I/O, so the limiter could
classify one without a database read. But the CRC32 in an `osf_` key is a
format check, not a MAC — anyone can mint a syntactically valid key — so a tier
keyed on it would hand out a second budget to any caller willing to fabricate
one. API key traffic is therefore counted in the anonymous IP tier alongside
everything else unverified.

The consequence is worth stating plainly: several external parties behind one
egress IP share one budget, and a busy integration can crowd out interactive
traffic from the same address. The levers for that are `API_RATE_LIMIT_MAX` and
a shared Redis store, not a new tier. A genuine per-key quota belongs after
session resolution, keyed on the verified key id — the same place per-subject
bearer budgets belong.

**Across replicas.** With `API_RATE_LIMIT_REDIS_URL` set, all instances share one
budget (counter and TTL move in a single atomic Redis call). Without it the
store is in-memory and N replicas mean up to N × the budget — still bounded,
just loosely. If the store is unreachable the request proceeds **uncounted**
rather than failing: a store outage must not become an API outage. Those are
counted in `rateLimitMetrics.storeErrors`.

Health and readiness probes are never throttled. `/api/ready` is the single
readiness route for core and runtime-module dependencies: a failed module check
appears in the existing `checks` object and makes the response `503`, with no
private failure details in the response.

## Local stack

`docker-compose.local.yml` (`docker compose -f docker-compose.local.yml up
-d --build`):

| Service | Image / build | Port | Notes |
| --- | --- | --- | --- |
| `platform-db` | `pgvector/pgvector:pg17` | **5434**→5432 | `openshapeforge` / `openshapeforge` / db `openshapeforge_dev` |
| `keycloak-db` | `postgres:18-alpine` | internal | Keycloak's own DB |
| `keycloak` | built from `packages/keycloak-spi` | **8181**→8080 (`KEYCLOAK_PORT`) | `start-dev --import-realm`, org feature on, admin `admin`/`admin` |

Both database volumes carry the Postgres major version they hold
(`platform-db-data-pg17`, `keycloak-db-data-pg18`), because a major version bump
needs a fresh volume rather than an in-place upgrade. A machine that ran an
earlier revision of the compose file still has the unsuffixed
`openshapeforge_platform-db-data` / `openshapeforge_keycloak-db-data` volumes:
those are stale, and `docker volume rm` them once you have confirmed you do not
want what is in them. The platform DB starts empty on its new volume — run
`bun run db:provision-roles` once, then `bun run db:migrate`.

Keycloak imports **two generated** realms — regenerate both with `bun run
generate` before first compose up. `--import-realm` imports every file in the
import directory, and the compose file mounts one bind per realm.

`keycloak/openshapeforge-realm.json` (realm `openshapeforge`) is the **tenant**
realm. The development-identity authoring layer
(`test/fixtures/authoring/development-identities`) adds neutral identities
(password `test`) with a `tid` tenant attribute: `tenant-a-admin`,
`tenant-a-user`, `tenant-a-no-access` (tenant `11111111-…`) and
`tenant-b-user` (tenant `33333333-…`). The root `authoring.config.yaml` mounts
that layer, so these users are in every generated tenant realm, not only the
local one: a production realm keeps them with passwords read from the
environment instead of `test`. The interactive client is
`openshapeforge-gateway` (secret `dev-secret`) — the e2e suite uses it for the
password-grant bearer test.

`keycloak/openshapeforge-control-realm.json` (realm `openshapeforge-control`)
is the **control** realm `apps/admin` signs platform operators in against —
separate on purpose, so no operator identity exists in the realm tenants log
into. Dev users (password `test`): `platform-operator` (holds the
`platform-operator` realm role) and `platform-noaccess` (holds none). The
interactive client is `openshapeforge-admin-gateway` (secret
`admin-dev-secret`). No user here carries a `tid` — an operator is in no
tenant.

`bun scripts/e2e-crud-proof.ts` walks a full signed-header CRUD lifecycle
against a running API and doubles as a live smoke test (remember to set the
context secret, above).

### Reference labels on entity reads

For generated entity `list` and `get` requests, append
`?referenceLabels=true` to request labels for all visible references or
`?referenceLabels=customerId,stageId` to choose fields. Each record envelope
can include a `references` object beside `data`. Keys are source field names,
and values are display labels rendered from the target's existing template.
Stored values in `data` keep their original types.

In GraphQL, select `references` on the get result or on a list's
`data { items { references } }`. A reference label requires access to the
target record and its display values. Unreadable or unresolved labels are
omitted.
