# Releases

MCP Gateway releases are environment-neutral product artifacts that an external deployment system
can consume directly. Organization-specific domains, issuers, Secret names, enabled adapters,
sizing, and scheduling remain in a private values overlay; deployment teams do not patch or fork
the public chart.

## Versioning

Use SemVer. Before 1.0, a minor release may change the deployment contract and must call out every
required operator action in its upgrade notes. At and after 1.0, those changes require a major
release:

- `MAJOR`: at and after 1.0, breaking changes to public deployment shape, MCP endpoint behavior,
  environment variable names, policy semantics, or documented admin workflows.
- `MINOR`: backward-compatible features, or explicitly documented deployment-contract changes while
  the project remains below 1.0.
- `PATCH`: bug fixes, documentation fixes, test improvements, and non-breaking deployment-template
  corrections. Before 1.0, a narrowly scoped security hardening may also ship in a patch when its
  operator impact and opt-out are explicit in the upgrade notes.

The current public release line is `v0.8.12`.

### 0.8.12 upgrade notes

Chart release. No image changes behaviour; every image changes only its package version. The released
chart now carries the digest of every first-party image.

- **Every first-party image runs by digest with nothing set.** The release writes the digest of each
  image it published into the packaged chart (`releaseImageDigests`, keyed by repository). An image
  whose values set no tag and no digest runs by that digest, and a chart upgrade moves it to the next
  release's digest.
- **What you set still wins.** Your own `digest`, then your own `tag`, are used as before. An image from
  another repository, such as a mirror, is not affected: it runs `repository:tag`, with the chart's
  version as the default tag, unless you write a digest for it.
