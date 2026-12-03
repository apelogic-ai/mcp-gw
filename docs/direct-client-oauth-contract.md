# Direct-Client OAuth Contract

Status: source contract; live-client compatibility requires separate evidence

This contract covers public remote MCP clients that authenticate directly to MCP-GW. Google is an
upstream sign-in provider for this flow; it is not the MCP resource's authorization server.
MCP-GW issues a short-lived access token whose issuer is the MCP-GW authorization-server identity
and whose audience is the exact canonical MCP resource URI.

Downstream Google Workspace and GitHub authorization is a separate provider-consent flow. Provider
credentials remain inside MCP-GW and are keyed by the exact `(issuer, subject)` gateway principal.

## Client and registration matrix

| Client or mode                                                                                     | Registration                                                   | Evidence and support statement                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Repository protocol fixture                                                                        | Static client and constrained DCR                              | Covered by automated authorization-code, PKCE, DCR, rotating refresh-token, token, and provider-conformance tests. This proves the protocol contract, not a third-party client UI.                                                                                                                     |
| Pre-registered public client                                                                       | Static client                                                  | Supported when its exact redirect URIs and allowed scopes are configured by the operator. It receives no client secret.                                                                                                                                                                                |
| Dynamically registered public client                                                               | Constrained DCR                                                | Supported only when the deployment advertises and enables `/register`. Authorization code, optional refresh-token grant, `token_endpoint_auth_method=none`, and PKCE S256 are supported. Redirect URIs are immutable after registration and must pass the deployment's HTTPS/explicit-loopback policy. |
| Claude remote connector                                                                            | Static client or constrained DCR, depending on client behavior | Not yet claimed as tested against this broker release. Add an exact client version and evidence before declaring support.                                                                                                                                                                              |
| Codex remote connector                                                                             | Static client or constrained DCR, depending on client behavior | Not yet claimed as tested against this broker release. Add an exact client version and evidence before declaring support.                                                                                                                                                                              |
| Trusted enterprise control plane                                                                   | Existing trusted HOP-1 bearer-token path                       | Supported as a distinct configured issuer. This is resource-server compatibility, not direct-client registration and not cross-issuer account linking.                                                                                                                                                 |
| Confidential clients, implicit grants, password grants, device flow, arbitrary grants/auth methods | Not supported                                                  | The first broker release does not issue client secrets or accept these flows.                                                                                                                                                                                                                          |
| Client-ID Metadata Documents                                                                       | Not supported in the first broker release                      | Do not advertise or infer CIMD support unless a later reviewed implementation applies the same redirect and SSRF policy.                                                                                                                                                                               |

The tested matrix is deliberately conservative. A protocol fixture cannot establish that a specific
Claude, Codex, or other third-party release correctly performs discovery, DCR, PKCE, reconnect, or
tool refresh behavior.

Version-pinned source findings, standards mappings, and the remaining live-client acceptance work
are recorded in [Dynamic Client Interoperability Evidence](dcr-client-conformance.md).

## Direct authorization and renewal

The direct-client authorization flow is:

1. Discover protected-resource and authorization-server metadata from the public MCP origin.
2. Use a pre-registered public client or constrained DCR when the registration endpoint is
   advertised.
3. Start authorization with `response_type=code`, an exact registered redirect URI, the exact MCP
   `resource`, and PKCE S256.
4. MCP-GW performs upstream Google sign-in using a separate one-time transaction and nonce.
5. Exchange the one-time broker authorization code at `/token` with the same client, redirect,
   resource, and PKCE verifier.
6. Send the broker-issued bearer token only to the exact MCP resource.
7. When the access token approaches expiry, exchange the current client refresh token at `/token`
   with the same public `client_id`, exact `resource`, and no broader scope.

Client `state`, broker-to-Google CSRF state, and the broker authorization code are three independent
values. Google authorization codes and Google access, ID, or refresh tokens are never returned to
the MCP client.

