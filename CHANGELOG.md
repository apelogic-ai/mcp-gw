# Changelog

All notable project changes are tracked here.

This project uses SemVer for source, deployment templates, and public operational contracts. Each
GitHub Release publishes the curated deployment handoff and supply-chain evidence; this file
records the human-maintained compatibility summary.

## [Unreleased]

### Added

- Dependencies are scanned with the shared security scan (bun audit on `bun.lock`): one issue per advisory, labelled
  `security` and `severity:*`, kept current on `main` and planned on pull requests.
- A security fix flow (`.hypershell/flows/cve-fix.yaml`) works those issues with the smallest dependency change and
  opens a pull request. When only a code change can fix an advisory, it explains why on the issue, labels it
  `needs-code-change`, and ends escalated for a person, and the next run moves on to another advisory. Before the
  fix step it checks the chosen advisory: the run ends quietly when an open pull request or the default branch already
  has the fixed version in every affected lockfile.

## [0.8.12] - 2026-12-10

### Changed

- Chart: a released chart now runs every first-party image by digest with nothing set. The release writes
  the digest of each image it published into the packaged chart, keyed by repository
  (`releaseImageDigests`), and an image whose values set no tag and no digest runs by that digest.
  - What an install sets still wins, in the same order as before: its own `digest`, then its own `tag`.
    An image from another repository, such as a mirror, is not affected: it runs `repository:tag`, with
    the chart's version as the default tag, unless you write a digest for it.
  - This covers the gateway, the GitHub, Google Workspace and generic wrappers, the migrations job and
    the db-mcp wrapper sidecar. The governed CLI and the remote shell already ran by a digest written
    into their own values, and still do. The third-party GitHub MCP Server image is unchanged.
  - The chart in the source tree carries no digests (`releaseImageDigests: {}`) and renders as before.

## [0.8.11] - 2026-12-10

### Changed

- Chart: a `wrappers[]` entry without its own `image` now runs the released generic-wrapper image at the
  chart's version with nothing else set, so a chart upgrade moves it like every other component.
  - `genericWrapper.image.repository` defaults to `ghcr.io/apelogic-ai/mcp-gw-generic-wrapper`. Name a
    mirror there once.
  - `genericWrapper.image.digest` is no longer required. Empty, the image is `repository:tag`, and an
    empty tag is the chart's appVersion. A digest written there still wins, so a platform that writes
    release digests keeps running by digest.
  - An entry's own `image` is still accepted, still needs a digest and still wins, so values in use today
    render exactly as before. It is a pin a release can't update: the install notes now name each
    enabled wrapper that has one. Remove `image` from the entry to follow releases.
  - Rollback: charts before this one refuse a shared image without a digest. Before rolling back below
    it, write the digest into `genericWrapper.image.digest`, or give the wrapper its own image again.

## [0.8.10] - 2026-12-09

### Fixed

- Image builds no longer fail on a transient error from the Ubuntu snapshot mirror. The package
  index download in each image that uses the mirror (generic wrapper, GitHub wrapper, Google
  Workspace wrapper, remote shell) is tried up to five times with a growing pause, and still fails
  the build if the last attempt fails. The pinned snapshot and the strict check are unchanged. The
  remote shell image's package steps now also use apt's own download retries, as the others do.
- Generic wrappers no longer leave a tool call waiting forever on a session opened before the
  wrapper restarted. A session the wrapper cannot use is now answered at once with HTTP 404 and a
  JSON-RPC error carrying the request's own ID (it used to be HTTP 200 with a null ID, which a
  gateway cannot deliver), and a request without a session ID gets HTTP 400.

### Changed

- Generic wrapper session IDs are signed. A per-user OAuth wrapper derives the signing key from its
  token encryption key, so after a restart it can verify that it issued an ID to the caller and
  resume the session with a new, empty one; a made-up ID, another caller's ID and another wrapper's
  ID are still refused. Wrappers without such a secret refuse pre-restart sessions with the 404
  above. Upgrade note: IDs issued by earlier versions are not signed, so the restart that installs
  this version refuses them once and clients reconnect; rotating the token encryption key has the
  same one-time effect. Session IDs are longer but remain opaque.

## [0.8.9] - 2026-12-09

### Added

- Jira tools read and write fix versions. `jira_create_issue` and `jira_update_issue` accept
  `fixVersions`, a list of up to 50 version names; on update the list replaces the issue's fix
  versions and an empty list clears them. `jira_get_issue` returns `fixVersions` as a list of names,
  and `jira_search_issues` returns it when `fields` asks for it. A name the project does not have
  is refused by Jira and the tool call fails. Every other unknown field is still refused.

### Changed

- Jira `jira_create_issue` and `jira_update_issue` now read the description as Markdown and send it
  to Jira as rich text: headings, bold, italic, inline code, links, bullet and numbered lists, fenced
  code blocks, block quotes, horizontal rules and simple tables. Anything else stays literal text, a
  link is made only for an `http`, `https` or `mailto` address, and text without Markdown is written
  as before. Pass `descriptionFormat: "text"` to send a description exactly as written; do that when
  writing back text read with `jira_get_issue`, which returns plain text, not Markdown. Comments and
  reads are unchanged.

### Fixed

- Generic wrapper OAuth status, such as `jira_oauth_status`, now offers actions that match the
  connection state: `start` while disconnected, `disconnect` while connected, and both when a held
  credential needs re-authorization. It used to offer `disconnect` in every state. GitHub and
  Google status are unchanged.

## [0.8.8] - 2026-12-03

### Added

- Jira `jira_get_project_issue_types` and `jira_list_comments` read tools in both `jira-read-only`
  and `jira-read-write`.
  - `jira_get_project_issue_types` lists the issue types you can create in a project, or, with
    `issueTypeId`, that type's fields and whether each is required.
  - `jira_list_comments` lists an issue's comments, oldest first, with each author and plain-text
    body, paged with `startAt` and `maxResults`.
- Jira `jira_create_issue_link` and `jira_add_remote_link` write tools in `jira-read-write`.
  - `jira_create_issue_link` links two issues by link type name.
  - `jira_add_remote_link` attaches an HTTPS link, such as a pull request, to an issue. The URL
    identifies the link, so adding the same URL again updates it instead of adding a duplicate.
- Both presets keep their existing OAuth scopes; there is no chart change.

### Changed

- Jira `jira_get_issue` now also returns the issue's description as plain text, in full, plus its
  labels, issue type, parent, and issue links.
- Jira `jira_search_issues` takes a `fields` list, with a default of summary, status, assignee, issue
  type, and labels. It pages with `nextPageToken`: a result that has more pages includes it, and
  passing it back returns the next page.
- Jira `jira_create_issue` takes `labels` and a `parent` issue, such as an epic.
  `jira_update_issue` takes `labels`, which replace all of the issue's labels.
- Every Jira tool still returns only fixed fields, never Jira's raw response.

## [0.8.7] - 2026-12-03

### Changed