- **To drop per-release pins from your values:** remove the `tag` and `digest` of the first-party images
  (and a wrapper's own `image`). They then follow the chart, by digest.
- The governed CLI and the remote shell ran by a release-written digest already, and still do. The
  third-party GitHub MCP Server image is unchanged.
- Release compatibility: **no migration and no new required value**.

### 0.8.11 upgrade notes

Chart release. No image changes behaviour; every image changes only its package version. The chart
changes how a generic wrapper without its own image gets one.

- **A wrapper follows the chart's version.** A `wrappers[]` entry without its own `image` runs the
  released generic-wrapper image at the chart's version, with nothing else set. A chart upgrade moves it
  like every other component.
- **The shared image has defaults.** `genericWrapper.image.repository` defaults to
  `ghcr.io/apelogic-ai/mcp-gw-generic-wrapper`; name a mirror there once. `genericWrapper.image.digest`
  is optional: a digest written there (by hand or by a platform) still wins, and without one the image
  is `repository:tag`, with the chart's version as the default tag.
- **Wrappers that pin their own image.** An entry's own `image` still works, still needs a digest and
  still wins, so values in use today render as before. A chart upgrade does not move such a wrapper; the
  install notes name each one. To follow releases, remove `image` from the entry.
- **Rollback.** Earlier charts refuse a shared image without a digest. Before rolling back below
  0.8.11, write the digest into `genericWrapper.image.digest`, or give the wrapper its own image again.
- Release compatibility: **no migration and no new required value**.

### 0.8.10 upgrade notes

Generic-wrapper release. The generic wrapper image changes in how it handles MCP sessions; every other
image changes only its package version (and, for the images built on the Ubuntu snapshot mirror, how
their build retries a failed package index download). The chart changes only its version and image
tags.

- **Sessions after a wrapper restart.** A tool call on a session opened before a generic wrapper
  restarted used to wait until the client gave up. It is now answered at once: HTTP 404 with a
  JSON-RPC error carrying the request's own ID, so a client starts a new session.
- **Session IDs are signed.** A per-user OAuth wrapper (such as Jira) derives the signing key from its
  token encryption key, so after a restart it verifies that it issued the ID to the caller and resumes
  the session with a new, empty one. Other wrappers refuse pre-restart sessions with the 404 above.
- **What operators see.** The restart that installs this version refuses the session IDs issued by
  earlier versions once, for every generic wrapper: clients reconnect. Later restarts of per-user
  OAuth wrappers are transparent to clients. Rotating a wrapper's token encryption key ends resumption
  of the sessions issued under the old key, with the same one-time reconnect.
- Session IDs are longer but stay opaque. No tool is added or removed and OAuth scopes are unchanged.
- Release compatibility: **no migration and no new required value**.

### 0.8.9 upgrade notes

Generic-wrapper release. Only the generic wrapper image changes, in its Jira Cloud REST tools, its
catalogs and its OAuth status tool; every other image changes only its package version. The chart
changes only its version and image tags.

- **Behavior change:** `jira_create_issue` and `jira_update_issue` now read the description as Markdown
  and send it to Jira as rich text (headings, bold, italic, inline code, links, lists, fenced code,
  block quotes, rules and simple tables). Text without Markdown is written as before. A caller that
  sends text with literal Markdown characters, or writes back a description it read with
  `jira_get_issue` (which returns plain text, not Markdown), must pass `descriptionFormat: "text"`.
- `jira_create_issue` and `jira_update_issue` take `fixVersions`, a list of version names;
  `jira_get_issue` returns it, and `jira_search_issues` returns it when `fields` asks for it.
- OAuth status tools of generic wrappers, such as `jira_oauth_status`, offer only the actions that
  fit the connection state.
- No tool is added or removed and OAuth scopes are unchanged, so policies and Task tool tuples need
  no change and users don't need to connect again.
- Release compatibility: **no migration and no new required value**.

### 0.8.8 upgrade notes

Generic-wrapper release. Only the generic wrapper image changes, in its Jira Cloud REST tools and
catalogs; every other image changes only its package version. The chart changes only its version and
image tags.

- Jira `jira-read-only` and `jira-read-write` gain the read tools `jira_get_project_issue_types` and
  `jira_list_comments`. `jira-read-write` also gains the write tools `jira_create_issue_link` and
  `jira_add_remote_link`.
- `jira_get_issue` also returns the plain-text description, labels, issue type, parent and issue
  links. `jira_search_issues` takes `fields` and pages with `nextPageToken`. `jira_create_issue` takes
  `labels` and `parent`, and `jira_update_issue` takes `labels`.
- OAuth scopes are unchanged, so users don't need to connect again.
- A policy that allows tools by action class covers the new tools. A policy, or a Task's tool tuples,
  that names tools one by one must add the new names before agents can use them.
- Release compatibility: **no migration and no new required value**.

### 0.8.7 upgrade notes

Chart-only release. Image source is unchanged since 0.8.6 apart from the package version and one
remote-shell test file.

- With the authorization broker on, the Google Workspace wrapper's NetworkPolicy now admits every
  component that verifies broker tokens on the wrapper port: the GitHub wrapper, each enabled generic
  wrapper, the db-mcp wrapper, governed CLI and remote shell. Generic wrappers can then fetch the
  broker JWKS and accept broker tokens. A deployment that added its own NetworkPolicy for this can
  remove it after upgrading. Governed CLI and remote shell still refuse broker tokens.
- The authorization broker no longer requires the `google-workspace` AgentGateway backend (at most one
  is allowed). To offer broker sign-in without the Google Workspace tools, keep
  `googleWorkspace.enabled` and disable that backend, after this chart is deployed: earlier charts
  refuse the broker without it. `productionProfile` accepts the Google wrapper with the broker and no
  Workspace backend.
- Deployments with the broker off, or with the broker and the Workspace backend, render unchanged
  apart from the version labels and image tags.
- Release compatibility: **no migration and no new required value**.

### 0.8.6 upgrade notes

- The AgentGateway image is built from compatibility fork commit `63ce7547`: upstream `main` as of
  2026-12-01 with every MCP-GW compatibility patch, plus dependency security fixes. Generated
  AgentGateway configuration is unchanged. On a 401, a route's `jwtAuth` now sends
  `WWW-Authenticate: Bearer`, and MCP authentication's JSON body names the reason
  (`invalid_token`) instead of always "JWT token required"; status codes are unchanged. Update any
  client that matches the old body text.
- Chart: a `wrappers[]` entry may leave out `image` and use the new shared `genericWrapper.image`
  (`repository`, `tag`, and a required `digest`). Values where every wrapper sets its own image render
  as before. Set `genericWrapper.image.*` only once this chart is deployed: earlier charts refuse it at
  schema validation. See the CHANGELOG for rollback.
- Jira read tools return each issue's assignee (account ID and display name, or `null`); generic
  wrapper tool errors also carry their explanation in `structuredContent.message`.
- Release compatibility: **no migration and no new required value**.

### 0.8.5 upgrade notes

- 0.8.5 publishes the 0.8.4 changes. The v0.8.4 tag's release run failed before publishing, so no
  v0.8.4 artifacts exist. Upgrade from 0.8.2 straight to 0.8.5 and apply the 0.8.4 notes below.
- Release compatibility: **no migration and no new required value** beyond the 0.8.4 notes.

### 0.8.4 upgrade notes

- New Jira preset `catalog.preset: jira-read-write`. It keeps the three `jira-read-only` tools and
  adds `jira_list_transitions` plus five write tools: create issue, add comment, transition, update
  summary and description, and assign. The chart requires exactly `read:jira-user`,
  `read:jira-work`, `write:jira-work`, and `offline_access` for it. To switch, add
  `write:jira-work` to the Atlassian app, to `credential.scopes`, and to the wrapper policy
  (allow `actionClass: write`), then have each user connect again. Until they do, read tools keep
  working and write tools ask them to connect. See [Jira](jira.md#read-and-write-preset).
- `jira-read-only` and the full `jira` preset are unchanged.
- With `agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true`, the shared HTTPRoute now
  also publishes the exact OAuth callback of each enabled `wrappers` entry with
  `credential.mode: per_user_oauth`. If you already publish such a callback with your own route,
  remove that route when you upgrade.
- Jira HTTP 400, 404, 409, and 422 refusals now return the `provider_rejected` tool error instead of
  an empty HTTP error.
- Release compatibility: **no migration and no new required value**. Rendered manifests change only
  for the image tags, the chart labels, and, when callbacks are enabled with a per-user OAuth
  wrapper, the added callback rule.

### 0.8.2 upgrade notes

- The sandbox helper accepts leading `--proxy <http(s) URL>` and `--ca-file <path>` options
  directly before `--operation`, under the same rules as the 0.8.1 options. In sandboxes that route
  egress through a TLS-terminating proxy and start the helper with an empty environment (seen in
  OpenShell), update the image's wrappers to pass the sandbox's own values, for example
  `exec mcp-gw-sandbox-helper ${HTTPS_PROXY:+--proxy "$HTTPS_PROXY"} ${SSL_CERT_FILE:+--ca-file "$SSL_CERT_FILE"} --run-token <placeholder> --cli-url "$MCP_GW_CLI_URL" --operation kubectl "$@"`.
  Without them the helper connects directly, which such sandboxes refuse.
- Loopback endpoints never use the proxy. Without these options behavior is unchanged. The exit
  code (`125`), `/cli/run`, `/shell/run`, and the chart and deployment contract are unchanged. No
  migration or reauthorization is required.

### 0.8.1 upgrade notes

- The sandbox helper accepts leading `--run-token`, `--cli-url`, and `--shell-url` options directly
  before `--operation`. Under process supervisors that start it with an empty environment, update
  the image's wrappers to pass the run-token placeholder and command route this way, for example
  `exec mcp-gw-sandbox-helper --run-token <placeholder> --cli-url "$MCP_GW_CLI_URL" --operation kubectl "$@"`.
  The environment variables remain a fallback, so existing wrappers keep working where the
  environment is visible.
- Configuration failures now name a fixed, non-secret reason after
  `Sandbox helper configuration failed:`. The exit code (`125`), `/cli/run`, `/shell/run`, and the
  chart and deployment contract are unchanged. No migration or reauthorization is required.

### 0.8.0 upgrade notes

- Remote shell now authorizes each role-to-instance target only from the verified run token's
  signed `steward.remote_shell_targets` claim. Mutable EC2 instance tags no longer participate in
  authorization, and the remote-shell workload no longer needs `ec2:DescribeTags`.
- Before enabling remote shell, configure the run-token issuer to sign the exact role-to-instance
  mapping. Remove the retired `remoteShell.bindingsSecretRef` and `remoteShell.runBinding` values;
  the `/shell` request and response contract is unchanged.
- Remote shell remains disabled by default. No database migration, OAuth reconnect, or provider
  reauthorization is required.

### 0.7.5 upgrade notes

- The AgentGateway image uses a refreshed Chainguard runner base whose
  `ca-certificates-bundle 20261020-r0` includes the fix for CVE-2026-91403.
- **No upgrade action is required.** Deployment configuration, Secrets, OAuth connections,
  provider authorization, and public interfaces are unchanged.

### 0.7.4 upgrade notes

- Google Workspace tools that accept media uploads can now use `uploadBase64` successfully. The
  wrapper decodes the bytes into its per-call staging directory, runs the pinned `gws` binary from
  that directory, and passes the relative upload filename so the CLI's path-safety validation
  accepts it.
- Server-path `upload` requests and non-upload commands are unchanged. The fix adds no migration,
  configuration or Secret change, OAuth reconnect, provider reauthorization, or new required
  value.

### 0.7.3 upgrade notes

- Set `agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true` to add exact
  `/oauth/github/start`, `/connections/github/status`, and `/oauth/github/disconnect` rules to the
  shared AgentGateway HTTPRoute. The rules reuse that route's hostname, `parentRefs`, and request
  timeout and point directly to the GitHub wrapper Service. Callers still need a valid HOP-1 bearer
  token.
- The option requires `agentgateway.gatewayApi.httpRoute.enabled=true` and
  `githubWrapper.enabled=true`, and its path list is not configurable. When either this option or
  provider callback routing is enabled, the chart refuses `agentgateway.ingress.paths` entries that
  would publish Google or GitHub lifecycle paths, including `/connections/{provider}/*`.
- Release compatibility: **no migration, no required value, new option off by default**. Existing
  rendered manifests remain unchanged until GitHub lifecycle routing is enabled.

### 0.7.2 upgrade notes

- Set `agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true` to add exact
  `/oauth/google/callback` and `/oauth/github/callback` rules for the enabled built-in wrappers to
  the shared AgentGateway HTTPRoute. The rules reuse that route's hostname, `parentRefs`, and
  request timeout and point directly to the matching wrapper Services.
- The chart refuses private `start`, `status`, and `disconnect` lifecycle paths on the
  callback-enabled public route. It also refuses a Google callback already exposed by the
  authorization broker, preventing duplicate ownership.
- Release compatibility: **no migration, no required value, new option off by default**. Existing
  rendered manifests remain unchanged until callback routing is enabled.

### 0.7.1 upgrade notes

- The sandbox helper now accepts a leading `--operation kubectl` or
  `--operation remote-shell` selector before the command arguments. This supports sandbox runtimes
  that launch the helper under its canonical executable name instead of preserving a wrapper or
  symlink name.
- A sandbox can install a tiny command wrapper such as
  `exec mcp-gw-sandbox-helper --operation kubectl "$@"`. Invocation-name symlinks remain supported.
  Unknown, missing, late, or conflicting selectors fail with exit code `125` before any request.
- The release publishes the same `mcp-gw-sandbox-helper-linux-{amd64,arm64}.tar.gz` archives,
  `mcp-gw-sandbox-helper-checksums.txt`, and workflow-bound build provenance as v0.7.0. Endpoint and
  credential configuration remains limited to `MCP_GW_CLI_URL`, `MCP_GW_SHELL_URL`, and
  `MCP_GW_RUN_TOKEN`; `/cli/run`, `/shell/run`, and the remote exit-code contract are unchanged.
- Existing deployments require no database migration, OAuth reconnect, provider reauthorization,
  Secret-format change, chart behavior change, or new required value.

### 0.7.0 upgrade notes

- The release adds architecture-specific `mcp-gw-sandbox-helper-linux-{amd64,arm64}.tar.gz`
  archives, `SHA256SUMS`, and workflow-bound build provenance. Pin and verify the archive before
  adding it to a sandbox image. CLI names are selected by the executable's invocation name; the
  remote-shell mode accepts a configured role, never a machine address. Endpoints and credentials
  come only from operator-controlled environment or credential-file settings.
- Remote shell is now a published multi-architecture image and a default-off chart workload. It
  serves commands at `/shell/run` through a direct `/shell` route and remains separate from `/mcp`.
  Enabling it requires one replica, a verified HOP-1 issuer, one named bindings Secret key, a
  non-empty run-tag key, trusted ingress peers, a target region, and exactly one Ingress or
  HTTPRoute. HTTPRoute request timeouts are configurable for long-running commands.
- A chart-created remote-shell service account must have at least one workload-identity annotation
  or an explicit `podIdentity: true` assertion for an association managed outside the chart. An
  externally managed service account requires its exact name. The workload does not mount a
  Kubernetes API token.
- Governed CLI and remote shell accept repository plus tag when the digest is empty, supporting
  tag-promoting deployment systems. Released chart values and the generated handoff still pin
  immutable image digests.
- Existing workloads and routes are unchanged while remote shell stays disabled. No database
  migration, OAuth reconnect, provider reauthorization, Secret-format change, or change to `/mcp`
  is introduced.

### 0.6.2 upgrade notes

- An opt-in shared-Gateway profile attaches the public `/mcp` HTTPRoute to an existing Gateway
  through `parentRefs`. Request timeouts can be set independently on the `/mcp`, broker, and
  governed-CLI routes, including `0s` for streaming routes. The profile also maps the database URL
  from one named key in one existing Secret instead of importing the entire Secret.
- Generic per-user OAuth wrappers can set `hideToolsUntilConnected: true` to expose only their
  lifecycle helpers until a credential is available, and can rename those helpers through
  `lifecycleToolNames`. Both settings preserve the existing behavior when omitted.
- The shared-Gateway profile and all related values are disabled by default. It expects an existing
  Gateway and Secret and does not create a Gateway, Namespace, or Secret. Existing chart defaults
  and existing values profiles render unchanged.
- No database migration, OAuth reconnect, provider reauthorization, Secret-format change, or new
  required value is introduced.

### 0.6.1 upgrade notes

- Governed CLI is opt-in. Enabling it requires a kubeconfig Secret, HOP-1 issuer, direct `/cli`
  route, and exact Task grants. Keep it at one replica because asynchronous job state is
  process-local; the released chart pins its image digest.
- The governed remote-shell HTTP server is available from source but is not wired into the chart or
  release image set. A source deployment must configure role bindings, instance run-tag
  enforcement, and the exact `remote-shell / remote_shell_run / write` Task grant.
- The opt-in Google Workspace `actions-v2` catalog classifies selected Gmail and Drive content reads
  as `secret-read`. Existing `actions-v1` grants and behavior are unchanged.
- The full hosted-MCP Jira preset now requires `catalog.experimental=true` and remains unsupported
  with customer-managed OAuth apps. Use `jira-read-only` for the supported path. Jira disconnect
  removes the caller's MCP-GW credential but does not revoke the Atlassian grant.
- Repeated Task runs can reuse a user's generic-wrapper session capacity by evicting that user's
  least-recently-used idle session. Global limits, busy sessions, and cross-user isolation remain
  fail-closed.
- Existing deployments are unchanged while governed CLI and `actions-v2` are off. No database
  migration, OAuth reconnect, provider reauthorization, Secret-format change, or change to existing
  required values is introduced.

### 0.6.0 upgrade notes

- Jira Cloud is an opt-in provider. Before enabling it, configure a dedicated Atlassian OAuth app,
  the documented Secret values and exact callback route, the required Jira scopes, and the shared
  OAuth database migrations. Start with the `jira-read-only` preset unless write access is
  explicitly required.
- Task tokens must use the version 3 authority format with valid tool approvals. Missing, malformed,
  old-version, or unknown approvals are refused, while provider sign-in and status helpers remain
  available. A one-release compatibility setting exists only for custom legacy issuers that omit
  approvals entirely; it is unsafe and off by default.
- Task approval checks run in provider wrappers. GitHub must be routed through its wrapper, and
  db-mcp must enable its wrapper before either backend is exposed to Task tokens. Direct backends
  must enforce the same approval contract themselves.
- Forwarded GitHub calls no longer include caller-supplied metadata or unexpected parameters. Tool
  arguments continue to be forwarded after validation.
- Existing Google Workspace, GitHub, custom-wrapper, Compose, and Helm settings remain valid.
  Existing providers require no database migration, OAuth reconnect, reauthorization, Secret-format
  change, chart value rename, or new required value.

### 0.5.7 upgrade notes

- The GitHub Release adds `github-governance-catalog.json` and
  `github-governance-catalog.digest`. The generated catalog records the exact pinned GitHub tools,
  grant tuples, access classes, toolset memberships, upstream read-only hints, and chart-default
  enablement. Verify the JSON against the tagged release workflow's GitHub Attestation before
  consuming it.
- The release contains 54 read tuples across all pinned toolsets and 40 read tuples in the shipped
  chart-default surface. Consumers selecting the latter must filter on `chartDefaultEnabled`.
- No database migration, OAuth reconnect, provider reauthorization, Secret-format change, chart
  value rename, or new required value is introduced.

### 0.5.6 upgrade notes

- Use 0.5.6 instead of the incomplete 0.5.5 publication. The v0.5.5 workflow published container
  images but stopped before publishing the Helm chart or GitHub Release. Version 0.5.6 contains all
  0.5.5 changes and the migration and compatibility notes below.
- Browser UIs that pass `redirectAfter` to GitHub authorization must list their exact public origin
  in `githubWrapper.oauth.redirectAfterAllowedOrigins`. A rejected origin now returns the stable
  `oauth_redirect_target_not_allowed` code. Other GitHub OAuth and connection-lifecycle failures
  likewise return documented stable codes and emit one sanitized warning.
- No additional database migration, OAuth reconnect, provider reauthorization, Secret-format
  change, chart value rename, or new required value is introduced beyond the documented 0.5.5
  requirements.

### 0.5.5 upgrade notes

- Run the new forward-only `008_provider_account_identity.sql` migration before starting 0.5.5
  wrappers. The bundled Helm and Compose migration paths run it automatically, including for reused
  PostgreSQL volumes.
- Connection status remains byte-compatible version 1 by default. Send
  `Accept: application/vnd.apelogic.connection-status.v2+json` to canonical connection routes to
  request version 2, which exposes the immutable numeric GitHub user ID as `account.id`. Consumers
  must match on that field only; login, email, and display name remain mutable display metadata.
- Existing GitHub connections need no OAuth reconnect. Their first status read or refresh performs
  one `GET /user` lookup and persists the missing ID. A later authorization or refresh that resolves
  another numeric ID advances the credential generation and emits a bounded rebinding audit event.
- Legacy ID lookup is best-effort and single-flight per connection and replica. Provider failures
  leave status readable without `account.id` and are retried after a bounded delay.
- No provider reauthorization, Secret-format change, chart value rename, or new required value is
  introduced.

### 0.5.4 upgrade notes

- Use 0.5.4 instead of the unpublished 0.5.3 artifact set. The `v0.5.3` workflow stopped at its
  Kubernetes release gate before publishing images, the chart, or a GitHub Release. Version 0.5.4
  includes all 0.5.3 changes and the upgrade notes below.
- No additional database migration, Secret-format change, OAuth reconnect, provider
  reauthorization, chart value rename, or new required value is introduced beyond the documented
  0.5.3 changes.

### 0.5.3 upgrade notes

- Before upgrading, change or remove any existing Compose `.env` or Helm values override that sets
  `GWS_BINARY_PATH=/app/node_modules/.bin/gws`; the wrapper now refuses to start when the path is not
  an executable file. Set it to `GWS_BINARY_PATH=/usr/local/bin/gws` if an explicit override is
  required. The 0.5.2 workaround already uses that new default and may remain or be removed.
- No database migration, Secret-format change, OAuth reconnect, provider reauthorization, chart
  value rename, or new required value is introduced.
- AgentGateway now retries a remote JWKS source that is unavailable at startup and performs a
  rate-limited refresh for an unknown signing key, so issuer recovery and normal key rotation do
  not require an AgentGateway restart.
- GitHub OAuth requires the resolved HOP-1 `emailClaim` to case-insensitively match one of the
  user's verified GitHub email addresses. A mismatch consumes the one-time state, cleans up the
  issued credential, activates no connection, and reports `identity_mismatch`.
- Wrapper images resolve their apt dependency closure from a dated Ubuntu snapshot and no longer
  include the unused Node.js runtime. A digest-pinned CA bundle bootstraps snapshot TLS, the arm64
  source is normalized from the ports archive to the snapshot-backed Ubuntu archive, and image
  builds fail if APT does not resolve from the selected snapshot. First-party attestations are
  verified against the tagged release workflow; the third-party GitHub MCP mirror is verified from
  GitHub's upstream Cosign signature plus source/mirror digest equality.

### 0.5.2 upgrade notes

> **Known issue:** 0.5.2 sets an obsolete Google Workspace CLI path in the chart and Compose
> defaults. Set `googleWorkspace.env.GWS_BINARY_PATH=/usr/local/bin/gws` in Helm or
> `GWS_BINARY_PATH=/usr/local/bin/gws` in Compose, or remain on 0.5.1 until upgrading to 0.5.4.
> This does not require a database migration or OAuth reconnection.

- No database migration, Secret-format change, OAuth reconnect, provider reauthorization, chart
  value rename, or new required value is introduced.
- Existing GitHub MCP image overrides and the chart's upstream default remain valid. To use the new
  public release mirror, set `githubMcp.image.repository` and the exact mirror digest recorded in the
  release handoff.
- Wrapper entrypoints, ports, and runtime users are unchanged. Their bases, direct apt packages,
  and production dependencies are now pinned, and the Google Workspace CLI is installed during the
  image build. Apply the CLI-path workaround above because the 0.5.2 deployment defaults override
  the image's correct path.
- Verify MCP-GW-built images and the chart with GitHub Attestations. The third-party GitHub MCP
  Server mirror has no MCP-GW build attestation and is verified by source/mirror digest equality.

### 0.5.1 upgrade notes

- No database migration, Secret-format change, OAuth reconnect, or provider reauthorization is
  required.
- Workload resources remain opt-in (`resources: {}`), so this patch does not deep-merge new limits
  into existing partial overrides. Use the production examples as sizing guidance and supply a
  complete resource map appropriate to the cluster.
- Google Workspace and GitHub wrapper root filesystems are now read-only with a writable ephemeral
  `/tmp`. Mount an explicit writable volume for any added integration that writes elsewhere.
- Provider NetworkPolicies now admit only AgentGateway Pods with the same Helm release-instance
  label. Label an externally managed AgentGateway accordingly or add an environment-owned policy
  for that peer.
- CORS and backend failure behavior are configurable. Their defaults remain `*` and `failOpen`,
  respectively, for compatibility.

### 0.5.0 upgrade notes

- Kubernetes 1.32 or newer is required.
- An enabled AgentGateway must set
  `agentgateway.mcpAuthentication.resourceMetadata.resource` and configure at least one enabled
  backend. Installations that previously rendered an empty gateway must choose a provider or an
  external backend before upgrading.

## Release Artifacts

Each tagged release provides:

- an annotated Git tag named `vX.Y.Z`;
- an OCI Helm chart at `oci://ghcr.io/apelogic-ai/charts/mcp-gateway`;
- immutable, digest-addressable agentgateway, Google Workspace wrapper, and GitHub wrapper images;
- a digest-preserving mirror of the reviewed official GitHub MCP Server image;
- an SPDX JSON SBOM and JSON vulnerability report for every first-party image;
- GitHub build provenance attestations for image and chart digests;
- a generated release handoff recording exact coordinates, digests, ports, probes, and Secret keys;
- a GitHub Release containing the handoff and supply-chain evidence.

Private-registry promotion is deliberately outside this public repository's release workflow. A
private deployment system may authenticate to GHCR and its destination registry, copy the approved
first-party image and chart manifests by digest, verify that destination digests match, and retain
private coordinates and handoff evidence only in its private control plane. Do not pass private
registry hosts, account identifiers, role ARNs, or derived repository names through this public
repository's Actions variables, logs, outputs, or workflow artifacts. Public provenance remains
attached only to the GHCR source artifacts. Older public transparency-log entries are append-only
and cannot be deleted; historical workflow logs and artifacts should be handled separately by a
repository administrator. The third-party official GitHub MCP image is mirrored without rebuilding
it. Its source and mirror must resolve to the same reviewed digest, and the mirror intentionally has
no MCP-GW build attestation. Deployment configuration may use the public release mirror or copy that
exact digest into an environment-owned registry.
Registry locations and IAM role identifiers are deployment configuration and are never committed
to this repository.

Release tags are convenient selectors. Production overlays should pin the image digests recorded in
the release handoff, or mirror those exact digests into an approved private registry. The release
workflow also verifies that the chart and first-party images can be fetched anonymously before it
creates the GitHub Release. A critical vulnerability in any first-party artifact blocks release.

See [Build from source and verify release artifacts](build-from-source.md) for exact local build and
mirror commands and for the distinction between MCP-GW's GitHub Attestations verification and the
digest-equality check used for the third-party mirror. Using a Cosign verification command against
an MCP-GW artifact checks the wrong evidence layout and can produce a misleading registry 404.

The release-owned `mcp-gw-agentgateway` image is built from the exact compatible source revision
declared once in [`.release/agentgateway-source.json`](../.release/agentgateway-source.json). Pull
request CI and tagged releases build that same source and record the fork source URL and revision in
the image metadata. See [AgentGateway compatibility source](agentgateway-source.md) for the patch
set and upstream sync procedure.

## Cutting A Release

1. Start from a clean `main`.
2. Update `package.json` to the target SemVer version.
3. Move relevant `CHANGELOG.md` entries from `Unreleased` to the target version.
4. Run local gates:

   ```bash
   bun install
   bun run ci
   bun run deploy:check
   bun run release:check
   ```

5. Commit the version and changelog update.
6. Create and push an annotated tag:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

7. Wait for the `Release` workflow to pass. It validates the product, runs Kubernetes smoke tests,
   publishes and attests the OCI artifacts, verifies anonymous access, and creates the GitHub
   Release.

### Recovering an incomplete publication

Do not treat container images published under a version as a release until the matching chart and
GitHub Release exist and the workflow is green. Inspect the failed job and the completed publish
jobs before retrying.

- For a transient failure on the unchanged tagged commit, rerun only failed jobs. Successful image
  publication jobs remain complete, and the workflow resumes the downstream chart and release
  gates.
- If recovery requires a code change, merge the fix and cut the next patch version. Do not move or
  reuse the failed version tag; record that version as incomplete in the next release's upgrade
  notes.
- Consumers must ignore an incomplete version's standalone images and use only the complete release
  handoff from a green release.

## GitOps Consumption

External GitOps repositories should reference the OCI Helm chart version and maintain a private
values overlay. Pin every image by digest using the release handoff. Mirroring is supported through
the image repository and digest overrides, but source patches are not required. See
[release-handoff.md](release-handoff.md) for the stable operator contract.