The upstream Google ID token must carry a finite numeric `iat`. In addition to signature, algorithm,
issuer, audience/authorized-party, expiry, nonce, stable subject, and verified-email checks, broker
issuance applies a generic 3,600-second maximum issuance age and 300-second clock skew. The inclusive
accepted interval is `now - 3,600 - 300 <= iat <= now + 300`; assertions outside it are rejected even
when their `exp` has not elapsed. These timing bounds are identity-provider freshness controls and
do not encode a hosted domain, email suffix, or organization policy.

Before continuing to Google, the broker displays the persisted client name and client URI when
present, the immutable client ID, the redirect origin, and the exact redirect URI. Metadata URLs
are displayed as escaped text and are never fetched or dereferenced by MCP-GW.

When a dynamically registered public client registers both `authorization_code` and
`refresh_token`, the code exchange returns a client-facing opaque refresh token. MCP-GW stores only
its SHA-256 digest and binds the grant to the client ID, issuer-qualified Google principal, exact
resource, and granted scope. Every successful refresh rotates the token without extending the
family's lifetime. Expiry, binding mismatch, scope widening, or reuse fails closed; reuse of a
consumed token revokes its complete token family. Authorization-code-only and static clients receive
no refresh token. Client refresh credentials are distinct from downstream Google provider refresh
tokens, which are never returned to the MCP client.

## Public route boundary

Only the following remote-client surface belongs on the public MCP ingress:

