# Keycloak enrollment continuation

The existing OSF provider image includes an optional decorator for Keycloak
26.7.3's native passwordless registration required action. It delegates native
challenge, attestation verification and credential storage unchanged. The child
login theme stores its existing platform/timestamp label automatically; no
browser label prompt is shown.

Native organization invitation registration in its original browser already
completes SSO. Email verification in another browser starts a detached required
action session, which stock Keycloak ends with “Account updated”. After native
registration reports SUCCESS, the decorator can resume normal completion.

Opt in through the **account** client's attribute
`osf.passkey-enrollment-return-origin`, an exact application origin. The host application's
account-console reconciler supplies its development application origin. Other realms
and unconfigured clients retain stock completion. The continuation additionally
requires an enabled user, verified email, the detached-session note, exactly one
enabled native organization and its configured return URL on that same origin.
HTTPS is required, with one exception that does not depend on the environment:
an `http://localhost` or `http://127.0.0.1` origin, on any port, is accepted
wherever the attribute is set, production realms included. It exists for local
tests; do not configure such an origin on a deployed realm. Userinfo, query
parameters, fragments and other origins are rejected.
An ambiguous or unsafe return retains the standard completion page.

Only the detached completion note and bounded return URL are changed. Keycloak
creates the native SSO session; the application then performs its own regular
OIDC/PKCE exchange. No application tokens are injected and no second credential
assertion is needed after registration. This does not grant organization roles:
the host application's own admission rules (an invitation, or an existing
Relation carrying the person's e-mail; see
[docs/identity-providers.md](../../docs/identity-providers.md)) and relation/group
membership determine admission.

Run policy tests with `mvn -f pom.xml test`. Build the pinned Dockerfile, publish
an immutable image, then adopt its digest through the consuming deployment.
The automatic-label script is derived from Keycloak 26.7.3's Apache-2.0 script;
keep native credential serialization and error handling synchronized on upgrades.

For the same opt-in origin, successful native passkey enrollment can replace a
previous different user's SSO session in this browser. The provider logs out
only the session matching the current root authentication session; it never
lists or removes another device's sessions. An enabled enrolled user, exactly
one enabled organization, and its bounded return URL are required. Failed or
cancelled enrollment and unconfigured realms keep stock behavior.

The replacement finishes native required actions and action-token invalidation
without creating a different user's session under the old session ID. The child
theme follows the bounded `account_changed=1` return. Consuming applications must
remove their saved OIDC user on this marker and start normal OIDC/PKCE login;
the newly registered passkey authenticates the new account. The marker carries
no identity, token, role or permission. This does not bypass admission checks.

## Re-invitations of existing members

Keycloak's native `invite-existing-user` endpoint sends a signed `ORGIVT` mail,
including for someone who is already a member. Its stock handler displays an
expired-action heading for that valid already-member case. The OSF handler
inherits native signature, expiry, invitation, organization and email validation.
For an enabled, verified current member only, it consumes the invitation and
returns to the organization's configured app URL, bounded by the same account
client origin above. It does not create an SSO session, complete required actions,
add membership or grant roles. The app still performs normal login and admission.
New members and realms without this opt-in retain native handling. The shared
origin is intentionally one host app-return policy for both enrollment and
existing-member invitations; deploying this provider enables both continuations
in realms already configured with that origin. Audit events distinguish this
return with `osf.invitation_outcome=existing_member_return`.

The browser proof uses a separately started disposable image on port 8183 and
Mailpit on port 8025 (SMTP reachable from the container on host port 1025). Set
`INVITATION_PROOF_KEYCLOAK=http://127.0.0.1:8183` and
`INVITATION_PROOF_ADMIN_PASSWORD` for that disposable server's `proof-admin`, then
run from the repository root:

```sh
node apps/web/node_modules/@playwright/test/cli.js test --config apps/web/keycloak-invitations.config.ts
```

The proof creates and removes its own realm, opens the actual SMTP mail in
Chromium, checks the app return and absence of an identity cookie, and refuses
consumed, revoked, tampered, disabled-organization and foreign-return cases.
The app return in this proof is a login-entry fixture, not an authenticated host
journey. Reports, screenshots and video are retained under `.runtime/`.

## MCP resource scopes for dynamically registered clients

The opt-in `osf-mcp-resource-scopes` client-policy executor runs at two native
Keycloak boundaries. `REGISTERED` attaches explicitly registration-enabled resource scopes as
**optional** scopes in the DCR transaction, before its response. Explicit `registration-scopes` can also make supporting OpenID scopes available when a client registers a smaller scope set than it later requests. It changes no
user role grants, default scopes or callbacks. Supporting scopes cannot also be the resource scope of any configured binding. They use lowercase
names (`[a-z][a-z0-9_-]*`), excluding `openid`; they require registration opt-in.
An organization-free binding cannot attach `organization`. The scopes may expose
claims for roles already held by the user, but do not grant those roles. `AUTHORIZATION_REQUEST`
validates one exact RFC 8707 `resource` and records its configured scope in a server-owned client note after native scope, redirect and PKCE validation, before login and consent. The required `osf-mcp-resource-scope-binding` authenticator must be the first browser-flow execution; it projects that note idempotently into native scope state before cookie or scope conditions run. No client mutation occurs at login.
Resource scope names are explicit lowercase OAuth tokens (up to 150 letters, digits, colons, underscores or hyphens); standard identity scopes such as `openid`, `organization` and `roles` cannot be resource scopes. For product resources, choose a scope name such as `product-shared-mcp` outside the tenant-owned `mcp-resource:<alias>` namespace; the host provisions and reconciles that scope and its audience mappers. If clients must request it during registration, the host must also include it in its Allowed Client Scopes policy. Built-in identity scopes and the `organization:`/`org:` namespaces cannot be resource scopes. A scope belonging to another configured resource, a conflicting tenant resource scope, or a repeated resource/scope parameter fails closed.
Requests without a resource, and resources outside this policy, retain native
behavior. Existing clients must already have the optional scope; the executor
never repairs them during login.

