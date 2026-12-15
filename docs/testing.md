# Testing and proof gates

Everything test-shaped in this repo is derived from the generated manifest,
so coverage extends to new entities automatically.

## Proof gates

```sh
bun run check:authoring-local   # authoring catalog compiles deterministically
bun run check:generated         # artifacts fresh + deterministic, no orphans
bun run check:ts-nocheck        # compiler @ts-nocheck baseline does not grow
bun run typecheck:compiler && bun run typecheck:api
bun run test:compiler           # compiler unit tests (bun test packages/compiler)
bun run test:web                # apps/web pure modules (after generate)
bun run test:e2e                # manifest-driven GraphQL e2e suite (needs Postgres,
                                # shared across worktrees — see below)
bun run test:e2e:report         # same suite + HTML report
bun run --cwd apps/api test:migrations   # migrator vs throwaway scratch DBs
bun run test:perf               # k6 load suite (needs k6 + a running API)
bun run scan:dependencies       # OSV-Scanner scan of both Bun lockfiles
```

**`check:ts-nocheck`** (`scripts/check-ts-nocheck-baseline.mjs`) is an
incremental safety gate for compiler typecheck coverage.
The checked-in `config/ts-nocheck-baseline.json` records the current
directives; adding a directive or leaving a cleaned-up entry in the baseline
fails the gate. This does not claim that the existing compiler type errors are
resolved. Each future cleanup should remove the directive and its baseline
entry in the same change, so the baseline only shrinks.

## Dependency vulnerability scan

`bun run scan:dependencies` runs the pinned OSV-Scanner `2.3.8` binary against
the root `bun.lock` (the complete workspace graph) and the separate
`deploy/script-sandbox/bun.lock`. Missing lockfiles fail the check.
The wrapper downloads the platform-specific release only after verifying its
SHA-256 checksum, then prints the package, version, advisory, CVSS, source, and
fixed-version fields when findings exist. It uses the OSV database over HTTPS
and does not require secrets.

The gate threshold is any known OSV vulnerability, including advisories without
a CVSS severity (`--all-vulns`). Exit codes are preserved from OSV-Scanner:

- `0`: packages were scanned and no vulnerabilities or findings matched.
- `1`: at least one vulnerability or finding matched the threshold.
- `127`: scanner error; `128`: no packages were found; `129`–`255`: other
  non-result errors. Wrapper/setup failures use `2`.

The scan must be run against the current lockfile before dependency changes are
merged. OSV-Scanner's `bun.lock` support is the reason this gate does not use
`bun pm scan`.

The required dependency check also scans Maven manifests with Trivy (high
and critical) and runs Gitleaks 8.30.1 on the full history reachable from
`HEAD`. Reproduce the latter in a full checkout with
`gitleaks git . --log-opts=HEAD --redact=100 --ignore-gitleaks-allow`.
Only reviewed historical false positives belong in `.gitleaksignore`. Use
exact commit/path/rule/line fingerprints, never a path-wide exemption or a
secret value. Report suspected leaks privately and rotate credentials.

For a new false positive, prefer a clearly synthetic fixture that does not
trigger the rule. A cleanup commit does not erase the original match from the
PR history. Squash merges also change commit IDs: a PR-only fingerprint will
not cover a still-matching line in the squash commit. If unavoidable, arrange
a reviewed follow-up for the new fingerprint immediately after the squash;
never treat a real credential as a false positive.

Manifest checks intentionally include unfixed advisories. If a fix is not
available, ask the package owner to review removal, replacement or a vendor
patch. Keep the finding blocking; do not suppress it with an image exception.

Each image workflow scans its locally built runtime image before publishing.
Fixable high and critical findings block publication. The API and sandbox
verification builds refresh the Debian runtime stage even on a cache hit for
the Bun install. The sandbox pushes the verified image. API and Keycloak use
a second build to stage an untagged index with SBOM and provenance. Before
assigning release tags, `scripts/tag-scanned-image.sh` compares the ordered
runtime layer hashes with the scanned image. The index digest is not expected
to match the local image ID because of the additional attestations and labels.

Image exceptions require review by the repository code owner, the exact
affected package and path, justification and expiry. Record review in the PR;
check live protections separately from the checked-in ruleset. The Keycloak
image maintainer must revisit the [Guava exception](../packages/keycloak-spi/.trivyignore.yaml)
on each base update and before expiry, and remove it when the vendor ships a
fix. Do not silently renew it. No lockfile or secret exception follows from
an image exception.

**`check:generated`** (`scripts/check-generated-artifacts.mjs`):