| Route                                                               | Public behavior                                                                                                                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`                                                              | MCP resource; broker-issued and configured trusted-issuer HOP-1 bearer tokens are validated for the exact resource audience.                  |
| `/.well-known/oauth-protected-resource/mcp`                         | Protected-resource metadata for the canonical MCP resource.                                                                                   |
| RFC 8414 authorization-server metadata route from the broker issuer | Advertises issuer-relative authorization/token/JWKS endpoints, supported PKCE methods, and registration only when constrained DCR is enabled. |
| `/authorize`                                                        | Direct-client authorization-code entry point.                                                                                                 |
| `/token`                                                            | Public authorization-code and rotating refresh-token exchange; client authentication method remains `none`.                                   |
| `/register`                                                         | Public only when constrained DCR is enabled and advertised.                                                                                   |
| The `jwks_uri` advertised by authorization-server metadata          | Public verification keys only; never signing keys.                                                                                            |
| `/oauth/google/broker/callback`                                     | State- and nonce-bound callback for the broker's upstream Google sign-in. It is not a provider-control API.                                   |

Provider callbacks such as `/oauth/google/callback` and `/oauth/github/callback` are HOP-2
provider return endpoints. A deployment may expose them specifically for its configured provider
apps, but they are not direct-client OAuth endpoints and must enforce one-time provider state.

The following authenticated handlers are private control-plane APIs and must not be included in the
public MCP ingress or advertised in authorization-server metadata:

```text
/oauth/google/start
/oauth/google/status
/oauth/google/refresh
/oauth/google/disconnect
/oauth/github/start
/oauth/github/status
/oauth/github/refresh
/oauth/github/disconnect
```

Remote MCP clients use the authenticated `google_oauth_*` and `github_oauth_*` MCP tools for this
lifecycle. Internal portals may call the equivalent HTTP handlers only through a private route with
a valid HOP-1 bearer token.

Only the start, status, refresh, and disconnect handlers are compatibility aliases. Provider
callback routes are not compatibility aliases; they remain the registered HOP-2 OAuth return
endpoints. The aliases remain supported through the complete 0.6.x release line. Their earliest
possible removal is 0.7.0, announced in the preceding minor release notes. New private control-plane
integrations use `/connections/{provider}/authorize|status|refresh|disconnect`.

## Principal and provider conformance

The credential key is always:

```text
provider + hop1_issuer + hop1_subject
```

An MCP-GW broker token and a configured trusted-issuer token with the same email remain different
principals when their issuer or subject differs. Email is display and provider-account verification
data; it is not an account-linking key.

Authentication providers and the public discovery authority are separate configuration concerns.
Every entry under AgentGateway `mcpAuthentication.providers` remains eligible to authenticate a
token for its configured audience. When the public broker is enabled, however, the chart sets
`resourceMetadata.authorizationServers` to exactly the broker issuer. AgentGateway serializes that
field as RFC `authorization_servers`. It must never derive or expose an internal cluster-only issuer
as the public discovery authority merely because that provider appears first.

Each provider wrapper advertises the same enabled tool catalog before and after consent. Before a
grant is stored for the exact principal, data-tool calls fail closed with structured
`provider_oauth_required`; after consent, the same cached handles execute without another
`tools/list` or MCP reconnect. Google and GitHub grants remain independently keyed and gated.

## Versioned GitOps handoff

A GitOps consumer must receive one immutable release handoff containing:

- the MCP-GW SemVer and source commit;
- OCI chart digest and every first-party image digest;
- the canonical public MCP resource and authorization-server issuer;
- the public route set, with DCR enabled/disabled recorded explicitly;
- broker token lifetime, signing algorithm, active public key ID, and allowed verification-key
  overlap, without private signing material;
- the static-client or constrained-DCR mode and the exact live-client compatibility evidence; and
- the required provider callback paths and private control-plane route exclusions.

The source contract and test fixtures do not authorize a deployment or release. GitOps promotion
must consume a separately approved, versioned release rather than an untagged branch or mutable
image tag.

## Wrapper runtime configuration

The Google wrapper hosts the broker when `MCP_BROKER_ENABLED=true`. Its source-level configuration
contract is:

| Variable                           | Meaning                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `MCP_AUTHORIZATION_ISSUER`         | Canonical public HTTPS authorization-server issuer.                                       |
| `MCP_RESOURCE_URI`                 | Exact canonical public MCP resource URI used as every broker token's audience.            |
| `MCP_BROKER_GOOGLE_REDIRECT_URI`   | Exact public `/oauth/google/broker/callback` URI registered with Google.                  |
| `MCP_BROKER_SIGNING_JWKS_FILE`     | Mounted JWKS containing the active private RSA key and optional previous public keys.     |
| `MCP_BROKER_ACTIVE_KID`            | `kid` selecting the active private `RS256`, `use=sig` key.                                |
| `MCP_BROKER_SCOPES`                | Broker scope allowlist; defaults to `mcp`.                                                |
| `MCP_OAUTH_STATIC_CLIENTS_JSON`    | JSON array of immutable public clients, exact redirect URIs, and allowed scopes.          |
| `MCP_DCR_ENABLED`                  | Advertises and enables constrained DCR when `true`.                                       |
| `MCP_DCR_ALLOW_LOOPBACK_REDIRECTS` | Explicit opt-in for native-client HTTP loopback redirects; public HTTPS remains required. |
| `MCP_DCR_TRUSTED_PROXY_HEADER`     | Optional single-client-IP header accepted only from explicitly trusted socket peers.      |
| `MCP_DCR_TRUSTED_PROXY_ADDRESSES`  | Comma-separated exact IP addresses of proxies that overwrite the configured header.       |

Optional positive-integer DCR bounds are `MCP_DCR_CLIENT_TTL_MS`, `MCP_DCR_MAX_CLIENTS`,
`MCP_DCR_MAX_RATE_KEYS`, `MCP_DCR_RATE_LIMIT`, and `MCP_DCR_RATE_WINDOW_MS`. When
`MCP_DCR_CLIENT_TTL_MS` is absent, dynamic registrations persist; the Helm value `clientTtlMs: 0`
represents that default by omitting the environment variable. An explicitly configured client TTL
also caps refresh-family expiry so a refresh credential never claims a lifetime beyond its client
registration. Broker state, authorization codes, registrations, hashed rotating client refresh
credentials, and rate limits share the existing `TOKEN_STORE_DSN` PostgreSQL database. The signing
file is a secret mount, never an environment value or ConfigMap.

For Kubernetes, configure these fields through the typed
`googleWorkspace.authorizationBroker` Helm values. The chart rejects generic
`googleWorkspace.env` overrides of broker variables. Its
`signingKeyring.secretKeyRef` contains only an existing Secret name and key;
the selected key is mounted read-only at the fixed signing-file path. Disabled
broker mode renders no broker environment, Secret projection, mount, public
authorization paths, or broker trust entry. Enabled mode requires AgentGateway,
the Google Workspace wrapper, and either chart-managed Ingress or an opt-in
broker-only Gateway API HTTPRoute. The `google-workspace` AgentGateway backend is
optional; without it, MCP clients see no Google Workspace tools. Both modes route only the metadata-advertised
authorization surface to the broker-role Service, keep the exact MCP resource
behind AgentGateway, and automatically add the broker issuer's public RS256
JWKS as an AgentGateway verifier. Issuer, resource, callback, and public route
host are validated as one HTTPS origin. In Gateway API mode the environment
owns the `/mcp` and protected-resource HTTPRoute; the chart creates only the
broker HTTPRoute with exact matches and a configured Gateway `parentRef`.
Choose exactly one trusted ingress-source model for the wrapper NetworkPolicy:
`ingressControllerPeer` with complete Namespace and Pod selectors for an
in-cluster data-plane proxy, or `ingressSourceCidrs` with the real source
CIDRs for an ALB/IP-target data plane. The selected source is admitted alongside
AgentGateway; missing, partial, or mixed models fail rendering. Generated broker
authorization routes use exact-path Ingress or HTTPRoute matches.

Helm repeats the runtime's deployment-visible rejection rules so an invalid
release fails during schema/render validation rather than after startup. Public
broker URLs must be canonical, credential-free, route-safe HTTPS URLs on the
public route origin and may not use localhost, private/reserved addresses, internal
or single-label names, IPv6 literals, queries, fragments, or custom ports.
Numeric IPv4 aliases in hexadecimal, octal, shortened, or mixed WHATWG syntax
are not DNS names and are rejected instead of being silently normalized;
special-use IPv4 ranges are likewise never public broker or client endpoints.
Generated public routes must remain unique and must not overlap the MCP route,
resource metadata, operator-supplied chart Ingress paths when enabled, or authenticated
`/oauth/google/*` and `/oauth/github/*` provider-control paths. Static client
IDs, redirect counts and lengths, public client URLs, scope subsets, OAuth
scope-token serialization, trusted-proxy IP literals, and safe-integer DCR
bounds are validated to the same contract. The chart deliberately keeps
signing-key contents outside Helm; the runtime still validates the projected
JWKS keyring and Google provider Secret on startup.

DCR admission is keyed by the server-observed socket peer by default. Behind a reverse proxy, set
both trusted-proxy variables so the wrapper accepts one syntactically valid client IP only when the
socket peer exactly matches the configured proxy allowlist. Forwarding headers from all other peers
are ignored; comma-separated forwarding chains are rejected. The trusted proxy must strip and
replace the selected header.

Issuer and resource paths are supported. RFC 8414/9728 well-known paths insert `/.well-known/`
before the configured issuer/resource path, while authorization, token, registration, JWKS, and
Google callback paths remain exactly aligned with their advertised absolute URLs.

When the broker is enabled, a direct Google issuer profile is rejected at startup. The broker's
own issuer is added to the wrapper's trusted HOP-1 profiles, so a Google-only external deployment
may omit `hop1.issuers` entirely. Any separately configured enterprise issuer remains a distinct
`(issuer, subject)` principal for internal workload calls.
