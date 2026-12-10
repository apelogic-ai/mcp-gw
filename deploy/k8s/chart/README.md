# mcp-gateway

Agent-agnostic remote **MCP gateway**. It puts an `agentgateway` front door in
front of one or more backend MCP servers behind a single public `/mcp` endpoint,
authenticates each caller with a bearer token (HOP-1), and exposes each enabled
provider's stable tool catalog while gating data calls on that user's OAuth
consent. The chart ships a Google Workspace MCP wrapper, an optional official
GitHub MCP backend, and per-user OAuth token storage in PostgreSQL. Every
workload is disabled by default and enabled explicitly.

The chart supports Kubernetes `1.32` and newer (`kubeVersion: >=1.32.0-0`).

To attach a custom backend, see the public
[Adding MCP servers to MCP-GW](https://github.com/apelogic-ai/mcp-gw/blob/main/docs/adding-mcp-servers.md)
guide. It explains which servers can be routed directly, when an HTTP or
credential wrapper is required, and the authentication and compatibility
contract behind `agentgateway.backends`.

For governed custom integrations, prefer the optional `wrappers[]` list. Each
enabled entry deploys the released generic-wrapper image, configuration,
Service, ServiceAccount, NetworkPolicy, and matching AgentGateway
target. Supported upstreams are Streamable HTTP and a stdio command packaged
in the same image; an HTTP server may instead run as a pinned sidecar. Supported
credential modes are none, an existing Secret-backed static header, token
exchange, and per-user authorization-code OAuth. A wrapper entry should leave
out `image`: it then runs from the shared `genericWrapper.image` (`repository`,
`tag`, `digest`), which defaults to the released generic-wrapper image at this
chart's version. So a chart upgrade moves every such wrapper, with nothing to
edit. `genericWrapper.image` is a map key: name a mirror in `repository` once,
and a platform that writes image references into values can write each
release's `digest` there; a digest wins over the tag. An entry's own `image`
(repository plus a required digest) is still accepted and still wins, but it is
a pin a release can't update, and the install notes name each wrapper that has
one. A sidecar image must be pinned by digest. In a
released chart every first-party image runs by digest with nothing set: the
release writes each published image's digest into `releaseImageDigests`, keyed
by repository, and an image with no tag and no digest in your values uses it.
Your own `digest`, then your own `tag`, still win, and an image from another
repository (a mirror) is not affected. The third-party
`githubMcp.image.tag` is set by the chart and moves with a chart release unless
your values override it. Charts before 0.8.6 refuse `genericWrapper` and a
wrapper without `image` at schema validation, and charts before 0.8.11 refuse a
shared image without a digest. So before rolling the chart back below those,
give `genericWrapper.image` a digest, or the wrapper its own image again. `wrappers: []` is the default and
renders no generic-wrapper objects.

Per-user OAuth additionally needs the shared PostgreSQL migrations, an exact
external `/oauth/<providerId>/callback` route, and
`connectionLifecycle.allowedCallers` selecting the ingress data-plane Pods.
The chart does not publish generic callbacks or private lifecycle routes. See
the [Generic wrapper](https://github.com/apelogic-ai/mcp-gw/blob/main/docs/adding-mcp-servers.md#generic-wrapper)
examples for complete no-credential, API-key, OAuth, and stdio configurations.
The bundled Jira provider contract and its dedicated-app prerequisites are
documented in the [Jira Cloud provider guide](https://github.com/apelogic-ai/mcp-gw/blob/main/docs/jira.md).

## Install

The chart is published as an OCI artifact. Enabling `agentgateway` or any
authenticated wrapper requires at least one complete `hop1.issuers` entry, or
the install fails schema validation.

```bash
helm install mcp-gateway \
  oci://ghcr.io/apelogic-ai/charts/mcp-gateway \
  --version 0.8.12 \
  -f my-values.yaml
```

Minimal `my-values.yaml` for a Google Workspace deployment (replace the issuer,
audience, JWKS URL, public MCP URL, image tags, and Secret name):

```yaml
hop1:
  issuers:
    - name: workforce
      issuer: https://identity.example.com
      audiences:
        - https://mcp.example.com/mcp
      jwksUrl: https://identity.example.com/.well-known/jwks.json
      allowedAlgorithms:
        - EdDSA
      emailClaim: email
      subjectClaim: sub

agentgateway:
  enabled: true
  image:
    repository: ghcr.io/apelogic-ai/mcp-gw-agentgateway
    tag: "0.8.12"
  mcpAuthentication:
    resourceMetadata:
      resource: https://mcp.example.com/mcp
      scopesSupported:
        - openid
        - email
  backends:
    - name: google-workspace
      enabled: true
      serviceName: google-workspace
      port: 8080
      path: /mcp

googleWorkspace:
  enabled: true
  image:
    repository: ghcr.io/apelogic-ai/mcp-gw-google-workspace
    tag: "0.8.12"
  # Existing Secret supplying GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
  # GOOGLE_OAUTH_REDIRECT_URI, GOOGLE_TOKEN_ENCRYPTION_KEY, and TOKEN_STORE_DSN.
  secretRef:
    name: mcp-provider-runtime
```

Or override the same knobs inline:

```bash
helm install mcp-gateway oci://ghcr.io/apelogic-ai/charts/mcp-gateway \
  --version 0.8.12 \
  --set agentgateway.enabled=true \
  --set agentgateway.image.tag=0.8.12 \
  --set-string agentgateway.mcpAuthentication.resourceMetadata.resource=https://mcp.example.com/mcp \
  --set-json 'agentgateway.backends=[{"name":"google-workspace","enabled":true,"serviceName":"google-workspace","port":8080,"path":"/mcp"}]' \
  --set googleWorkspace.enabled=true \
  --set googleWorkspace.image.tag=0.8.12 \
  --set googleWorkspace.secretRef.name=mcp-provider-runtime \
  --set-json 'hop1.issuers=[{"name":"workforce","issuer":"https://identity.example.com","audiences":["https://mcp.example.com/mcp"],"jwksUrl":"https://identity.example.com/.well-known/jwks.json","allowedAlgorithms":["EdDSA"],"emailClaim":"email","subjectClaim":"sub"}]'
```

Runtime secrets are referenced as **existing** Kubernetes Secrets. Create them
from your own secret manager; the chart never generates credentials or embeds a
DSN, OAuth secret, or token encryption key in rendered manifests.
If one Secret also contains the broker's private `signing-jwks.json`, set
`secretRef.envKeys` on each wrapper to import only its runtime environment
keys. A non-empty allowlist replaces `envFrom` with individual Secret-key
references; an omitted or empty allowlist preserves the legacy whole-Secret
`envFrom` behavior and must not be used with a shared signing Secret. For
example, with an existing aggregate Secret named `mcp-runtime`:

```yaml
googleWorkspace:
  secretRef:
    name: mcp-runtime
    envKeys:
      - TOKEN_STORE_DSN
      - GOOGLE_OAUTH_CLIENT_ID
      - GOOGLE_OAUTH_CLIENT_SECRET
      - GOOGLE_OAUTH_REDIRECT_URI
      - GOOGLE_TOKEN_ENCRYPTION_KEY
  authorizationBroker:
    signingKeyring:
      secretKeyRef:
        name: mcp-runtime
        key: signing-jwks.json
```

The signing key is projected only as a file, never listed in `envKeys`. The
same allowlist option applies to `githubWrapper.secretRef` and
`dbMcp.secretRef`; list only the keys each workload needs.
For database backends whose synchronized Secret uses a non-environment-style
key, set `dbMcp.databaseUrl.secretKey`; the chart maps only that key from
`dbMcp.secretRef.name` to `DB_MCP_DSN` and disables whole-Secret `envFrom`.

Direct-client authorization is separately opt-in under
`googleWorkspace.authorizationBroker`. The typed values require a public HTTPS
issuer, exact MCP resource, Google callback, active public key ID, scopes, and
either constrained DCR or at least one static public client. The signing JWKS is
never a values or environment value: `signingKeyring.secretKeyRef` selects one
key from an existing Secret, and the chart projects it read-only at
`/var/run/secrets/mcp-gateway/broker/signing-jwks.json`. Broker mode also
requires AgentGateway, the Google wrapper (`googleWorkspace.enabled`), and either
its public Ingress or the opt-in broker-only Gateway API HTTPRoute. The
`google-workspace` AgentGateway backend is optional (at most one): leave it
disabled to offer broker sign-in without the Google Workspace tools. The chart creates a
provider-neutral DNS-label-bounded Service derived from
`<fullname>-authorization-broker` and selecting the existing Google wrapper
pods. Long fullnames are truncated with a stable identity hash so distinct
releases remain distinct. The chart routes the exact
metadata/authorize/token/register/JWKS/callback
paths to that Service, keeps the MCP resource behind AgentGateway, and adds the
broker issuer's RS256 profile to AgentGateway and every enabled first-party wrapper.
Internal JWKS retrieval uses the broker-role Service; public OAuth metadata continues
advertising the public HTTPS `jwks_uri`. The Google wrapper's NetworkPolicy admits every
component that receives that profile (the GitHub wrapper, each enabled generic wrapper, the
db-mcp wrapper, governed CLI and remote shell) on the wrapper port, so each can fetch the JWKS. The issuer, resource, callback, and public
host must describe one coherent HTTPS origin. See
`deploy/k8s/examples/values-oauth-broker.example.yaml` in the source repository.
Choose exactly one trusted ingress-source model. `ingressControllerPeer` must
contain non-empty Namespace and Pod label selectors for the actual in-cluster
data-plane proxy Pods, including Envoy Gateway when used. The Gateway object's
namespace alone does not identify those Pods. For an ALB/IP-target data plane, use non-empty
`ingressSourceCidrs` instead. The NetworkPolicy admits that exact source and
AgentGateway separately, without making the wrapper Service cluster-wide; a
missing, partial, or mixed source fails rendering. Do not use `0.0.0.0/0` in
place of the load balancer's actual source range.
Before installing a Gateway API overlay, inspect the proxy Pods and their
Namespace labels, for example with `kubectl get pods -A -o wide --show-labels`
and `kubectl get namespaces --show-labels`. Set `ingressControllerPeer` to
selectors matching those Pods and their Namespace, not the Gateway resource or
controller Deployment by assumption. If traffic arrives from external source
IPs instead, use the source CIDRs observed at the wrapper, not client CIDRs.
The chart cannot infer a dataplane identity from an HTTPRoute `parentRef`.

To let this chart own the `/mcp` route on an existing shared Gateway, keep
`agentgateway.ingress.enabled=false` and enable
`agentgateway.gatewayApi.httpRoute`. Set its hostname and `parentRefs` with the
Gateway name, optional namespace, and listener `sectionName`. An optional
`timeouts.request` is rendered on the route rule; use `0s` when streaming
requests must have no route-level deadline. To publish the browser return for
each enabled built-in provider, set
`agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true`. The chart
adds only the exact `/oauth/google/callback` and `/oauth/github/callback` rules
for enabled providers, plus the exact `credential.redirectUri` path
(`/oauth/<providerId>/callback`) of each enabled `wrappers` entry with
`credential.mode: per_user_oauth`. Each rule points directly to its wrapper
Service and reuses the HTTPRoute's hostname, `parentRefs`, and timeout. It never publishes the
`start`, `status`, or `disconnect` paths. Leave this option off when another
route already owns those callbacks. The provider-neutral
`deploy/k8s/examples/values-shared-gateway.example.yaml` profile combines this
route with exact image repository/tag values, amd64 scheduling, and one
externally synchronized Secret. The chart does not create that Gateway,
Namespace, or Secret.

To publish the authenticated GitHub connection lifecycle endpoints on the same
shared route, set
`agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true`. The chart adds
only exact matches for `/oauth/github/start`, `/connections/github/status`, and
`/oauth/github/disconnect`, pointing to the existing GitHub wrapper Service and
reusing the HTTPRoute timeout. The option has no configurable path list and is
off by default. Callers must still provide a valid HOP-1 bearer token.

For an existing Gateway API `/mcp` HTTPRoute, set `agentgateway.ingress.enabled=false`
and `agentgateway.gatewayApi.brokerHttpRoute.enabled=true`, with one or more
`parentRefs` to the public HTTPS Gateway listener. The chart then creates only
an exact-path broker HTTPRoute on the issuer's host, pointing to the broker-role
Service; the environment retains ownership of `/mcp`, its protected-resource
metadata route, and provider-control routes. Do not add a broad `/oauth` prefix.
Ingress and broker HTTPRoute modes are mutually exclusive. The opt-in overlay
`deploy/k8s/examples/values-gateway-api-broker.example.yaml` demonstrates this
mode; replace its illustrative Gateway reference and data-plane selectors.
Verify the HTTPRoute's `Accepted` and `ResolvedRefs` conditions and public OAuth
discovery after reconciliation. The chart does not create the base `/mcp` route.

DCR remains disabled in the chart defaults: it exposes an unauthenticated client
registration endpoint and requires a deliberate policy and migration decision.
The Gateway API broker example explicitly enables constrained DCR.

The broker can be the only HOP-1 issuer for an external deployment: omit
`hop1.issuers` and the chart automatically trusts the broker issuer in Google,
GitHub, and AgentGateway. Optional internal workload issuers may coexist and remain
separate principals; explicitly configured profiles are preserved unchanged.
All configured issuers remain authentication providers, while the chart sets
`resourceMetadata.authorizationServers` to the public broker alone. Protected-resource
discovery therefore never exposes an internal issuer based on provider ordering.
Direct `https://accounts.google.com` HOP-1 trust
is incompatible with broker mode and is rejected.

Broker values fail before deployment when they would fail the runtime contract.
Chart-managed issuer/resource/callback URLs must use one canonical, public-DNS
or public-IPv4 HTTPS origin, omit credentials/query/fragment/custom ports, and
use unambiguous non-trailing paths. WHATWG numeric IPv4 aliases (including
hexadecimal, octal, shortened, and mixed spellings) and special-use IPv4 blocks
are rejected rather than normalized. Generated discovery, authorization, token,
registration, JWKS, callback, MCP, protected-resource metadata, and private
provider-control paths cannot collide. Static client IDs match
`^[A-Za-z0-9._~-]{8,200}$`; redirects and client metadata URLs are bounded,
credential-free public HTTPS URLs (or explicitly enabled canonical HTTP
loopback redirects), and client scopes must be a subset of the broker's
comma-free OAuth scope-token allowlist. Trusted proxy addresses are exact,
normalized IP literals, not names or forwarding chains. DCR numeric limits may
not exceed JavaScript's safe-integer maximum. Broker mode also rejects a direct
Google HOP-1 issuer because broker and direct Google identities are distinct
runtime modes.

When provider consent uses the shared PostgreSQL token store, enable
`oauthMigrations` and point `oauthMigrations.secretKeyRef` at a Secret key
holding `TOKEN_STORE_DSN`. The pre-install/pre-upgrade hook runs the OAuth schema
migrations under an advisory lock.

## Private issuer trust and workload extensions

For a HOP-1 issuer whose HTTPS JWKS or introspection endpoint chains to a private
CA, reference one existing ConfigMap or Secret key containing a PEM bundle:

```yaml
trustBundle:
  enabled: true
  configMapKeyRef:
    name: platform-trust
    key: ca-bundle.pem
  secretKeyRef:
    name: ""
    key: ""
```

The chart mounts the bundle read-only in AgentGateway and both authenticated
wrappers. It sets `SSL_CERT_FILE` for AgentGateway and `NODE_EXTRA_CA_CERTS` for
the Bun wrappers. AgentGateway's `SSL_CERT_FILE` is its complete root set, so the
referenced PEM must contain every public and private root that AgentGateway must
trust; do not supply only a private delta when public issuers are also configured.
The chart stores no certificate content in values and accepts exactly one
complete ConfigMap or Secret reference.

Every workload also supports Kubernetes-native `extraEnv`, `extraVolumeMounts`,
and `extraVolumes` arrays. These are escape hatches for environment-specific
integrations rather than substitutes for typed chart contracts:

```yaml
googleWorkspace:
  extraEnv:
    - name: HTTPS_PROXY
      value: http://egress-proxy.platform.svc:8080
  extraVolumeMounts:
    - name: proxy-config
      mountPath: /etc/platform/proxy
      readOnly: true
  extraVolumes:
    - name: proxy-config
      configMap:
        name: proxy-config
```

The same extension fields are available on `agentgateway`, `githubWrapper`,
`dbMcp`, `githubMcp`, and `oauthMigrations`. Operators own the validity and
security of resources supplied through these generic fields.

## External governing platforms

An external platform can mint HOP-1 workload tokens, call the private provider
connection lifecycle, receive GitHub post-consent browser returns, and provide
one policy decision endpoint for both authenticated wrappers. Use
[`values-external-platform-issuer.example.yaml`](../examples/values-external-platform-issuer.example.yaml)
as the customer-neutral overlay starting point and see
[`docs/external-platform-issuer.md`](../../../docs/external-platform-issuer.md)
for the complete contract.

The issuer profile may use a fixed workload audience such as
`mcp-gateway-workload` rather than the public MCP URL. EdDSA is supported, and
an introspection credential is selected from an existing Secret through
`hop1.issuers[].introspection.credentialSecretKeyRef`. The same stable
`(issuer, subject)` must be presented to the lifecycle routes and later MCP
tool calls.

Task tokens are restricted at each wrapper to the governing platform's exact
approved tools. Both discovery and calls are filtered, while provider
status/start helpers remain available under the wrapper's existing policy.
Missing or malformed Task approvals fail closed. For one upgrade window only,
an older issuer that omits approvals can use the explicitly unsafe bridge:

```yaml
taskToolAuthorization:
  allowLegacyUnscopedTaskTokens: true
```

Enforcement is the default. Upgrade the issuer promptly and return the value
to `false`; empty or malformed approvals never use the opt-out. See the
[external governing platform contract](../../../docs/external-platform-issuer.md#task-approved-tool-boundary)
for provider/resource mapping and compatibility behavior.

This boundary is implemented by authenticated wrappers, not by AgentGateway
routing alone. Keep the built-in GitHub backend pointed at `github-wrapper`.
Set `dbMcp.wrapper.enabled=true` before exposing db-mcp to Task tokens. A
custom backend connected directly through `agentgateway.backends` must enforce
the same approval contract itself; the chart cannot infer that capability from
an arbitrary remote endpoint.

For GitHub consent, the issuer's resolved `emailClaim` must case-insensitively
match one of the user's verified GitHub email addresses. A mismatch consumes
the one-time OAuth state, revokes or queues cleanup of any issued credential,
does not activate a connection, and is reported as `identity_mismatch`. Align
the governing-platform login email with a verified GitHub email before
restarting consent.

Set `policy.opaUrl` for the shared OPA-compatible decision endpoint and
`githubWrapper.oauth.redirectAfterAllowedOrigins` for exact post-consent UI
origins. The chart rejects simultaneous typed and free-form versions of those
environment variables; legacy `env` configuration remains compatible while
the typed value is empty. Use `connectionLifecycle.allowedCallers` for private
ClusterIP reachability, and `trustBundle` when private HTTPS roots are needed.

Configure every browser UI that can receive a GitHub post-consent return by its
exact public origin—scheme, host, and optional port, without a path:

```yaml
githubWrapper:
  oauth:
    redirectAfterAllowedOrigins:
      - https://portal.example.com
```

This allowlist is required even when the lifecycle caller reaches the wrapper
through its private Service. A missing or non-matching origin returns HTTP 400
with `code: oauth_redirect_target_not_allowed`; the wrapper logs only the
rejected origin, never the path, query, OAuth state, or full return URL. See
[`docs/provider-connection-lifecycle.md`](../../../docs/provider-connection-lifecycle.md)
for the complete stable error-code contract.

## Private connection lifecycle access

An internal control plane can use the canonical authenticated
`/connections/{provider}/*` routes through each enabled wrapper's existing
ClusterIP Service. The chart does not publish those routes through its public
Ingress or HTTPRoute except for the separately opt-in exact GitHub rules
described above. Opt in to private access by selecting the trusted caller
Namespace and, optionally, its Pods:

```yaml
connectionLifecycle:
  enabled: true
  allowedCallers:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: governing-platform
      podSelector:
        matchLabels:
          app.kubernetes.io/name: connections-bridge
```

For a release named `mcp-gateway` in Namespace `mcp-gateway`, the internal base
URLs are `http://mcp-gateway-google-workspace.mcp-gateway.svc:8080` and
`http://mcp-gateway-github-wrapper.mcp-gateway.svc:8080`. Callers must still send
the user's valid HOP-1 bearer token; the NetworkPolicy allowlist does not bypass
authentication, principal binding, policy, or lifecycle generation guards. A
caller entry without `podSelector` admits all Pods in only the selected
Namespace. Provider callbacks remain separately routed return endpoints.

The rendered NetworkPolicies restrict reachability; they do not encrypt
in-cluster HTTP between AgentGateway and provider workloads. Use a service
mesh, sidecar, or equivalent platform control when transport confidentiality
inside the cluster is required. Egress remains deployment-owned because DNS,
PostgreSQL, identity, policy, and provider API destinations vary by cluster;
enforce it with the cluster's network policy or egress gateway once those
destinations are known.

## Minimal values

The smallest wrapper-only configuration is one `hop1.issuers` entry plus one
enabled wrapper workload. An AgentGateway deployment additionally requires a
non-empty `agentgateway.mcpAuthentication.resourceMetadata.resource` and at
least one enabled backend; an enabled in-chart backend also needs its matching
workload. The complete Google example under [Install](#install) is the smallest
public gateway configuration. Pin every image with `image.tag` or
`image.digest`; the defaults ship with an empty tag. Keep `scopesSupported`
aligned with the wrapper's identity scopes (`openid`, `email` by default).
Expose the endpoint by enabling `agentgateway.ingress` or fronting the
ClusterIP Service with your own gateway.

### Governed CLI async jobs

Keep `governedCli.replicas: 1` when the governed CLI is enabled. Async job
state and bounded output replay are held in process memory, so another replica
cannot inspect, stream, or cancel a job. Scale beyond one replica only after a
shared job store is implemented. Enabling the workload requires either
`governedCli.image.tag` or `governedCli.image.digest`; released charts pin the digest automatically.

### Remote shell

Remote shell is disabled by default. Its route is limited to `/shell`, it serves commands at
`/shell/run`, and it never uses `/mcp`. Enabling it requires a run-token issuer that signs the
`steward.remote_shell_targets` role-to-instance object, a service account that carries the
deployment-owned workload identity, trusted ingress peers, and exactly one Ingress or HTTPRoute.
Keep `remoteShell.replicas: 1`: async job ownership is held in process memory. The HTTPRoute
supports `timeouts.request`; set an explicit duration or `0s` when commands may outlast a shared
gateway's default.

For a chart-created service account, set a workload-role annotation or set
`serviceAccount.podIdentity: true` only after an external pod-identity association exists. For an
existing service account, set `create: false` and its exact `name`. Set the target region under
`remoteShell.aws.region`; the chart supplies it as `AWS_REGION`. Kubernetes API tokens are not
mounted into the pod.

Only role names present in the verified run token reach the service. The agent cannot supply an
address, machine ID, credential, or execution document. Keep target networks isolated, target
permissions minimal, instance metadata protected, and target lifetimes bounded. The complete
signed-claim and least-privilege contract is in `servers/remote-shell/README.md`.

## Upgrade

```bash
helm upgrade mcp-gateway \
  oci://ghcr.io/apelogic-ai/charts/mcp-gateway \
  --version <new-version> \
  -f my-values.yaml
```

When upgrading to 0.5.4, change or remove an existing
`googleWorkspace.env.GWS_BINARY_PATH=/app/node_modules/.bin/gws` override. The image and chart now
default to `/usr/local/bin/gws`, and the wrapper refuses to start when an explicit path is not an
executable file. An existing `/usr/local/bin/gws` workaround may remain or be removed.

### GitHub upstream topology

The official GitHub MCP upstream remains a separate Deployment and ClusterIP
Service by default. Opt in to the loopback-only topology with both workloads
enabled:

```yaml
githubWrapper:
  enabled: true

githubMcp:
  enabled: true
  topology: sidecar
```

In `sidecar` mode, the chart adds the official upstream container to the
GitHub wrapper Pod, binds it to `127.0.0.1:<githubMcp.port>`, and points the
wrapper at that address. It does not render the standalone GitHub MCP
Deployment, Service, ServiceAccount, NetworkPolicy, HPA, or PDB. The upstream
therefore cannot be addressed over the Pod or cluster network. Do not set
`githubWrapper.env.GITHUB_MCP_UPSTREAM_URL` in this mode; the chart owns the
loopback URL.

Container-level `githubMcp` settings keep their existing names and apply to
the sidecar: `image`, `port`, `securityContext`, `resources`, `probes`, `env`,
`extraEnv`, `extraVolumeMounts`, and `extraVolumes`. Pod-level settings come
from `githubWrapper`, because the containers now share one Pod. This includes
replicas, HPA, PDB, ServiceAccount, Pod annotations, Pod security context, node
selection, affinity, tolerations, and topology spread constraints. Configure
those controls under `githubWrapper`; the chart rejects an enabled
`githubMcp.hpa` or `githubMcp.pdb` in sidecar mode.

Network probe enablement, timing, and thresholds remain the `githubMcp.probes`
contract; the chart executes those checks inside the upstream container so
they can reach its loopback-only listener.

Switching from `separate` to `sidecar` is an ordinary `helm upgrade`. The
wrapper Service, public routes, tool names, status APIs, error codes, catalog,
and PostgreSQL credential records do not change, so existing users do not
re-consent and no token-store migration is required. Roll back by setting
`githubMcp.topology: separate`; Helm recreates the standalone upstream objects
and removes the sidecar. Test both transitions with the deployment's normal
availability budget because the two containers scale and roll together in
sidecar mode.

## Uninstall

```bash
helm uninstall mcp-gateway
```

Externally managed Secrets and the PostgreSQL data are not owned by the release
and are left in place.

## Key values

| Key                                                               | Default                                             | Description                                                                                                             |
| ----------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `hop1.issuers`                                                    | `[]`                                                | Optional direct HOP-1 issuer profiles. Required for enabled authenticated workloads unless the OAuth broker is enabled. |
| `policy.opaUrl`                                                   | `""`                                                | Shared OPA-compatible decision endpoint injected into both authenticated wrappers.                                      |
| `trustBundle.enabled`                                             | `false`                                             | Mount a complete private issuer CA bundle into AgentGateway and both authenticated wrappers.                            |
| `trustBundle.configMapKeyRef` / `secretKeyRef`                    | empty                                               | Exactly one existing PEM bundle reference when issuer trust is enabled.                                                 |
| `connectionLifecycle.enabled`                                     | `false`                                             | Admit selected private control-plane callers to wrapper Services; never creates a public route.                         |
| `connectionLifecycle.allowedCallers`                              | `[]`                                                | Namespace selectors and optional Pod selectors allowed by both wrapper NetworkPolicies.                                 |
| `agentgateway.enabled`                                            | `false`                                             | Deploy the `/mcp` front door.                                                                                           |
| `agentgateway.image.tag`                                          | `""`                                                | Agentgateway image tag (or set `image.digest`).                                                                         |
| `agentgateway.mcpAuthentication.resourceMetadata.resource`        | `""`                                                | Public MCP URL advertised in protected-resource metadata.                                                               |
| `taskToolAuthorization.allowLegacyUnscopedTaskTokens`             | `false`                                             | Unsafe temporary opt-out only for otherwise valid legacy Task tokens that omit tool approvals.                          |
| `agentgateway.backends`                                           | Google Workspace, db-mcp, github-mcp (all disabled) | Backend routing targets behind the shared endpoint.                                                                     |
| `wrappers`                                                        | `[]`                                                | Optional descriptor-driven wrapper workloads and generated AgentGateway targets; every image must be digest-pinned.     |
| `wrappers[].catalog.preset`                                       | unset                                               | Use supported `jira-read-only` or `jira-read-write`; `jira` requires the explicit unsupported-path opt-in below.        |
| `wrappers[].catalog.experimental`                                 | `false`                                             | Set `true` only to test the unsupported full Jira preset with a customer-managed OAuth app.                             |
| `wrappers[].sessions`                                             | 64 total / 4 per principal / 30m idle               | Optional global, per-principal, and idle limits for wrapper-issued MCP sessions.                                        |
| `agentgateway.ingress.enabled`                                    | `false`                                             | Expose `/mcp` and the protected-resource metadata path via Ingress.                                                     |
| `agentgateway.gatewayApi.httpRoute.enabled`                       | `false`                                             | Create `/mcp` and protected-resource routes on an existing shared Gateway.                                              |
| `agentgateway.gatewayApi.httpRoute.parentRefs`                    | `[]`                                                | Existing Gateway listener references with name, optional namespace, and optional section name.                          |
| `agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled`     | `false`                                             | Add exact callback rules for enabled Google Workspace, GitHub, and per-user OAuth wrappers to the shared HTTPRoute.     |
| `agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled`       | `false`                                             | Add the three exact authenticated GitHub lifecycle paths to the shared HTTPRoute.                                       |
| `agentgateway.gatewayApi.httpRoute.timeouts.request`              | `""`                                                | Optional Gateway API request timeout; `0s` disables the route-level deadline for streams.                               |
| `agentgateway.gatewayApi.brokerHttpRoute.enabled`                 | `false`                                             | Create only the broker's exact public HTTPRoute; requires an externally owned `/mcp` route and disables chart Ingress.  |
| `agentgateway.gatewayApi.brokerHttpRoute.parentRefs`              | `[]`                                                | Gateway listener references for the broker HTTPRoute when enabled.                                                      |
| `googleWorkspace.enabled`                                         | `false`                                             | Deploy the Google Workspace MCP wrapper.                                                                                |
| `googleWorkspace.secretRef.name`                                  | `""`                                                | Existing Secret with the wrapper's OAuth and token-store env.                                                           |
| `googleWorkspace.secretRef.envKeys`                               | `[]`                                                | Opt-in runtime-key allowlist; empty retains whole-Secret `envFrom`. Never include the signing key.                      |
| `googleWorkspace.authorizationBroker.enabled`                     | `false`                                             | Enable the public authorization broker and its typed fail-closed configuration.                                         |
| `googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef` | empty                                               | Existing Secret name/key projected as the private signing keyring file.                                                 |
| `googleWorkspace.authorizationBroker.ingressControllerPeer`       | empty selectors                                     | Trusted in-cluster data-plane proxy Pods; choose this or `ingressSourceCidrs`, never both.                              |
| `googleWorkspace.authorizationBroker.ingressSourceCidrs`          | `[]`                                                | Trusted ALB/IP-target source CIDRs; choose this or `ingressControllerPeer`, never both.                                 |
| `googleWorkspace.authorizationBroker.dcr.enabled`                 | `false`                                             | Explicitly enable constrained dynamic client registration on the public broker route.                                   |
| `googleWorkspace.policy.enabled`                                  | `false`                                             | Enforce a YAML Google Workspace tool policy.                                                                            |
| `githubWrapper.oauth.redirectAfterAllowedOrigins`                 | `[]`                                                | Exact HTTPS (or explicit loopback HTTP) origins allowed after GitHub consent.                                           |
| `githubWrapper.enabled`                                           | `false`                                             | Deploy the GitHub MCP credential wrapper.                                                                               |
| `githubWrapper.secretRef.envKeys`                                 | `[]`                                                | Optional runtime-key allowlist for the GitHub wrapper Secret.                                                           |
| `githubMcp.enabled`                                               | `false`                                             | Deploy the bundled official GitHub MCP server backend.                                                                  |
| `githubMcp.topology`                                              | `separate`                                          | Keep the upstream in its own workload, or opt in to a loopback-only `sidecar` in the GitHub wrapper Pod.                |
| `dbMcp.enabled`                                                   | `false`                                             | Deploy the database MCP backend.                                                                                        |
| `dbMcp.wrapper.enabled`                                           | `false`                                             | Opt in to the generic-wrapper sidecar for db-mcp HOP-1, catalog, policy, audit, and session governance.                 |
| `dbMcp.wrapper.catalog`                                           | empty                                               | Exact db-mcp tool catalog exposed by the opt-in sidecar; required when the wrapper is enabled.                          |
| `dbMcp.secretRef.envKeys`                                         | `[]`                                                | Optional runtime-key allowlist for the database MCP Secret.                                                             |
| `dbMcp.databaseUrl.secretKey`                                     | `""`                                                | Existing Secret key mapped only to `DB_MCP_DSN`; requires `dbMcp.secretRef.name`.                                       |
| `<workload>.extraEnv` / `extraVolumeMounts` / `extraVolumes`      | `[]`                                                | Kubernetes-native extension points for environment-owned integrations.                                                  |
| `oauthMigrations.enabled`                                         | `false`                                             | Run OAuth token-store schema migrations as a Helm hook.                                                                 |
| `postgresql.caBundle.enabled`                                     | `false`                                             | Project a private CA bundle into wrappers and the migration job for TLS to PostgreSQL.                                  |
| `agentgateway.cors.allowOrigins`                                  | `["*"]`                                             | Browser origins allowed by AgentGateway CORS; replace the wildcard for browser-facing production deployments.           |
| `agentgateway.cors.allowHeaders`                                  | MCP protocol, content type, authorization           | Request headers allowed by AgentGateway CORS.                                                                           |
| `agentgateway.cors.exposeHeaders`                                 | `Mcp-Session-Id`                                    | Response headers exposed to browser clients.                                                                            |
| `agentgateway.backendFailureMode`                                 | `failOpen`                                          | AgentGateway backend failure behavior; set `failClosed` when partial backend availability must reject the request.      |
| `<workload>.resources`                                            | `{}`                                                | Per-workload resource requests and limits; copy and tune complete maps from the production examples.                    |
| `<workload>.securityContext.readOnlyRootFilesystem`               | `true` except `dbMcp`                               | Read-only container root filesystem; wrappers receive an ephemeral writable `/tmp`.                                     |
| `productionProfile.enabled`                                       | `false`                                             | Validate an explicit Google-only, GitHub-only, or combined provider production topology.                                |

See `docs/quickstart.md` in the source repository for the end-to-end install,
setup, and client-connection walkthrough.
