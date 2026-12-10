# Client Integration Runbook

Status: public enterprise template

This document describes how an enterprise MCP client, internal portal, or automation service can
integrate with MCP-GW. Replace all placeholder domains, client IDs, and environment values for your
deployment. Examples mention clients such as Claude or Codex, but the contract is agent-agnostic.

## Integration Modes

MCP-GW supports two common integration modes:

- **Direct MCP client:** a client that supports remote MCP and OAuth protected-resource discovery
  connects directly to `https://mcp.example.com/mcp`. Claude is an example of this pattern.
- **Control-plane mediated client:** an internal portal, backend service, CLI, or agent platform
  authenticates the user, starts provider connection flows, and calls MCP-GW with a HOP-1 bearer
  token. Codex or an internal agent service can use this pattern.

Both modes use the same provider credential model. MCP-GW owns downstream Google or GitHub
provider credentials and never exposes those provider refresh tokens to the client. A dynamic
public client may separately store an opaque MCP-GW refresh credential when it registers the
`refresh_token` grant.

## MCP Endpoint

Use the MCP endpoint for your deployment:

```text
https://mcp.example.com/mcp
```

The server also exposes OAuth discovery and callback helper routes under the same origin:

```text
https://mcp.example.com/.well-known/oauth-protected-resource/mcp
https://mcp.example.com/.well-known/oauth-authorization-server
https://mcp.example.com/authorize
https://mcp.example.com/token
https://mcp.example.com/register          # only when constrained DCR is enabled
https://mcp.example.com/oauth/google/broker/callback
```

The authorization-server metadata supplies the exact `jwks_uri`; do not guess or hard-code it.
The broker callback is only for the state- and nonce-bound upstream Google identity transaction.

Authenticated provider HTTP helpers are private control-plane APIs. Do not publish these paths on
the remote-client ingress or advertise them as authorization-server endpoints:

```text
https://mcp.example.com/oauth/google/start
https://mcp.example.com/oauth/google/status
https://mcp.example.com/oauth/google/refresh
https://mcp.example.com/oauth/google/disconnect
https://mcp.example.com/oauth/github/start
https://mcp.example.com/oauth/github/status
https://mcp.example.com/oauth/github/refresh
https://mcp.example.com/oauth/github/disconnect
```

Provider return callbacks are separately scoped HOP-2 endpoints. See
[Provider Connection Flows](provider-connection-flows.md) and the complete
[Direct-Client OAuth Contract](direct-client-oauth-contract.md) for the route matrix.

## OAuth Model

The integration uses two credential layers:

- **HOP-1:** client-to-MCP authorization. The client obtains a bearer token for the MCP gateway
  audience and sends it to `/mcp`.
- **HOP-2/provider OAuth:** per-user provider access. The gateway stores encrypted provider refresh
  tokens or provider credentials and refreshes provider access tokens for tool execution.

The initial direct-client flow is identity-only. After upstream Google sign-in, MCP-GW issues a
short-lived access token for the exact canonical MCP resource. Google is not the MCP authorization
server, and no Google token or authorization code is returned to the client. This flow establishes
a stable issuer-qualified HOP-1 principal but does
not grant Google Workspace, GitHub, or any other downstream provider access. Keep
`HOP1_OAUTH_SCOPES` limited to identity claims such as `openid email`; configure provider scopes
separately.

For direct MCP clients that support OAuth protected-resource discovery, configure the MCP server
URL. Use a pre-registered public client or constrained DCR when the deployment advertises its
registration endpoint. Public clients use authorization code with PKCE S256 and receive no client
secret. A dynamically registered client that registers `refresh_token` receives a rotating,
resource- and principal-bound client refresh token; authorization-code-only and static clients do
not.

Repository protocol fixtures do not prove compatibility with a specific third-party client
release. Claude and Codex direct OAuth remain unclaimed until an exact client version completes the
documented flow; see the tested-client matrix in
[Direct-Client OAuth Contract](direct-client-oauth-contract.md) and the version-pinned
[Dynamic Client Interoperability Evidence](dcr-client-conformance.md).