- Chart: the authorization broker no longer requires the `google-workspace` AgentGateway backend. A
  deployment can offer broker sign-in to outside MCP clients while serving only other backends, and
  those clients no longer see Google Workspace tools that refuse every call (#214).
  - The Google Workspace wrapper still hosts the broker, so `googleWorkspace.enabled` stays required;
    only the backend becomes optional. At most one `google-workspace` backend is allowed.
  - `productionProfile` now accepts `googleWorkspace.enabled` with the broker and no Workspace backend.
    A wrapper with neither is still refused.
  - Deployments with the broker and the Workspace backend render unchanged.

### Fixed

- Chart: with the authorization broker on, the Google Workspace wrapper's NetworkPolicy now admits
  every component that verifies broker tokens, not only AgentGateway and the GitHub wrapper. That
  is each enabled generic wrapper (for example Jira), the db-mcp wrapper, governed CLI and remote
  shell, on the wrapper port.
  - Before, those components couldn't fetch the broker's signing keys from the in-cluster broker
    Service. Generic wrappers rejected every broker token, so clients signed in through the broker
    couldn't use their tools.
  - Governed CLI and remote shell still refuse broker tokens, which carry no task authority claim;
    the refusal now comes from that check instead of a key-fetch timeout.
  - A deployment that added its own NetworkPolicy for this can remove it after upgrading.
  - A chart test fails if a component receives the broker profile without being admitted (#215).

## [0.8.6] - 2026-12-02

### Fixed

- The AgentGateway image is now built from compatibility fork commit
  [`63ce7547`](https://github.com/apelogic-ai/agentgateway/commit/63ce75471b563f70cb8001698a714a1db83cc83f)
  instead of `14a038bc` (2026-11-05). That commit brings in upstream `main` as of 2026-12-01 and the fork's
  dependency security fixes (pulldown-cmark RUSTSEC-2026-0433, hickory-resolver RUSTSEC-2026-0514, and
  seroval GHSA-p6vx-979v-rg4c in the UI).
  - Every MCP-GW compatibility patch is carried unchanged: multi-provider authentication, algorithm
    allowlists, optional token introspection, provider failure isolation and JWKS recovery.
  - Generated AgentGateway configuration is unchanged.
  - Upstream's RFC 6750 challenges change some 401 responses; status codes are the same.
    - A route's `jwtAuth` now sends `WWW-Authenticate: Bearer` on a 401. It adds `error="invalid_token"`
      when the token is invalid, expired or reported inactive by introspection. An unreachable
      introspection endpoint gets the challenge without it.
    - MCP authentication keeps its challenge with the protected-resource metadata URL, adding
      `error="invalid_token"` for such a token. Its JSON body now says `invalid_token` with a reason
      instead of always "JWT token required"; a missing token still gets "JWT token required".

- Generic wrapper tool errors now include their explanation in `structuredContent.message`, as well
  as in the text content. Some MCP clients show the model only `structuredContent`, so agents saw a
  bare category such as `provider_rejected` without the explanation of what to fix. This covers
  provider failures, policy denials, tools not approved for the Task, failed OAuth helpers, and
  invalid arguments. Error categories and other fields are unchanged.

### Changed

- Chart: a `wrappers[]` entry may leave out `image` and run from the new shared
  `genericWrapper.image` (`repository`, `tag`, `digest`). It's a map key, so a platform that writes
  image references into values (map keys only) can update the generic-wrapper image on each release.
  - An entry's own `image` still wins and is unchanged (repository plus a required digest, empty tag).
  - A wrapper that uses the shared image needs `genericWrapper.image.digest` set to a sha256 digest and
    a `repository`, or the chart refuses to render. It runs by digest; the tag is informational.
  - Values in use today, where every wrapper sets its own image, render exactly as before.
  - Rollback: earlier charts refuse `genericWrapper` and a wrapper without `image` at schema
    validation, so the upgrade fails and the previous release keeps running. Point a platform at
    `genericWrapper.image.*` only after a chart with this change is deployed. Before rolling back
    below it, remove those platform paths and give the wrapper its own image again.

- Jira `jira_get_issue` and `jira_search_issues` now return each issue's assignee as its account ID
  and display name, or `null` when the issue is unassigned. The wrapper asks Jira for the
  `assignee` field and returns no other assignee details, such as email address or avatar.
  Applies to both `jira-read-only` and `jira-read-write`; no scope or chart change.

## [0.8.5] - 2026-11-24

This release publishes the 0.8.4 changes below. The v0.8.4 tag exists, but its release run failed
before anything was published, so there are no v0.8.4 images, chart, or GitHub release. Upgrade
from 0.8.2 straight to 0.8.5 and follow the 0.8.4 upgrade notes.

### Fixed

- Release and CI jobs run on `ubuntu-24.04` instead of `ubuntu-latest`. On the newer default runner
  the release Kubernetes smoke could not load the multi-platform GitHub MCP server image into its
  test cluster, which stopped the v0.8.4 release before publishing.

## [0.8.4] - 2026-11-23 [NOT PUBLISHED]

Tagged but never published; use 0.8.5, which contains these changes.

### Added

- With `agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true`, the shared AgentGateway
  HTTPRoute now also publishes the OAuth callback of each enabled `wrappers` entry that uses
  `credential.mode: per_user_oauth`, such as Jira. Each rule matches only the exact
  `credential.redirectUri` path (`/oauth/<providerId>/callback`) and points to that wrapper's
  Service with the route's timeout. Start, status, and disconnect paths stay private, and wrappers
  without per-user OAuth get no rule. Before, these callbacks needed a separate operator-owned
  route.
- New Jira preset `catalog.preset: jira-read-write` lets agents create and update issues with each
  user's own Jira connection, through the same direct Jira Cloud REST v3 path as `jira-read-only`.
  It keeps the three read tools and adds `jira_list_transitions` (read) plus five write tools:
  `jira_create_issue`, `jira_add_comment`, `jira_transition_issue`, `jira_update_issue` (summary
  and description only), and `jira_assign_issue`. Every write tool needs `write:jira-work`. The
  chart requires exactly `read:jira-user`, `read:jira-work`, `write:jira-work`, and
  `offline_access` for this preset and refuses any other scope. There are no delete,
  attachment, administration, or user-search tools.

### Changed

- When Jira refuses a request with HTTP 400, 404, 409, or 422, for example an unknown issue or
  issue type, the tool now returns a `provider_rejected` error instead of an empty HTTP error.
  Jira's response body is still not copied.

### Upgrade notes

- No migration and no new value. Renders change only when `providerCallbacks` is enabled and a
  per-user OAuth wrapper is configured. If you already publish such a callback with your own
  route, such as one based on `jira-provider-callback.example.yaml`, remove that route when you
  upgrade, so only one route owns the path.
- `jira-read-only` is unchanged. To switch to `jira-read-write`, add `write:jira-work` to the
  Atlassian app, to `credential.scopes`, and to the wrapper policy, then have each user connect
  again. Until they do, their connection status reports `write:jira-work` as missing, read tools
  keep working, and write tools ask them to connect.

## [0.8.2] - 2026-11-11

### Fixed

- Approved `kubectl` and `remote-shell` calls no longer fail with "CLI request failed" or "Remote
  shell request failed" in OpenShell sandboxes. The compiled helper starts with an empty
  environment there, so it couldn't see the sandbox egress proxy or the CA of the proxy's TLS
  termination, and its direct connection was refused. The helper accepts leading `--proxy` and
  `--ca-file` options directly before `--operation`, under the same rules as the v0.8.1 options.
  Loopback endpoints never use the proxy. An invalid proxy URL or an unreadable or certificate-free
  CA file is refused by name before any request, without printing the value. Without these options
  behavior is unchanged.

## [0.8.1] - 2026-11-10

### Fixed

- Approved `kubectl` and `remote-shell` calls no longer fail with "Sandbox helper configuration
  failed" under process supervisors that start the helper with an empty environment (seen in
  OpenShell sandboxes). The helper accepts leading `--run-token`, `--cli-url`, and `--shell-url`
  options directly before `--operation`; they take precedence over `MCP_GW_RUN_TOKEN`,
  `MCP_GW_CLI_URL`, and `MCP_GW_SHELL_URL`, which remain the fallback. Unknown, repeated, empty, or
  misplaced options are refused before any request. Wrappers pass only the non-secret run-token
  placeholder.

### Changed

- Sandbox helper configuration failures now name a fixed, non-secret reason, for example
  `Sandbox helper configuration failed: missing run token`. They never print a value.

## [0.8.0] - 2026-11-06

### Changed

- Authorize remote-shell roles from the verified run token's signed
  `steward.remote_shell_targets` claim instead of mutable EC2 instance tags.

### Upgrade Notes

- Remote shell now fails closed unless its run-token issuer signs a role-to-instance mapping in
  `steward.remote_shell_targets`. Remove the retired `remoteShell.bindingsSecretRef` and
  `remoteShell.runBinding` values; the workload no longer needs `ec2:DescribeTags`.

## [0.7.5] - 2026-11-05

### Fixed

- Refresh the AgentGateway runner base image so the release contains the fixed CA certificate
  bundle for CVE-2026-91403.

### Upgrade Notes

- No upgrade action is required. This release changes only the AgentGateway image base layer;
  deployment configuration, Secrets, OAuth connections, provider authorization, and public
  interfaces are unchanged.

## [0.7.4] - 2026-11-05

### Fixed

- Let inline Google Workspace uploads run from their per-call staging directory so the pinned
  `gws` CLI can safely read the decoded upload bytes.

### Upgrade Notes

- No migration, configuration change, OAuth reconnect, or provider reauthorization is needed.
  Existing inline-upload callers work without changing their `uploadBase64` requests.

## [0.7.3] - 2026-10-26

### Added

- Let a default-off chart option publish only the three exact authenticated GitHub connection
  lifecycle paths on the existing shared Gateway API route.

### Upgrade Notes

- No migration or new required value is needed. GitHub lifecycle routing remains off by default,
  so existing chart renders are unchanged until it is enabled.

## [0.7.2] - 2026-10-23

### Fixed

- Let a default-off chart option add exact Gateway API callback routes for enabled Google Workspace
  and GitHub wrappers without publishing their private connection lifecycle paths.

### Upgrade Notes

- No migration or new required value is needed. Provider callback routing remains off by default,
  so existing chart renders are unchanged until it is enabled.

## [0.7.1] - 2026-10-22

### Fixed

- Let the sandbox helper select governed CLI or remote-shell requests with a leading explicit
  operation when runtimes do not preserve the invocation name, while retaining the invocation-name
  fallback and refusing malformed or conflicting selectors before making a request.

### Upgrade Notes

- Sandbox images whose runtime canonicalizes the executable name should invoke
  `mcp-gw-sandbox-helper --operation kubectl` or `--operation remote-shell` from a command wrapper.
  Invocation-name symlinks remain compatible.
- The helper release assets remain the linux amd64/arm64 archives plus their checksum manifest and
  provenance. The three environment variables, `/cli/run` and `/shell/run` routes, and exit-125
  failure contract are unchanged.
- This release requires no database migration, OAuth reconnect, provider reauthorization,
  Secret-format change, chart behavior change, or new required value.

## [0.7.0] - 2026-10-22

### Added

- Publish architecture-specific sandbox-helper archives with a checksum manifest and build
  provenance. The runnable helper supports governed CLI commands by invocation name and a
  role-based remote-shell client while taking its endpoint and credential from operator-controlled
  configuration rather than agent arguments.
- Publish the remote-shell image with release provenance and add default-off Helm values for its
  workload identity, target bindings, `/shell` route, request timeout, and run-tag enforcement.

### Changed

- Allow the governed CLI image to use repository plus tag when no digest is supplied, while
  released charts continue to pin the published digest.

### Security

- Require an explicit identity annotation or pod-identity assertion for chart-created remote-shell
  service accounts, require a name for externally managed service accounts, and disable Kubernetes
  API-token automount for the remote-shell pod.

### Upgrade Notes

- The sandbox helper is an optional release asset. Verify its checksum and provenance before
  installing it in a sandbox image; the helper never accepts endpoint or credential overrides from
  agent command arguments.
- Remote shell remains disabled by default. Enabling it requires one replica, a verified HOP-1
  issuer, one named bindings Secret key, a non-empty run-tag key, an explicit workload identity,
  trusted ingress peers, a target region, and exactly one direct `/shell` route. It never adds a
  tool beneath `/mcp`.
- Tag-promoting deployments may set the governed CLI and remote-shell image repository and tag with
  an empty digest. The published chart still records immutable release digests in its handoff.
- Existing deployments remain unchanged while the new workload stays disabled. This release
  requires no database migration, OAuth reconnect, provider reauthorization, or Secret-format
  change.

## [0.6.2] - 2026-10-22

### Added

- Add an opt-in shared-Gateway Helm profile that attaches the public `/mcp` HTTPRoute to an
  existing Gateway through `parentRefs`, configures request timeouts for the `/mcp`, broker, and
  governed-CLI routes, and projects the database URL from one named key in an existing Secret.

### Changed

- Let generic per-user OAuth wrappers opt into `hideToolsUntilConnected` so disconnected callers
  see only lifecycle helpers, and let operators configure those helper names with
  `lifecycleToolNames`.

### Upgrade Notes

- The shared-Gateway profile and every new chart value are opt-in. Existing defaults and existing
  values profiles render unchanged. The example expects an existing Gateway and Secret and does not
  create a Gateway, Namespace, or Secret.
- The generic-wrapper fields are backward-compatible when omitted. `hideToolsUntilConnected` is
  accepted only for per-user OAuth wrappers, fails closed when credential lookup is unavailable,
  and may require clients to list tools again after authorization.
- This release requires no database migration, OAuth reconnect, provider reauthorization,
  Secret-format change, or new required value.

## [0.6.1] - 2026-10-16

### Added

- Add an opt-in governed CLI HTTP service with streamed, buffered, and asynchronous execution,
  run-bound job ownership, bounded redacted output, and a checksum-pinned kubectl pack whose
  operations are classified from reviewed decisions.
- Add governed remote-shell HTTP routes backed by AWS Systems Manager Run Command. The source-built
  server binds each request to an exact Task grant, runtime, configured role, and run-tagged target,
  and supports owned asynchronous jobs and cancellation.
- Advertise and verify credential disconnect for generic per-user OAuth providers such as Jira.
- Emit one sanitized structured event for each Jira REST request, including status, duration, error
  class, and a correlation ID without request data or provider identity.

### Changed

- Require an explicit experimental catalog opt-in before rendering the full hosted-MCP Jira preset;
  the recommended `jira-read-only` preset is unchanged.
- Classify selected Gmail and Drive content reads as `secret-read` under the opt-in Google Workspace
  `actions-v2` catalog pin. The existing `actions-v1` pin remains behaviorally unchanged.
- Run the broker and signing-key recovery smoke against candidate images before publishing any
  versioned image, while retaining the post-publication verification before the chart is released.

### Fixed

- Let repeated Task runs reuse a user's generic-wrapper session capacity by replacing that user's
  least-recently-used idle session while preserving global and cross-user limits.

### Upgrade Notes

- Governed CLI is disabled by default. Enabling it requires a configured kubeconfig Secret, HOP-1
  issuer, direct `/cli` route, and exact Task grants. Keep one replica because asynchronous job state
  is process-local; released charts pin the governed CLI image digest.
- The governed remote-shell server is not wired into the chart or release image set. Operators who
  build it from source must configure role bindings, instance run-tag enforcement, and the exact
  `remote-shell / remote_shell_run / write` grant.
- Generic OAuth disconnect deletes only the caller's credential from MCP-GW. Revoke the upstream
  Atlassian grant separately in Connected Apps when required.
- Full Jira remains unsupported with customer-managed OAuth apps and now requires
  `catalog.experimental=true`; use `jira-read-only` for the supported path.
- Existing deployments are unchanged while governed CLI and `actions-v2` are off. This release
  requires no database migration, OAuth reconnect, provider reauthorization, Secret-format change,
  or change to existing `actions-v1` grants.

## [0.6.0] - 2026-10-14

### Added

- Add an opt-in Jira Cloud provider with per-user Atlassian sign-in, a full preset, and a recommended
  read-only preset that leaves out write tools and write access.
- Add an end-to-end check against the built gateway proving that a Task cannot call a provider tool
  it was not approved to use and that the refused call never reaches the provider.

### Changed

- Serve only current-user, issue-search, and issue-get tools in the `jira-read-only` preset through
  the Jira Cloud REST API. It requests exactly `read:jira-user`, `read:jira-work`, and
  `offline_access`, with no agent-interface scopes. The full `jira` preset stays on Atlassian's
  hosted MCP service.
- Limit Task tool calls to the exact provider actions approved for that Task. Provider sign-in and
  status helpers remain available so users and agents can establish and inspect connections.
- Build each Jira tool list from Atlassian's current response and MCP-GW's reviewed decisions. New
  or undecided tools stay hidden, removed tools disappear, and discovery failures return only the
  Jira sign-in helpers instead of an old tool list.
- Bind each connection-status token to its named provider, so GitHub status authority cannot read
  Jira status and Jira status authority cannot read GitHub status.
- Bind each connection-start token to its named provider while leaving ordinary user authorization
  unchanged.
- Forward GitHub calls using only validated fields. Caller-supplied metadata and unexpected
  parameters are no longer sent upstream, and gateway health checks no longer depend on GitHub.

### Upgrade Notes

- Task tokens must use the version 3 authority format and include valid tool approvals. Missing,
  malformed, old-version, or unknown approvals are refused. Existing provider sign-in and status
  helpers continue to work, and existing policy rules can still narrow access.
- The supported issuer already sends version 3 approvals. For this release only, a custom legacy
  issuer that sends no approvals can use `taskToolAuthorization.allowLegacyUnscopedTaskTokens=true`
  (or the matching wrapper environment variable). This unsafe setting is off by default, does not
  accept malformed or empty approvals, and should be removed as soon as the issuer is upgraded.
- Task approval checks run in the provider wrappers. Route GitHub through its wrapper and enable
  `dbMcp.wrapper.enabled=true` before exposing db-mcp to Task tokens. Any direct backend must enforce
  the same approval contract itself.
- Pinned GitHub tools now keep their published read or write class even without a governance
  catalog. Mixed-action tools are refused when their action cannot be identified safely.
- GitHub clients that rely on forwarded progress metadata should no longer expect it to reach the
  provider. Tool arguments continue to be forwarded after validation.
- Existing Google Workspace, GitHub, custom-wrapper, Compose, and Helm settings remain valid. A
  policy that treated a generic provider's sign-in helper as a write action must treat it as read.
- Enabling Jira requires a dedicated Atlassian OAuth app, the documented Secret values and callback
  route, and the shared OAuth database migrations. The recommended `jira-read-only` preset serves
  only current-user, issue-search, and issue-get through the Jira Cloud REST API and requires
  exactly `read:jira-user`, `read:jira-work`, and `offline_access`; it must not request
  agent-interface scopes. The full `jira` preset stays on Atlassian's hosted MCP service and uses
  its documented agent-interface scopes. Known limitation: the full preset currently fails
  Atlassian's access check when used with a custom OAuth app; use `jira-read-only`. Existing
  providers need no reconnect or new Secret.

## [0.5.7] - 2026-10-01

### Added

- Publish an attested `github-governance-catalog.json` release asset generated from the pinned
  GitHub wrapper catalog, including all 84 tools, 92 grant tuples, access classes, toolset
  memberships, upstream read-only hints, and chart-default enablement.
- Document deterministic projection of all-read or chart-default-read tuples into a versioned
  capability catalog without widening the Mint authority claim.

### Upgrade Notes

- Download `github-governance-catalog.json` and its digest from the GitHub Release when a control
  plane needs the wrapper's exact pinned tools, grant tuples, access classes, toolset memberships,
  or chart-default surface. Verify the JSON with the tagged release workflow's GitHub Attestation.
- No database migration, OAuth reconnect, provider reauthorization, Secret-format change, chart
  value rename, or new required value is introduced.

## [0.5.6] - 2026-09-30

### Added

- Return documented stable `code` values from provider connection lifecycle failures so control
  planes can surface actionable causes without parsing prose.
- Emit one sanitized GitHub wrapper warning for every OAuth or connection-lifecycle 4xx/5xx,
  including a bounded route and HOP-1 subject hash; rejected browser returns record only their
  normalized origin.

### Fixed

- Actively verify broker signing-key recovery in the released Kubernetes smoke so publication
  cannot pass on pod readiness before the broker has recovered from a missing JWKS mount.

### Upgrade Notes

- Use 0.5.6 instead of the incomplete 0.5.5 publication. The v0.5.5 workflow published container
  images but stopped before publishing the Helm chart or GitHub Release; 0.5.6 includes all 0.5.5
  changes and its migration and compatibility notes below.
- Browser UIs that pass `redirectAfter` to GitHub authorization must list their exact public origin
  in `githubWrapper.oauth.redirectAfterAllowedOrigins`. Rejections now return
  `oauth_redirect_target_not_allowed`.
- No additional database migration, OAuth reconnect, provider reauthorization, Secret-format
  change, chart value rename, or new required value is introduced beyond the documented 0.5.5
  requirements.

## [0.5.5] - 2026-09-30

### Added

- Expose the connected GitHub account's immutable numeric user ID in connection status contract
  version 2, retain the mutable login as display-only metadata, and lazily backfill existing
  connections without requiring OAuth reconnection.
- Record bounded audit events when a GitHub connection is backfilled or rebound to a different
  numeric account ID; account identifiers and logins are never included in those events.

### Changed

- Validate GitHub account identity through both `GET /user` and `/user/emails` when authorizing or
  rotating credentials. A different numeric account advances the durable credential generation
  before the replacement becomes active.

### Upgrade Notes

- Run the new forward-only `008_provider_account_identity.sql` migration before starting 0.5.5
  wrappers. The bundled Helm and Compose migration paths run it automatically.
- No OAuth reconnect, provider reauthorization, Secret-format change, chart value rename, or new
  required value is introduced. The first status read or refresh for a pre-0.5.5 GitHub connection
  performs one provider identity lookup and persists the missing account ID.
- Identity consumers must match GitHub connections on `account.id` only. `account.login`, email, and
  display name are mutable display metadata.
- Connection status remains byte-compatible version 1 by default for existing consumers. Request
  version 2 explicitly with `Accept: application/vnd.apelogic.connection-status.v2+json`; legacy
  OAuth status tools and routes retain their 0.5.4 response shape unless the HTTP route negotiates
  version 2.
- Legacy GitHub account-ID backfill is best-effort, single-flight per connection and replica, and
  retried with bounded backoff. A provider lookup failure leaves status available without `account.id`
  and emits only a bounded failure category.

## [0.5.4] - 2026-09-29

### Fixed

- Accept the Google Workspace CLI's informational disclaimer while still requiring the exact
  pinned version on the first output line of the Kubernetes release smoke. This repairs the
  publication gate that stopped the `v0.5.3` workflow before it published images, the chart, or a
  GitHub Release.

### Upgrade Notes

- Use 0.5.4 instead of the unpublished 0.5.3 artifact set. This release includes all 0.5.3 changes
  and its `GWS_BINARY_PATH` upgrade requirement.
- No additional database migration, Secret-format change, OAuth reconnect, provider
  reauthorization, chart value rename, or new required value is introduced beyond the documented
  0.5.3 changes.

## [0.5.3] - 2026-09-29

### Fixed

- Align every Helm, Compose, and integration default with the image's
  `GWS_BINARY_PATH=/usr/local/bin/gws`, reject a non-executable CLI path at wrapper startup, and run
  the real pinned CLI in the Kubernetes provider smoke.
- Retry remote AgentGateway JWKS sources that are unavailable during startup and perform a bounded
  on-demand refresh when a JWT uses an unknown key ID, allowing issuer recovery and signing-key
  rotation without restarting AgentGateway.

### Changed

- Document that GitHub consent requires the HOP-1 email claim to case-insensitively match a verified
  GitHub email and describe the fail-closed mismatch behavior.
- Pin wrapper apt resolution to a dated Ubuntu snapshot and remove the unused Node.js runtime.

### Security

- Bind GitHub Attestation verification to this repository's tagged release workflow, verify the
  official GitHub MCP Server's upstream Cosign signature before mirroring it, and document the
  upstream-signature plus digest-equality trust chain.

### Upgrade Notes

- Before upgrading, change or remove any existing Compose `.env` or Helm values override that sets
  `GWS_BINARY_PATH=/app/node_modules/.bin/gws`; the wrapper now refuses to start when the path is not
  an executable file. Set it to `GWS_BINARY_PATH=/usr/local/bin/gws` if an explicit override is
  required. The 0.5.2 workaround already uses that new default and may remain or be removed.
- AgentGateway now recovers a remote issuer JWKS that was unavailable at startup and refreshes an
  unknown signing key without a restart.
- No database migration, Secret-format change, OAuth reconnect, provider reauthorization, chart
  value rename, or new required value is introduced.
- Deployments using GitHub OAuth must ensure the configured HOP-1 `emailClaim` resolves to one of
  each user's verified GitHub email addresses; this documents and exposes the existing binding.

## [0.5.2] - 2026-09-28

### Known Issue

- The 0.5.2 chart and Compose defaults override the image with the obsolete
  `GWS_BINARY_PATH=/app/node_modules/.bin/gws`, so Google Workspace tool calls fail even though the
  Pod may report Ready. Override the value with `/usr/local/bin/gws`, or remain on 0.5.1 until
  upgrading to 0.5.4. No database migration or OAuth reconnection is required.

### Added

- Add a complete build-from-source guide for every published image and the Helm chart, including
  artifact-specific verification commands and the explicit boundary for the externally supplied
  `dbMcp` adapter.
- Mirror the reviewed official GitHub MCP Server image into the public MCP-GW release namespace
  without rebuilding it, record both immutable coordinates in the generated handoff, and require
  source/mirror digest equality before publication.

### Changed

- Pin wrapper Bun and Ubuntu base images by digest, direct apt packages by exact version, and
  production dependency installation to the checked-in lockfile.
- Install the architecture-specific Google Workspace CLI during the image build after validating
  its committed SHA-256 checksum, rather than mutating dependencies or downloading into a
  read-only runtime filesystem on first use.

### Security

- Document and test GitHub Attestations verification for MCP-GW-built OCI artifacts, while keeping
  the third-party mirror on a digest-equality trust path that does not claim MCP-GW build
  provenance.

### Upgrade Notes

- No database migration, Secret-format change, OAuth reconnect, provider reauthorization, chart
  value rename, or new required value is introduced.
- Existing GitHub MCP image overrides and the chart's upstream default remain valid. Operators may
  opt into the release mirror by setting `githubMcp.image.repository` and the mirror digest from the
  release handoff.
- Wrapper entrypoints, ports, and runtime users are unchanged. The Google Workspace CLI is present
  before startup, but the 0.5.2 chart and Compose defaults must be overridden to
  `GWS_BINARY_PATH=/usr/local/bin/gws` as described in the known issue above.
- Verify first-party release images and the chart with `gh attestation verify`, not `cosign verify`;
  verify the mirrored third-party image by matching its source and mirror digests.

## [0.5.1] - 2026-09-28

### Added

- Add configurable AgentGateway CORS allowlists and backend failure behavior, documented production
  resource-sizing examples, chart discovery metadata, operator notes, and validation for Google-only,
  GitHub-only, or combined production profiles.
- Define the compatible AgentGateway fork and immutable commit in one machine-readable source pin,
  use it in both pull-request CI and tagged releases, and document the five-patch compatibility set
  plus upstream sync procedure.

### Fixed

- Build and smoke-test the pinned AgentGateway source in CI instead of an older published image,
  and record the fork source URL and revision in binary and OCI metadata.
- Publish curated release notes without automatically injected contributor handles, use accurate
  architecture-index artifact names, and keep deployment handoffs platform-neutral.
- Reconcile release-version, external-issuer refresh-route, compatibility callback, and minimal
  Helm values documentation.

### Security

- Stop signing or publicly attesting optional private-registry mirrors; public provenance remains
  attached to the GHCR source artifacts without disclosing private registry coordinates.
- Replace personal chart and Artifact Hub contact metadata with organization-owned coordinates,
  run Google and GitHub wrappers with read-only root filesystems and writable ephemeral `/tmp`, and
  scope internal NetworkPolicy peers to the same Helm release.

### Upgrade Notes

- No database migration, Secret-format change, OAuth reconnect, or provider reauthorization is
  required.
- Workload resources remain opt-in (`resources: {}`), so existing partial resource overrides do not
  inherit new limits during this patch upgrade. Review the documented production examples and set
  complete requests and limits from observed workload usage.
- Google Workspace and GitHub wrapper root filesystems are now read-only with an ephemeral writable
  `/tmp`. Deployments that add integrations writing elsewhere must provide an explicit writable
  volume mount or override that workload's security context.
- Internal provider NetworkPolicies now require the AgentGateway Pod's
  `app.kubernetes.io/instance` label to match this Helm release. Wrapper-only deployments with an
  externally managed AgentGateway must apply that release label or provide an environment-owned
  NetworkPolicy extension.
- CORS still defaults to `*` and backend failure behavior still defaults to `failOpen` for upgrade
  compatibility; browser-facing production deployments should set explicit origins, and operators
  may opt into `failClosed`.

## [0.5.0] - 2026-09-28

### Added

- Add chart-native governed-platform integration: typed external policy configuration, private
  provider-lifecycle callers, shared HTTPS trust bundles, GitHub post-consent redirect origins,
  and additive environment, volume, and mount extension points across first-party workloads.
- Add an environment-neutral external-platform issuer example and operator documentation while
  keeping provider connection lifecycle routes private by default.
- Add a private GitHub vulnerability-reporting path plus contribution and community conduct
  guidance.

### Changed

- Require Kubernetes `>=1.32.0-0` in Helm chart metadata.
- Commit to supporting the authenticated `/oauth/{provider}/*` compatibility aliases throughout
  the complete `0.6.x` release line. Their earliest possible removal is `0.7.0`, following an
  announcement in preceding minor-release notes; new integrations should use `/connections/*`.

### Fixed

- Derive the GitHub MCP upstream Service URL from the actual Helm release/fullname instead of a
  hard-coded release name, while preserving an explicit `githubWrapper.env` override.
- Reject enabled AgentGateway installations that omit the protected resource URI or have no
  enabled backend target, and make the README installation example deploy a usable backend.

### Upgrade Notes

- No database migration, Secret-format change, OAuth reconnect, or provider reauthorization is
  required. All governed-platform extension values default to disabled or empty.
- Kubernetes versions below 1.32 are no longer supported; upgrade the cluster before installing
  this chart release.
- Existing valid AgentGateway installations already define a resource URI and enabled backend.
  Values that enabled the gateway without either are now rejected instead of producing an
  unusable deployment.
- Existing GitHub upstream overrides under
  `githubWrapper.env.GITHUB_MCP_UPSTREAM_URL` remain supported. The default now follows the
  release-derived Service name.

## [0.4.11] - 2026-09-19

### Added

- Add declarative Google Workspace operation denials and outbound-recipient domain guardrails
  across named, generated, helper, and classified low-level GWS calls. The low-level tool remains
  available for other pinned operations.
- Add redacted lifecycle and policy-denial diagnostics, including resolved operation and stable
  IDs for unlabelled YAML rules. Document safe Google Docs positional-write practices in the
  shipped GWS skill.

### Fixed

- Preserve Google's alternative method scopes, report tool-specific missing scopes without
  disabling the whole connection, and expose phase, error category, and renewal timing in
  `google_oauth_status`. Eligible rows affected by the earlier scope-poisoning bug can recover
  when their configured consent scopes are intact.
- Evaluate scope-based policy allows against every usable scope in the stored grant rather than
  every possible method alternative, and reject a token if its grant changes after policy
  evaluation. Existing scope-based deny rules remain conservative.
- Clarify that the authorization-broker NetworkPolicy source must select the
  actual data-plane proxy Pods or observed source CIDRs in Gateway API and
  Ingress deployments. The fail-closed, exactly-one-source requirement remains.
- Add opt-in runtime Secret-key allowlists for Google Workspace, GitHub, and
  database wrappers so an aggregate Secret can hold the private signing JWKS
  without importing it into workload environments. Existing whole-Secret
  `envFrom` behavior remains when an allowlist is empty.

### Upgrade Notes

- No ingress, Secret, or database migration is required for existing installs.
  Operators using one aggregate signing/runtime Secret should set non-empty
  `secretRef.envKeys` lists for each importing wrapper and omit the signing key.
- Review YAML `match.scope` allow rules before rollout: a narrow allow no longer admits a broader
  usable Google grant. Full Drive also no longer satisfies `drive.apps.readonly`; users of
  `apps.list` may need consent for that scope. Raw GWS calls must resolve to a pinned command;
  caller-supplied scopes cannot authorize an unclassified operation.
- The outbound-recipient guard applies only when explicitly configured. In that mode, opaque or
  indirect mail-producing calls fail closed, and OPA receives normalized recipient domains
  instead of message arguments. Existing policies without this guard are unchanged.

## [0.4.10] - 2026-09-14

### Fixed

- Allow deployments that already own their `/mcp` and provider routes through Gateway API to
  expose the broker using an opt-in, exact-path HTTPRoute without creating a second Ingress.
  Existing Ingress deployments and chart defaults are unchanged.

### Documentation

- Add a Gateway API values overlay and a safe operator-side signing-JWKS generation example.
  Constrained DCR is enabled in the overlay but remains disabled by default in the chart.

## [0.4.9] - 2026-09-13

### Added

- Add a shared, versioned Google and GitHub connection lifecycle with status, manual refresh,
  authorization, and disconnect operations. Existing `/oauth/{provider}/*` routes remain available
  as compatibility aliases.
- Track encrypted provider credential generations in a durable custody ledger, with bounded
  lifecycle metrics and adapter conformance tests.

### Fixed

- Make disconnect locally effective before provider cleanup and prevent stale callbacks or
  renewals, including writes from older replicas, from reactivating a disconnected connection.
- Commit provider-issued renewal credentials before validation or activation, retain rejected
  credentials for revocation, and apply backoff to retryable cleanup without losing custody.
- Preserve scope checks and transient error classifications across concurrent renewal and broker
  paths.

### Upgrade Notes

- Run forward-only OAuth token-store migrations `005`, `006`, and `007` before starting the upgraded
  wrappers. The base Compose stack runs them for new and existing database volumes. For Helm,
  enable the `oauthMigrations` hook with its datastore Secret reference or run the migrations
  separately before rollout; the hook is disabled by default.
- In-flight OAuth authorizations created by an older replica without the new activation guard must
  be restarted. Existing Google and GitHub credentials retain legacy compatibility during the
  rolling deployment; do not remove `encrypted_refresh_token` yet. No new OAuth client or scopes
  are required.

## [0.4.8] - 2026-09-08

### Fixed

- Keep each enabled Google Workspace and GitHub tool catalog stable before provider consent,
  after consent, and after disconnect so clients that cache their initial `tools/list` response can
  use the same tool handles without reconnecting.
- Return a structured `provider_oauth_required` tool result when a cached data tool is called
  without a matching provider grant, naming the provider connection helper without resolving a
  provider token or contacting the provider API.

### Changed

- Derive the GitHub wrapper catalog locally from the exact pinned GitHub MCP Server v1.6.0 schemas
  and configured toolsets, and reject unselected known tools before policy, credential, or upstream
  work.
- Gate chart publication on a published-image full-bundle journey that uses one MCP session and one
  initial `tools/list` across Google and GitHub consent, successful calls, and disconnect.

### Upgrade Notes

- No configuration, Secret, database migration, OAuth client, scope, HOP-1, policy, or NetworkPolicy
  change is required. Clients will now see enabled provider data tools before provider consent;
  invoking one before consent returns `provider_oauth_required` instead of requiring catalog
  refresh or reconnection.

## [0.4.7] - 2026-09-07

### Fixed

- Publish authorization-broker public RSA keys with verification semantics while retaining
  sign-only private signing keyrings, allowing both `jose`-based provider wrappers to validate the
  exact broker token already authenticated and forwarded by AgentGateway.
- Gate chart publication on a release-image Kubernetes broker journey that requires one broker
  token to expose the combined Google Workspace and GitHub pre-consent tool catalog.

### Security

- Add bounded wrapper authentication diagnostics that report only stable failure classifications,
  without returning raw validator errors, token claims, or bearer credentials.
- Preserve fail-closed rejection of missing credentials and tokens with an invalid issuer,
  audience, signature, or expiration in the broker fanout release gate.

### Upgrade Notes

- No configuration, Secret, signing-key rotation, database migration, OAuth client, scope, or
  NetworkPolicy change is required. Existing private keyrings may continue declaring
  `key_ops: ["sign"]`; MCP-GW now projects their public JWKS entries as verification keys.

## [0.4.6] - 2026-09-06

### Fixed

- Propagate the chart-generated authorization-broker verification profile to the GitHub wrapper,
  preserving every configured HOP-1 issuer and allowing Google and GitHub MCP initialization to
  succeed with the same broker-issued access token.
- Add a chart-owned DNS-label-bounded Service derived from
  `<fullname>-authorization-broker` and use it for internal broker JWKS retrieval and public
  broker-route backends while keeping the public HTTPS `jwks_uri` unchanged.
- Retain Google Workspace's in-process broker verification and broker-disabled direct HOP-1
  behavior, including direct-Google deployments.

### Security

- Restrict broker pod ingress to the existing Ingress source, AgentGateway, and—only when
  enabled—the GitHub wrapper on the broker's exact TCP port; no unrestricted egress is added.
- Reject manually duplicated broker issuers, the reserved `mcp-oauth-broker` generated profile
  name, and issuer/resource configurations inconsistent with the chart-managed public MCP
  contract.

### Upgrade Notes

- Operators must not duplicate the broker issuer or use the generated profile name
  `mcp-oauth-broker` under `hop1.issuers`; the chart now generates and propagates that trust
  automatically. Existing explicit issuer profiles remain unchanged.
- The new authorization-broker Service selects the existing Google Workspace pods in v0.4.6; no
  standalone broker workload, bearer-token behavior, credential, scope, or lifetime changes are
  included.

## [0.4.5] - 2026-09-05

### Fixed

- Canonicalize an authorization-broker issuer with or without one trailing slash to the same exact
  value across authorization-server metadata, protected-resource metadata, broker JWTs,
  AgentGateway trust, and JWKS endpoint construction.
- Prevent direct MCP clients from completing OAuth but receiving no tools because AgentGateway
  trusted a slash-terminated issuer while the broker issued a slashless `iss` claim.

### Security

- Preserve exact issuer validation at the MCP boundary and reject broker issuer values containing
  repeated trailing slashes instead of weakening JWT issuer matching.

### Upgrade Notes

- Existing slashless broker issuer values remain unchanged. A value with one trailing slash now
  renders and runs as its slashless canonical equivalent; no credential or database migration is
  required.

## [0.4.4] - 2026-09-05

### Fixed

- Accept constrained DCR registrations that request both `authorization_code` and `refresh_token`,
  while preserving authorization-code-only clients and applying the compatible RFC 7591 defaults
  for omitted grant and response metadata.
- Issue rotating MCP-GW refresh credentials to eligible dynamic public clients so short-lived MCP
  access tokens can be renewed without repeating interactive Google sign-in.
- Keep dynamic registrations persistent by default because RFC 7591 registration responses expose
  no client-expiry signal. An explicit positive client TTL remains available and caps the associated
  refresh family to the same deadline.

### Security

- Bind refresh credentials to the exact client, issuer-qualified principal, MCP resource, and
  non-widening scope; persist only SHA-256 token digests; serialize concurrent rotation per family;
  and revoke every descendant when a consumed credential is replayed.
- Preserve public-client PKCE, state and nonce separation, exact MCP token audience, provider-token
  isolation, Google Workspace grants, and existing trusted-issuer behavior.

### Upgrade Notes

- Run OAuth migrations `003_broker_refresh_tokens.sql` and
  `004_persistent_dcr_clients.sql` before the updated Google Workspace wrapper becomes ready. The
  chart's existing `oauthMigrations` hook performs this when enabled.
- Native clients such as Codex require
  `googleWorkspace.authorizationBroker.dcr.allowLoopbackRedirects=true`; the secure chart default
  remains `false` and must be enabled deliberately by the deployment owner.
- Set `googleWorkspace.authorizationBroker.dcr.clientTtlMs=0` for persistent dynamic
  registrations. A positive value intentionally expires registrations and limits refresh-family
  lifetime.

## [0.4.3] - 2026-09-04

### Fixed

- Finalize the generated broker keyring as a read-only fixture and mount its dedicated secret
  directory during local and release integration tests. This matches Kubernetes Secret volume
  access semantics for the non-root wrapper and avoids Linux host-ownership failures.
- Run the broker integration smoke on Ubuntu pull requests against an immutable published
  AgentGateway digest so host-to-container permission regressions fail before a release tag.
- Supersede the unpublished v0.4.2 tag. v0.4.3 is the first artifact release after v0.4.0 and
  includes the hybrid broker-discovery and AgentGateway rollout fixes recorded below.

## [0.4.2] - 2026-09-04

### Fixed

- Wait for the generated broker signing JWKS to contain complete, valid JSON before starting the
  local and release integration containers. This removes a Linux bind-mount race that could start
  the Google Workspace wrapper while the fixture was still writing its keyring.
- Supersede the unpublished v0.4.1 tag. v0.4.2 is the first artifact release after v0.4.0 and
  includes the hybrid broker-discovery and AgentGateway rollout fixes recorded below.

## [0.4.1] - 2026-09-04

### Fixed

- Keep every configured internal HOP-1 issuer and the public Google authorization broker as valid
  authentication providers while advertising only the broker issuer from MCP protected-resource
  metadata. Public clients can now discover authorization and DCR without exposing cluster-only
  issuer URLs.
- Restart AgentGateway pods automatically when the chart-generated gateway ConfigMap changes,
  preventing `subPath` mounts from retaining stale authentication or routing configuration.

### Upgrade Notes

- Existing internal workload issuer and token semantics are unchanged. Hybrid deployments continue
  accepting internal workload tokens alongside broker-issued public-client tokens.
- AgentGateway receives a rolling restart when its rendered ConfigMap changes. No product-specific
  values, credentials, or manual cluster mutation are part of this release.

## [0.4.0] - 2026-09-03

### Added

- Add opt-in, version-pinned governance catalogs for the complete GitHub MCP v1.6.0 and Google
  Workspace CLI v0.22.5 tool surfaces.
- Publish exact grant contracts for 84 GitHub tools and 280 Google Workspace tools while keeping
  provider OAuth controls outside ordinary tool authority.

### Security

- Classify GitHub operations with exact, argument-aware read, write, and destructive semantics and
  reject unknown tools or selectors before policy, credential lookup, or upstream execution when
  the governed catalog is enabled.
- Reclassify 22 Google Workspace operations whose non-DELETE methods can delete content, revoke
  authority, or terminate live activity as destructive under the governed catalog.

### Upgrade Notes

- Existing deployments are unchanged unless they explicitly set `GITHUB_MCP_GOVERNANCE_CATALOG`
  or `GOOGLE_WORKSPACE_GOVERNANCE_CATALOG` to the documented exact catalog identifier.
- Google Workspace deployments opting into the new catalog must replace existing `write` grants
  with `destructive` grants for the 22 reclassified operations. Tool names and per-service authority
  keys such as `drive`, `gmail`, and `calendar` are unchanged.

## [0.3.2] - 2026-08-23

### Changed

- Publish every first-party runtime image as a signed linux/amd64 and linux/arm64
  OCI index. Release CI now builds all components for arm64 before publication.

## [0.3.1] - 2026-08-23

### Security

- Bind the GitHub OAuth callback to its single-use provider state record before
  resolving the authenticated HOP-1 principal, so concurrent or replayed callbacks
  cannot be associated with the wrong authorization attempt.
- Revoke the saved GitHub provider token when an authorized caller disconnects,
  preventing a disconnected consent from remaining usable upstream.

## [0.3.0] - 2026-08-20

### Added

- Add an optional standards-compatible MCP OAuth authorization broker with authorization-server
  and protected-resource metadata, public PKCE authorization-code flows, constrained dynamic client
  registration or immutable static clients, public JWKS rotation, and short-lived tokens whose
  audience is the exact MCP resource.
- Add typed Helm configuration for the broker's public routes, AgentGateway trust, exact Ingress and
  NetworkPolicy exposure, and read-only projection of an operator-owned signing keyring Secret.
- Extend provider conformance coverage and the generated release handoff with the broker's tested
  client, registration-mode, public-route, signing-keyring, and GitOps ownership contracts.

### Security

- Keep provider credentials out of broker tokens and responses, issue no refresh tokens or public
  client secrets, consume broker transactions and authorization codes once, and keep client state,
  broker-to-Google CSRF state, nonce, and authorization code distinct.
- Verify upstream Google identity assertions by signature and RS256 algorithm, exact issuer, client
  audience and authorized party, expiry, nonce, stable subject, verified email, and bounded numeric
  issuance time before issuing an MCP token.
- Fail closed on unsafe public URLs, redirect URIs, route collisions, confidential-client
  authentication, untrusted proxy inputs, oversized registration requests, and incoherent Helm
  configuration while keeping private provider helpers off the public broker surface.

### Changed

- Preserve trusted-issuer and Google-broker users as distinct `(issuer, subject)` principals rather
  than linking identities by email, and keep provider consent separate from broker authentication.
- Document reauthorization as the public-client renewal mechanism and limit compatibility claims to
  the protocol fixtures and tested-client evidence recorded by the release.

## [0.2.12] - 2026-08-18

### Fixed

- Match HOP-1 identities against any verified GitHub account email, allowing a verified corporate
  secondary email while continuing to reject unverified or mismatched identities.
- Adapt AgentGateway-generated GitHub MCP discovery and invocation requests to the upstream HTTP
  contract, including request method, name, client metadata, and primitive parameter headers, so
  GitHub tools remain discoverable and callable.

## [0.2.11] - 2026-08-13

### Fixed

- Keep MCP resource discovery protocol-valid before GitHub provider consent while rejecting
  malformed discovery requests instead of silently converting them into empty results.

## [0.2.10] - 2026-08-12

### Fixed

- Make projected HOP-1 introspection credentials group-readable only by agentgateway's explicit
  non-root runtime identity, preventing permission-denied authentication failures in Kubernetes.

## [0.2.9] - 2026-08-10

### Fixed

- Support operator-owned PostgreSQL CA bundles across OAuth migrations and provider wrappers while
  preserving strict certificate and hostname verification.

## [0.2.8] - 2026-08-09

### Security

- Override the official GitHub MCP server image's root OCI user with an explicit non-root UID and
  GID, and verify the workload starts under that security context in Kubernetes CI.
- Bind GitHub OAuth callbacks to the authenticated HOP-1 corporate email, reject mismatches without
  persisting credentials, attempt narrow revocation of mismatched tokens, consume SQL-backed OAuth
  state atomically, and fail wrapper startup when required GitHub OAuth configuration is absent.
- Require the shared policy decision to authorize Google and GitHub OAuth initiation helpers before
  either wrapper can persist single-use state or return a provider authorization URL.

## [0.2.7] - 2026-08-07

### Security

- Reject ambiguous or malformed HOP-1 issuer profile sets before wrappers start, including
  duplicate names, issuer URLs, audiences, and algorithms.
- Expanded the local authorization-server fixture to cover discovery, JWKS retrieval, token
  acquisition, not-before enforcement, and algorithm allowlist failures.
- Require an expiration claim in HOP-1 tokens at both agentgateway and wrapper enforcement layers.
- Verify keyless signatures for every promoted private-registry image and chart against the exact
  release workflow identity immediately after signing.

### Added

- Added an opt-in Google Workspace and GitHub provider bundle with versioned, concurrency-safe
  OAuth database migrations and TLS PostgreSQL support.
- Added full-bundle integration coverage for provider consent, safe backend calls, and credential
  isolation, plus Kubernetes runtime coverage for the migration job and both wrappers.
- Extended private-registry promotion and release evidence to the Google Workspace and GitHub
  wrappers.

### Fixed

- Run first-party wrappers and OAuth migrations as a numeric non-root user compatible with the
  chart security context.
- Require production profiles to configure exactly one enabled `google-workspace` target and one
  enabled `github-mcp` target.
- Gate release publication on the complete provider-bundle integration test.

### Upgrade Notes

- Provider workloads remain disabled by default. Deployments enabling the production provider
  profile must configure both required backend targets and provide the documented OAuth secrets.

## [0.2.6] - 2026-08-05

### Security

- Added a required, deployment-owned JWT algorithm allowlist to every configured HOP-1 issuer
  profile and enforced it in agentgateway and wrapper validation paths.
- Added optional authenticated token introspection with fail-closed handling for unavailable
  services, invalid credentials, and inactive tokens.
- Enforced exact issuer and audience matching alongside JWKS signature validation and algorithm
  restrictions.

### Changed

- Rendered generic issuer introspection and Secret-backed credentials into the active agentgateway
  configuration while keeping public chart defaults environment-neutral.
- Pinned the release-owned agentgateway build to the merged issuer-enforcement implementation.

### Upgrade Notes

- Private overlays that configure HOP-1 issuers must add a non-empty
  `hop1.issuers[].allowedAlgorithms` list before upgrading. Profiles that enable introspection must
  also reference an existing Kubernetes Secret containing the introspection credential.

## [0.2.5] - 2026-08-04

### Fixed

- Normalized one-issuer Helm values to agentgateway's failure-isolated provider configuration so
  an unavailable remote JWKS endpoint fails affected requests closed without blocking gateway
  startup or readiness.

## [0.2.4] - 2026-08-04

- Added an optional, environment-neutral release promotion job that copies the approved
  agentgateway image and OCI Helm chart into configured private ECR repositories without changing
  their digests.
- Added keyless signatures, ECR provenance bundles, chart SBOM and vulnerability evidence, and a
  private registry handoff artifact containing immutable coordinates and the release commit.
- Expanded authentication release coverage for missing, expired, wrong-issuer, wrong-audience, and
  invalid-signature tokens while preserving unauthenticated protected-resource metadata.
- Verified that an unavailable issuer JWKS endpoint fails affected requests closed without making
  the gateway deployment unready.

## [0.2.3] - 2026-08-03

- Fixed OCI Helm chart provenance publishing by providing GHCR credentials through Docker's
  credential store as required by the GitHub attestation action.
- Hardened the Kubernetes issuer-isolation smoke test to extract a labeled HTTP status instead of
  comparing status output mixed with `kubectl` lifecycle messages.
- Superseded the incomplete `v0.2.2` publication, which did not produce chart provenance, pass the
  anonymous artifact gate, or create a GitHub Release.

## [0.2.2] - 2026-08-03

- Published an environment-neutral Kubernetes release contract with a JSON values schema, generic
  issuer and backend configuration, existing Secret references, and private-overlay examples for
  Flux and Argo CD.
- Added image repository, tag, and digest overrides plus configurable ingress, service accounts,
  replicas, resources, autoscaling, disruption budgets, scheduling, and health probes.
- Added immutable OCI release artifacts with per-image SBOMs, vulnerability reports, provenance,
  digest handoff metadata, and anonymous GHCR-access verification.
- Isolated unavailable JWKS providers so requests for an affected issuer fail closed without making
  the gateway unready for healthy issuers; failed JWKS resources continue retrying.
- Added Kubernetes integration smoke coverage for issuer isolation and corrected agentgateway to
  load its generated configuration with the file-based CLI option.
- Removed environment-owned AWS, Ansible, host, and deployment configuration from the public
  product repository. Private infrastructure and environment policy now remain in external
  infrastructure and GitOps repositories.

## [0.2.1] - 2026-07-29

- Separated gateway authentication from downstream provider consent so Google Workspace and GitHub
  use the same explicit per-provider OAuth helper flow.
- Fixed generated Google Workspace tools to accept structured request bodies and improved upload
  handling and guidance.
- Added configured HOP-1 issuer introspection and exposed verified identity claims to YAML tool
  policies.
- Fixed HOP-1 protected-resource metadata to advertise the configured identity scopes, including
  consistent Docker Compose, Ansible, Helm, and local integration behavior.
- Added Helm rendering for front-door MCP authentication and aligned Helm chart release metadata
  with the source release.
- No data migration is required. Existing clients only need to reconnect if they cached invalid
  protected-resource metadata from an affected deployment.

## [0.2.0] - 2026-07-18

- Added optional official GitHub MCP backend bundling through the MCP-GW backend registry.
- Added GitHub OAuth connection routes, per-user GitHub token storage, OAuth status/start helper
  tools, and compatibility aliases for client-owned GitHub tool surfaces.
- Added exact-name shared backend federation support for agentgateway with `prefixMode: never`,
  allowing multiple MCP backends to share one `/mcp` route without forced prefixes.
- Added streamable HTTP/SSE tool-list merging for the GitHub wrapper so local OAuth helper tools
  remain advertised after GitHub is connected.
- Added generic provider connection flow documentation for clients that integrate with MCP-GW
  without a bundled application control plane.
- Pinned the required project-maintained agentgateway build containing multi-provider MCP
  authentication and exact-name routing support.
- Improved DEV, Compose, Kubernetes, and local smoke-test coverage for optional GitHub and
  federated backend deployments.

## [0.1.0] - 2026-07-08

- Initial public OSS release foundation for MCP Gateway.
- Google Workspace MCP wrapper with per-user Google OAuth token storage.
- Agentgateway front door for remote MCP authentication and protected-resource metadata.
- Docker Compose, AWS DEV Compose host, Terraform, Ansible, Helm, Flux, and Argo deployment
  templates.
- Generated Google Workspace `gws_*` tool catalog with curated default service families.
- Optional Google Workspace YAML policy file and external OPA policy integration.

[Unreleased]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.12...HEAD
[0.8.12]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.11...v0.8.12
[0.8.11]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.10...v0.8.11
[0.8.10]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.9...v0.8.10
[0.8.9]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.8...v0.8.9
[0.8.8]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.7...v0.8.8
[0.8.7]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.2...v0.8.4
[0.8.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.5...v0.8.0
[0.7.5]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.7...v0.6.0
[0.5.7]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.11...v0.5.0
[0.4.11]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.10...v0.4.11
[0.4.10]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.9...v0.4.10
[0.4.9]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.12...v0.3.0
[0.2.12]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.11...v0.2.12
[0.2.11]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.10...v0.2.11
[0.2.10]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.9...v0.2.10
[0.2.9]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/apelogic-ai/mcp-gw/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/apelogic-ai/mcp-gw/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/apelogic-ai/mcp-gw/releases/tag/v0.1.0