Configure a realm client profile containing this executor, then reference the
profile from an enabled `any-client` client policy. The executor configuration is:

```json
{
  "resources": [
    {"resource": "https://app.example.test/admin/mcp", "scope": "mcp-resource:control", "organization": false, "registration": true, "registration-scopes": ["profile", "roles"]},
    {"resource": "https://app.example.test/acme/mcp", "scope": "mcp-resource:acme", "organization": true, "registration": false}
  ]
}
```

Registration attachment is opt-in per binding (`registration` defaults to false); do not enable it for a tenant audience unless that audience is deliberately available to every registering client. Membership and resource-server role checks still enforce access. A missing realm scope is skipped during registration with a warning naming the scope and its role. Requests requiring that missing scope remain denied by native validation; other supported scope requests can proceed. Resource URLs are exact HTTPS
addresses without userinfo, query or fragment; no wildcard or prefix matching
is performed. The host owns the scopes, audience mappers, registration callback
policy and authentication flows. An organization-free binding removes requested
`organization`/`organization:<alias>` scopes for that request only. The resulting
scope can select a host's platform login flow; it grants no platform role.
Native consent, token issuance and resource-server authorization still apply.

The binding survives native KC_RESTART reconstruction because it is a dedicated client note, written by the policy (not a request parameter). The authenticator records the effective scope in the native audit event. Matching is deliberately exact, including host case and trailing slash; aliases must be listed explicitly. Invalid configuration produces a bounded OAuth policy error, not a server stack trace.

### Organization-aware OAuth consent

The child theme keeps native OAuth consent but disables the inherited v2
organization-switch form on that page. Keycloak 26.7.3 supplies `oauthAction`
for consent, while the switch form incorrectly reads the absent `loginAction`.
This prevents a template error after broker login or multi-organization
authentication without skipping consent or changing organization admission.
Organization switching remains available during browser authentication.

### Retry an unlinked OIDC account

A first-broker-login flow may use the REQUIRED `osf-broker-account-retry`
authenticator before Keycloak’s REQUIRED native deny-access execution. It never authenticates, creates
or links a user. A rejected account receives a native form with retry/cancel.
An explicit retry uses `prompt=login` by default. A provider whose upstream
supports OSF account choice may opt in with `config["osf.account-choice"] = "true"`;
only that reviewed capability makes retry use `prompt=select_account`,
restoring the original client's prompt immediately after building the redirect.
Keycloak retains the original client, state, redirect, scopes and PKCE binding.
A linked account bypasses this first-login flow and keeps normal SSO. Only
OIDC providers without a fixed prompt are supported; configure a reviewed
pre-linked-identity policy, not an automatic account-linking flow.


### Parallel accounts in one browser

The image extends the native `auth-cookie` factory at a higher provider order.
Every ordinary OIDC/SAML request delegates to Keycloak's original cookie
authenticator. Only an interactive OIDC `prompt=select_account` skips cookie SSO.
Requests containing `prompt=none` retain native behavior and do not expire cookies.
It recreates a pending authorization attached to an existing user-session id
and clears the realm's browser identity pointer without revoking the old
server-side access or refresh sessions. Username, passkey, required actions,
consent and token issuance remain native. The most recently selected account
becomes the browser's SSO default; already-open applications keep their sessions.
Cancelling account choice can leave the SSO pointer empty, while app sessions
remain valid. Repeated choices can retain additional sessions until native SSO
idle/max lifetimes expire them. Recreating a root authorization session can
expire other unfinished login forms in that browser; this guarantee covers
already authenticated app sessions, not simultaneous unfinished authorizations.
This adds no account links, memberships or permissions.

The provider registration and Keycloak internals are version-locked to the
image. Native acceptance must prove both old-account access and refresh after
switching, as well as ordinary correct-account SSO and unlinked denial.

## Upgrading existing realms to Keycloak 26.8.2

Realm imports bootstrap new realms; they do not update existing ones. Before
resuming provisioning on an upgraded tenant realm, assign the built-in
`kc-admin-api` default client scope to the two administrative service clients
(`openshapeforge-auth-api` and `openshapeforge-apikey-provisioner`). Do not
assign it as a realm default. Keep the existing administration roles and
Keycloak's Admin REST audience validation.

The supplied tenant realm opts into `realm.allowApiKeyClientMappers`. For
existing installations using API key provisioning, review all delegated client
administrators first: Keycloak applies this policy to **all** of them, not just
the provisioner. In realm settings, the allowed protocol mapper types for client
administrators required by this feature are `oidc-usermodel-attribute-mapper`
and `oidc-audience-mapper`. If that realm-wide delegation is inappropriate,
leave the setting disabled and do not enable API key provisioning there. The
control realm and custom realms without the opt-in do not request delegation.
See the [Keycloak upgrade notes](https://www.keycloak.org/docs/latest/upgrading/).