For control-plane mediated clients, the control plane is responsible for issuing or acquiring the
HOP-1 bearer token. MCP-GW validates that token against configured issuers and audiences, then maps
the stable HOP-1 subject to provider credentials.

## Identity Requirements

Use one stable issuer-and-subject pair for provider connection and later MCP tool calls. Provider
credentials are stored under the authenticated gateway principal, not under the downstream provider
identity.

Recommended HOP-1 token properties:

```text
issuer: https://idp.example.com
audience: https://mcp.example.com/mcp
subject: immutable user or service principal ID
email: display email, if available
```

Emails are useful for display and provider-account verification, but they are never a durable
principal or cross-issuer linking key. A Google-broker principal and a configured enterprise
control-plane principal remain distinct even when their email values match.

## Google Cloud Setup

In the Google Cloud project that owns MCP-GW's upstream identity/provider OAuth clients, configure
only MCP-GW-owned callback URIs. A remote MCP client's redirect URI is registered with MCP-GW, not
with Google:

```text
https://mcp.example.com/oauth/google/broker/callback
https://mcp.example.com/oauth/google/callback
```

Enable the APIs required by the default tool surface:

```text
drive.googleapis.com
gmail.googleapis.com
calendar-json.googleapis.com
docs.googleapis.com
slides.googleapis.com
sheets.googleapis.com
tasks.googleapis.com
meet.googleapis.com
```

The default public surface is filtered to Drive, Gmail, Calendar, Docs, Sheets, Slides, Tasks,
limited Meet, and workflow helpers. Admin, Chat, Classroom, Cloud Platform, contacts/directory,
Forms, Keep, Groups, Apps Script, and user-profile-detail scopes are not exposed by default.

## Server Environment

The compose env file must provide:

```text
GOOGLE_OAUTH_CLIENT_ID=<google-oauth-client-id>
GOOGLE_OAUTH_CLIENT_SECRET=<google-oauth-client-secret>
GOOGLE_OAUTH_REDIRECT_URI=https://mcp.example.com/oauth/google/callback
GOOGLE_TOKEN_ENCRYPTION_KEY=<base64-encoded-32-byte-key>
HOP1_ISSUER=<issuer-url>
HOP1_JWKS_URL=<jwks-url>
HOP1_AUDIENCE=<mcp-gateway-audience>
HOP1_ALLOWED_ALGORITHMS=<comma-separated-algorithm-allowlist>
HOP1_OAUTH_SCOPES="openid email"
HOP1_EMAIL_CLAIM=email
HOP1_SUBJECT_CLAIM=sub
HOP1_INTROSPECTION_URL=<issuer-introspection-url>
HOP1_INTROSPECTION_CLIENT_CREDENTIAL=<gateway-only-credential>
```

`GOOGLE_TOKEN_ENCRYPTION_KEY` must decode to exactly 32 bytes:

```bash
openssl rand -base64 32
```

Multiple HOP-1 issuers can be configured with `HOP1_ISSUERS_JSON`; see
`deploy/compose/.env.example`.

Each issuer profile must define a non-empty `allowedAlgorithms` list matching
the algorithms that deployment trusts that issuer to use. MCP-GW does not
choose an algorithm for a deployment.

Agentgateway protected-resource metadata must advertise the same identity
scopes as `HOP1_OAUTH_SCOPES`. The deployment renderers derive
`scopesSupported` from that setting; do not replace it with application
permissions such as `read:all`. Google Workspace, GitHub, and other provider
permissions belong to their separate downstream consent flows.

For issuers that require online status or immediate revocation, set both introspection values.
The wrapper then performs authenticated, fail-closed introspection after local
JWT validation on every HOP-1-authenticated request. Keep the client credential
in the deployment secret store; never place its value in source.

Provider credentials for optional backends can be connected by an external control plane or internal
portal. See [provider-connection-flows.md](provider-connection-flows.md).