- **Double-run determinism** — generates everything twice in-process and
  hashes each artifact group separately (database, referentiedata, authoring
  UI, Keycloak, and each plugin individually); any byte of drift fails.
- **Stale** — every artifact on disk must equal a fresh in-memory
  generation ("Run `bun run generate` and include the generated changes").
- **Temp-write proof** — all artifacts written to a temp dir must land as
  exactly one file each (catches path collisions/normalization surprises).
- **Coverage** — when `apps/web` exists, the generated + on-disk web shards
  (entity manifests, server actions) must match
  `expectedGeneratedCrudEntityCount` (currently `117` for the production
  composition, plus `2` with the record-action test layer and `1` with the
  extensible acceptance layer — bump it when adding an entity with a Web
  contract) and agree name-for-name. Skipped in a repo with no `apps/web`.
- **Orphans** — files under compiler-owned or plugin-owned generated
  roots/files that a fresh generation would not produce fail the check.

**`check:authoring-local`** (`scripts/check-authoring-local.mjs`) — double
generation hash over all artifacts, every JSON schema in
`packages/compiler/config/schemas/` parses, and the active manifest has a
non-empty table set.

> [!WARNING]
> **The pipefail lesson.** `bun test`'s exit code disappears the moment you
> pipe its output — `bun test … 2>&1 | tail` exits with `tail`'s status, so a
> red suite can look green in a script or CI step. Always prefix piped test
> invocations with `set -o pipefail;` (the repo's own test headers spell it
> out, e.g. `apps/api/src/db/__tests__/migrations.test.ts`:
> `set -o pipefail; bun test src/db 2>&1`). The same applies to
> `check:generated`/`check:authoring-local` when piped.

## The manifest-derived e2e suite

Location: `apps/api/src/graphql/__tests__/` — one spec file per concern over
a shared harness:

| File | Concern |
| --- | --- |
| `schema-drift.e2e.test.ts` | preflight: DB schema matches the bundled manifest, else fail fast with the remedy that fits the direction of the drift (see [One Postgres, many worktrees](#one-postgres-many-worktrees)) |
| `entity-crud.e2e.test.ts` | per entity: create, get, filtered list, sort, update, delete |
| `entity-relationships.e2e.test.ts` | belongsTo/hasMany traversal + aggregates |
| `entity-events.e2e.test.ts` | each mutation appends exactly one `created`/`updated`/`deleted` journal event; reads append none; sequences increase |
| `entity-security.e2e.test.ts` | unauthenticated rejection; cross-tenant RLS invisibility; cross-tenant deletes fail and journal nothing |
| `transport-auth.e2e.test.ts` | public health query; invalid bearer fails closed; real Keycloak password-grant token drives CRUD (skipped unless bearer verification is configured — see below) |
| `control-provisioning.e2e.test.ts` | tenant → root Organization, sub-organisation → child Organization, both through the real SPI, then RLS isolation of the provisioned tenant (skipped unless the control plane is configured — see below) |
| `coverage.e2e.test.ts` | backstop: every eligible entity is classified into the full-CRUD lifecycle set or the partial-policy set |
| `e2e/harness.ts` | transport, auth helpers, request/event capture, describe/test wrappers, cleanup lifecycle |
| `e2e/entity-factory.ts` | manifest-driven row factory (recursively satisfies required FKs, mirrors the engine's column rules) |

Properties worth knowing:

- **Auto-coverage** — full-lifecycle suites loop over manifest entities with
  all five operations enabled. Partial-policy entities are kept in a separate
  set-membership backstop; compiler/transport contract tests assert emitted
  and omitted operations without trying to create rows through a disabled
  mutation. A new entity is classified after `bun run generate`, with zero
  test-code changes.
- **Transport** — by default it runs the real graphql-yoga handler
  **in-process** against the compose Postgres; set
  `E2E_API_URL=http://127.0.0.1:3001` to drive a running API over HTTP
  instead. Entity-event assertions always read Postgres directly through the
  same RLS session layer the API uses.
- **Isolation** — two random tenants per run; created rows are tracked and
  drained (children before parents) in the last `afterAll`.
- **Request + event capture** — every GraphQL request/response and every
  journal read is captured per test and persisted to
  `.e2e-report/requests.json` for the HTML report.
- **The three bearer tests are opt-in.** They skip unless the API is configured
  to verify bearer tokens, because a suite that silently ran them against no
  verifier would prove nothing. Both variables are needed — the harness fetches
  its token from the issuer, the API verifies it against the JWKS:

  ```sh
  export OPENSHAPEFORGE_API_VERIFY_BEARER_ISSUER=http://localhost:8181/realms/openshapeforge
  export OPENSHAPEFORGE_API_VERIFY_BEARER_JWKS_URI=$OPENSHAPEFORGE_API_VERIFY_BEARER_ISSUER/protocol/openid-connect/certs
  ```

  With only the issuer set the API rejects every bearer as `UNAUTHENTICATED`
  and the three tests fail rather than skip. With the compose Keycloak up
  (`docker compose -f docker-compose.local.yml up -d keycloak`), the suite runs
  206 pass / 0 skip.
- Keycloak knobs: `E2E_KEYCLOAK_CLIENT_ID` (default `openshapeforge-gateway`),
  `E2E_KEYCLOAK_CLIENT_SECRET` (`dev-secret`), `E2E_KEYCLOAK_USERNAME`
  (`tenant-a-admin`), `E2E_KEYCLOAK_PASSWORD` (`test`). Existing realms are not
  updated by realm import: verify the four seeded test users in Keycloak or
  re-import a disposable test realm to apply their explicit verified-email flags.
- **The provisioning tests are opt-in the same way**, and for the same reason —
  they reach a real Keycloak through the identity-configuration SPI, so without
  one they would prove nothing. They skip unless the control plane is configured
  *and* an operator token can be obtained from the **control** realm:

  ```sh
  export OPENSHAPEFORGE_CONTROL_KEYCLOAK_BASE_URL=http://localhost:8181
  export KEYCLOAK_CLIENT_SECRET_OPENSHAPEFORGE_AUTH_API=openshapeforge-auth-api-secret
  export OPENSHAPEFORGE_CONTROL_VERIFY_BEARER_ISSUER=http://localhost:8181/realms/openshapeforge-control
  export OPENSHAPEFORGE_CONTROL_VERIFY_BEARER_JWKS_URI=$OPENSHAPEFORGE_CONTROL_VERIFY_BEARER_ISSUER/protocol/openid-connect/certs
  export OPENSHAPEFORGE_CONTROL_VERIFY_BEARER_CLIENT_ID=openshapeforge-admin-gateway
  ```

  Control-realm knobs mirror the tenant ones: `E2E_CONTROL_CLIENT_ID`,
  `E2E_CONTROL_CLIENT_SECRET` (`admin-dev-secret`), `E2E_CONTROL_USERNAME`
  (`platform-operator`), `E2E_CONTROL_PASSWORD` (`test`). The suite creates a
  tenant with a run-random slug and deletes both the Organizations and the
  registry rows afterwards, so repeated runs do not accumulate tenants — the
  control surface has no delete of its own, by design.
- **Point `DATABASE_URL` at the restricted role** (`openshapeforge_app`) to
  exercise the RLS assertions for real. The privileged `openshapeforge` role in
  the compose stack is `SUPERUSER`, which bypasses row-level security outright,
  so a cross-tenant test that passes under it has only proven the application's
  own `WHERE` clause.

### One Postgres, many worktrees

`bun run test:e2e` connects to `DATABASE_URL`, which defaults to
`openshapeforge_dev` on the compose Postgres. **Every git worktree on the
machine shares that one database**, and `bun run db:migrate` stamps the
migrating branch's manifest checksum into it. So a checkout that declares one
entity more than yours leaves `openshapeforge_dev` holding a table your branch
does not declare, and `schema-drift.e2e.test.ts` then fails the whole suite on
your branch — which has changed nothing.

The preflight tells the cases apart and prints only the remedy that fits:

- **The database is empty.** `bun run db:migrate` builds it.
- **The database is behind your branch.** Nothing in it is outside what your
  branch declares, so `bun run db:migrate` carries it forward. If that refuses
  non-additive drift, `bun run db:reset` rebuilds the disposable database —
  destroying its rows, and only until the next worktree rebuilds it again.
- **The database carries schema your branch does not declare.** The message
  names the offending tables and columns. That is another branch's build;
  point the suite at a scratch database instead, which leaves everyone else's
  `openshapeforge_dev` where it is:

  ```sh
  ADMIN="${OPENSHAPEFORGE_MIGRATE_DATABASE_URL:-$DATABASE_URL}"
  psql "${ADMIN%/*}/postgres" -c 'create database openshapeforge_e2e'
  OPENSHAPEFORGE_MIGRATE_DATABASE_URL="${ADMIN%/*}/openshapeforge_e2e" bun run db:migrate
  DATABASE_URL="${DATABASE_URL%/*}/openshapeforge_e2e" bun run test:e2e
  ```

  The two URLs stay separate on purpose: creating and migrating need the
  privileged role, while the suite keeps running as whatever `DATABASE_URL`
  names, so the RLS point above survives the move to a scratch database.

  Recreating `openshapeforge_dev` works too, at the cost of its data — and only
  until the next worktree rebuilds it.

Either way the failure is **not** a regression in the branch under test. Drop
the scratch database when you are done (`drop database … with (force)`) —
abandoned ones accumulate on the compose Postgres and are indistinguishable
from live ones to the next person.

## Optional account web proof

The account directory integration fixture accepts a migrated, disposable database
through `OSF_ACCOUNT_SOURCE_TEST_DATABASE_URL`. Its database name must start with
`osf_sandbox_account_`. The fixture runs its API assertions without a browser.
Set `OSF_ACCOUNT_WEB_PROOF_RUNNER` to a trusted host script to add browser checks.
The fixture invokes the script with Bun against a temporary loopback API.

The script receives these environment variables:

| Variable | Fixture value |
| --- | --- |
| `OSF_ACCOUNT_PROOF_API_URL` | Loopback API address |
| `OSF_ACCOUNT_PROOF_TOKEN` | Account directory reader token |
| `OSF_ACCOUNT_PROOF_DENIED_TOKEN` | Token for a user denied directory access |
| `OSF_ACCOUNT_PROOF_MANAGER_TOKEN` | Account manager token |
| `OSF_ACCOUNT_PROOF_MANAGED_ID` | Account used for management checks |
| `OSF_ACCOUNT_PROOF_RELATION_TOKEN` | Token with directory and Relation read access |
| `OSF_ACCOUNT_PROOF_RELATION_ID` | Relation visible to the Relation reader |
| `OSF_ACCOUNT_PROOF_RELATION_ONLY_TOKEN` | Token with Relation read access |
| `OSF_ACCOUNT_PROOF_RECORD_ID` | Account used for record checks |

The runner must exit with status zero on success and clean up its browser and
other child processes. The fixture kills the runner after 60 seconds. Keep the
temporary bearer tokens out of logs and artifacts.

## HTML report

`bun run test:e2e:report` (`scripts/render-e2e-report.ts`) runs the suite
with bun's JUnit reporter and renders a self-contained
**`.e2e-report/index.html`**: summary counts, collapsible per-entity suites,
failure details, every GraphQL request/response and journal read attributed
to its test, plus raw runner output. Raw data sits alongside as
`requests.json` and `junit.xml`. The script **exits with the suite's exit
code**, so it can gate CI while always producing the report.

## k6 performance suite

`bun run test:perf` (`scripts/run-perf.ts` → `apps/api/perf/
generated-crud.perf.js`). Requirements: `brew install k6` and a running API
(`bun run dev:api`); the runner health-checks `API_URL` (default
`http://127.0.0.1:3001`) first.

- **Scenarios derived from the manifest** — every full-CRUD entity gets
  its own constant-VUs lifecycle scenario: create (required FK dependencies
  created recursively) → get → list → update → delete, dependencies deleted
  in reverse. **Self-cleaning per iteration** — only append-only
  `platform.entity_events` rows accumulate.
- **Thresholds derived too** — per entity **and** per op:
  `http_req_duration{entity:<slug>,op:<op>} p(95) < PERF_P95_MS` (default
  800 ms), plus `http_req_failed rate<0.01` and `checks rate>0.99`. A new
  entity is load-tested (and budgeted) automatically.
- **Signing inside k6** — the script HMAC-signs the v2 trusted-context
  payload with `k6/crypto` per request, mirroring
  `applyTrustedContextHeaders` (empty roles/groups).
- **Tenant isolation** — the runner mints a fresh `PERF_TENANT_ID` per run,
  so load-test rows are RLS-isolated from dev data.
- Tuning env: `PERF_VUS` (default 5/entity), `PERF_DURATION` (15s),
  `PERF_P95_MS` (800), `API_URL`, `PERF_TENANT_ID`/`PERF_USER_ID`,
  `OPENSHAPEFORGE_INTERNAL_CONTEXT_SECRET`.
- Output: **`.perf-report/index.html`** (per entity/op avg/med/p95/p99/max +
  threshold verdicts + raw k6 output) and `summary.json`. Exits with k6's
  exit code, so threshold breaches fail CI while the report still renders.

## Migration tests

`bun run --cwd apps/api test:migrations` runs the real migration chain
against throwaway scratch databases created and dropped on the compose
Postgres (admin URL `SCRATCH_ADMIN_DATABASE_URL`, defaulting to the compose
superuser); the live `openshapeforge_dev` database is never touched. See
[migrations.md](migrations.md).