## Direct Client Connector Setup

1. Create or edit a remote MCP connector in the client.
2. Set the MCP server URL to `https://mcp.example.com/mcp`.
3. Use a pre-registered public client ID, or allow constrained DCR when the deployment advertises
   `/register`.
4. Do not configure a client secret; the supported direct clients are public clients using PKCE
   S256.
5. Connect the connector and complete the identity-only gateway sign-in.
6. Confirm the provider helpers and data-tool catalogs for all enabled providers appear under the
   connector. Before provider consent, a data-tool call must return structured
   `provider_oauth_required` rather than contacting the provider.
7. Ask the agent to connect Google Workspace. It should call `google_oauth_start` and return an
   authorization URL.
8. Open the URL and approve Google Workspace access.
9. Without refreshing tools or reconnecting, call a Google Workspace tool that the client cached
   before consent and confirm it succeeds. Repeat with `github_oauth_start` or other provider helpers.

Clients may cache connector state. Provider connection and disconnection do not change the catalog;
authorization is checked when a tool is called. Reconnect only after deployment-level changes to
enabled backends, scopes, or tool definitions.

When a refresh-enabled broker access token approaches expiry, the client renews it through `/token`
without another Google login. Reauthorization is required after refresh expiry, revocation, replay,
or loss of the client credential.

If the client also offers native Google, GitHub, or other provider connectors, decide whether those
native connectors should be disconnected. Keeping both native and MCP-GW connectors enabled can
produce duplicated tools and different policy behavior.

## Control Plane Setup

An internal portal, CLI, backend service, or agent platform can integrate without relying on the MCP
client's interactive OAuth flow:

1. Authenticate the user with the enterprise identity provider.
2. Mint or obtain a HOP-1 bearer token whose audience is the MCP-GW `/mcp` URL.
3. Start provider OAuth through MCP-GW with that bearer token.
4. Store no downstream provider refresh token in the control plane.
5. Call `/mcp` with the same HOP-1 principal when tools are used.

See [Provider Connection Flows](provider-connection-flows.md) for provider start, callback, status,
and disconnect examples.

## Tool Surface

The connector always exposes `google_oauth_status`, `google_oauth_start`, and the configured Google
Workspace catalog:

- curated tools such as `google_drive_files_list`, `google_docs_get`, and
  `google_calendar_events_insert`;
- generated `gws_*` tools for the filtered Google Workspace service families;
- `google_workspace_gws`, a guarded CLI passthrough for advanced `gws` commands.

Before Google consent, calls to those data tools return `isError: true` with structured error
`provider_oauth_required` and `connectionHelper: google_oauth_start`. After consent, the same cached
tool handles execute normally. GitHub follows the equivalent contract with `github_oauth_start`.

Example generic call payload:

```json
{
  "name": "google_workspace_gws",
  "arguments": {
    "argv": [
      "slides",
      "presentations",
      "get",
      "--params",
      "{\"presentationId\":\"presentation-id\"}"
    ],
    "scopes": ["https://www.googleapis.com/auth/presentations.readonly"]
  }
}
```

The generic tool rejects unsupported/excluded Google Workspace scopes before token lookup.

## GitHub Backend

The optional GitHub backend packages the official GitHub MCP server behind an MCP-GW wrapper. The
wrapper validates HOP-1, resolves the user's GitHub credential from MCP-GW-owned storage, and
forwards calls to the official upstream server with a GitHub bearer token.

For GitHub OAuth, register a GitHub OAuth app with:

```text
Homepage URL: https://mcp.example.com
Authorization callback URL: https://mcp.example.com/oauth/github/callback
```

Then configure the gateway environment with the GitHub client ID, secret, callback URL, scopes, and
token encryption key. The wrapper's default stable catalog matches the toolsets shipped by the
bundled Compose and Helm configurations. If you override the upstream `GITHUB_TOOLSETS`, set the
wrapper's existing generic environment value `GITHUB_MCP_TOOLSETS` to the same selection. The
wrapper derives the pre-consent catalog locally from the pinned v1.6.0 catalog and makes no upstream
or GitHub API request while listing it. See
[servers/github-mcp/README.md](../servers/github-mcp/README.md).

## Multi-Backend Routing

MCP-GW uses agentgateway as the MCP front door. Agentgateway can multiplex more than one MCP
backend behind the same `/mcp` endpoint, and deployment templates render those targets from the
backend registry or Helm `agentgateway.backends` values.

MCP-GW deployment templates set `prefixMode: never`, so agentgateway routes by exact advertised
tool name and forwards the original upstream tool name unchanged. Backend wrappers own stable
provider prefixes, for example `google_drive_files_list` and `github_search_repositories`. Do not
depend on agentgateway to add or strip prefixes. Validate the visible tool catalog and reconnect
clients that cache tool permissions after changing the active backend set.

Generated configs use `failureMode: failOpen` so one unavailable optional backend does not make
every MCP initialization fail. It is still an operator error to advertise a backend whose runtime,
credentials, or DNS are not deployed.

## Enterprise Deployment Checklist

Before making MCP-GW available to users:

- Choose a public HTTPS hostname, for example `https://mcp.example.com`.
- Configure HOP-1 issuers, audiences, JWKS URLs, and stable principal claims.
- Configure provider OAuth apps and register exact callback URLs.
- Enable required provider APIs, such as Google Workspace APIs.
- Generate and store provider token encryption keys in a secret manager.
- Decide which MCP backends are enabled on the shared `/mcp` route.
- Apply Google Workspace policy YAML or external OPA policy if required.
- Keep agentgateway Admin UI internal; do not expose it on the public MCP ingress.
- Validate the visible tool catalog in every target client.
- Document reconnect expectations for deployment-time tool-catalog changes; provider consent alone
  must not require another `tools/list`, new MCP session, or reconnect.
- Do not commit real `.env` files, OAuth secrets, token encryption keys, refresh tokens,
  infrastructure state, cloud account IDs, or production hostnames to a public repository.

## Troubleshooting

OAuth registration fails:

- Confirm the client has the OAuth client ID.
- Confirm the client callback URI is authorized in Google Cloud.
- Confirm the MCP protected-resource metadata is reachable.

Google shows `redirect_uri_mismatch`:

- Add the exact redirect URI shown by Google to the OAuth client.

Client connects but shows no tools:

- Check gateway and wrapper logs for `initialize` and `tools/list`.
- Wrapper authentication failures emit only
  `mcp_authentication_failed classification=<reason>`, where `<reason>` is a bounded value such as
  `missing_bearer`, `untrusted_issuer`, `jwks_unavailable`, `unknown_key`, `invalid_signature`,
  `invalid_audience`, or `expired_token`. The diagnostic never includes tokens, claims, client IDs,
  or email addresses.
- Confirm all visible tool names are at most 64 characters for clients with that limit.
- Disconnect/reconnect only if the client cached a catalog from an older deployment version.

Tool call fails with `Google account must be reconnected`:

- Confirm `google_oauth_start` completed and the provider callback persisted a Google
  `refresh_token`.
- Confirm `GOOGLE_TOKEN_ENCRYPTION_KEY` decodes to exactly 32 bytes.
- Reconnect after changing token persistence or scopes.

Tool call fails with `API not enabled for your GCP project`:

- Enable the named Google API and retry after propagation.

Tool call fails with a `gws` runtime error:

- Confirm the wrapper image includes `node`, CA certificates, and a compatible glibc runtime.

## Useful Commands

Render the released chart with a private values file:

```bash
helm template mcp-gateway oci://ghcr.io/apelogic-ai/charts/mcp-gateway \
  --version 0.8.11 \
  --values private-values.yaml
```

Smoke unauthenticated MCP challenge:

```bash
curl -i https://mcp.example.com/mcp
```

Expected status is `401` with a `WWW-Authenticate` header pointing at protected-resource metadata.
