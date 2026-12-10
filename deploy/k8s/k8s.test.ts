import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parse, parseAllDocuments } from "yaml";

import {
  CANONICAL_PUBLIC_IPV4_HOSTS,
  NONCANONICAL_WHATWG_IPV4_HOSTS,
  NONPUBLIC_SPECIAL_USE_IPV4_HOSTS,
} from "../../shared/oauth/public-host-fixtures";
import {
  isLiveToolCatalog,
  loadGenericToolSource,
  parseGenericToolCatalog,
  parseGenericWrapperDescriptor,
} from "../../servers/generic-wrapper/src/descriptor";

const INVALID_PUBLIC_IPV4_HOSTS = [
  ...NONCANONICAL_WHATWG_IPV4_HOSTS,
  ...NONPUBLIC_SPECIAL_USE_IPV4_HOSTS,
];
const VALID_STATIC_CLIENT = {
  clientId: "browser-client",
  redirectUris: ["https://client.example.com/callback"],
  clientUri: "https://client.example.com/app",
  scopes: ["mcp"],
};
const HELM_PROCESS_TIMEOUT_MS = 2_000;
const HELM_PROCESS_MAX_BUFFER_BYTES = 1024 * 1024;
type BoundedProcessResult = {
  stdout: Bun.SyncSubprocess<"pipe", "pipe">["stdout"];
  stderr: Bun.SyncSubprocess<"pipe", "pipe">["stderr"];
  exitCode: number | null;
  signalCode: string | null;
};

describe("Kubernetes production chart", () => {
  test("keeps the existing production-bundle manifest contract identical", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);

    expect(manifestGoldenDigest(rendered)).toBe(
      "052147b742476f3c33b8222a200c8b97c7a0b9cd849e3b620befb9d3a18948c4",
    );
  });

  test("declares Kubernetes 1.32 as the minimum supported version", () => {
    const unsupported = helmTemplateResult(["--kube-version", "1.31.9"]);

    assertHelmRejected(unsupported);
    expect(unsupported.stderr.toString()).toContain(">=1.32.0-0");
    expect(helmTemplate(["--kube-version", "1.32.0"])).toBeString();
    expect(helmTemplate(["--kube-version", "1.33.0-rc.1"])).toBeString();
  });

  test("ships wrapper images with a numeric non-root runtime user", async () => {
    const dockerfiles = await Promise.all([
      Bun.file("servers/google-workspace/wrapper/Dockerfile").text(),
      Bun.file("servers/github-mcp/wrapper/Dockerfile").text(),
      Bun.file("servers/generic-wrapper/Dockerfile").text(),
    ]);

    for (const dockerfile of dockerfiles) {
      expect(dockerfile).toContain("USER 10001:10001");
      expect(dockerfile).toContain("HOME=/tmp");
    }
  });

  test("renders no workloads or identity choices by default", async () => {
    const rendered = helmTemplate();
    const values = await Bun.file("deploy/k8s/chart/values.yaml").text();

    expect(rendered).not.toContain("kind: Deployment");
    expect(rendered).not.toContain("kind: Job");
    expect(rendered).not.toContain("name: mcp-gateway-google-workspace");
    expect(rendered).not.toContain("name: mcp-gateway-db-mcp");
    expect(rendered).not.toContain("name: mcp-gateway-github-mcp");
    expect(rendered).not.toContain("name: mcp-gateway-governed-cli");
    expect(rendered).not.toContain("kind: ExternalSecret");
    expect(rendered).not.toContain("kind: HorizontalPodAutoscaler");
    expect(rendered).not.toContain("kind: PodDisruptionBudget");
    expect(rendered).not.toContain("kind: Ingress");
    expect(rendered).not.toContain("kind: HTTPRoute");
    expect(values).not.toMatch(/^\s+issuer:\s+https?:/m);
    expect(values).not.toMatch(/^\s+audiences:\s*$/m);
    expect(values).not.toMatch(/^\s+jwksUrl:\s+/m);
    expect(values).not.toMatch(/^\s+allowedAlgorithms:\s*$/m);
    expect(rendered).not.toMatch(/apelogic\.io/i);
    expect(rendered).not.toMatch(new RegExp(["arn", "aws"].join(":"), "i"));
    expect(rendered).not.toMatch(/\.dkr\.ecr\./i);
    expect(rendered).not.toContain("MCP_BROKER_");
    expect(rendered).not.toContain("broker-signing-keyring");
    expect(rendered).not.toContain("/var/run/secrets/mcp-gateway/broker");
    expect(values).toMatch(/^wrappers: \[\]$/m);
    expect(rendered).not.toContain("generic-wrapper");
  });

  test("routes opt-in governed CLI ingress directly to its Service", () => {
    const rendered = helmTemplate(governedCliArgs());
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-governed-cli");
    const service = renderedResource(rendered, "Service", "mcp-gateway-governed-cli");
    const policy = renderedResource(rendered, "NetworkPolicy", "mcp-gateway-governed-cli");
    const ingress = renderedResource(rendered, "Ingress", "mcp-gateway-governed-cli");

    expect(deployment).toContain("automountServiceAccountToken: false");
    expect(deployment).toContain("name: GOVERNED_CLI_KUBECONFIG");
    expect(deployment).toContain("/var/run/secrets/mcp-gateway/governed-cli/kubeconfig");
    expect(deployment).toContain("secretName: runner-kubeconfig");
    expect(deployment).toContain("key: kubeconfig");
    expect(deployment).toContain("defaultMode: 0440");
    expect(service).toContain("targetPort: http");
    expect(policy).toContain("kubernetes.io/metadata.name: ingress-nginx");
    expect(policy).toContain("app.kubernetes.io/component: controller");
    expect(ingress).toContain("path: /cli");
    expect(ingress).toContain("pathType: Prefix");
    expect(ingress).toContain("name: mcp-gateway-governed-cli");
    expect(ingress).not.toContain("agentgateway");
    expect(rendered).not.toContain("kind: HTTPRoute");
  });

  test("routes opt-in governed CLI HTTPRoute directly to its Service", () => {
    const rendered = helmTemplate([
      ...governedCliArgs(),
      "--set",
      "governedCli.ingress.enabled=false",
      "--set",
      "governedCli.gatewayApi.httpRoute.enabled=true",
      "--set-string",
      "governedCli.gatewayApi.httpRoute.hostname=mcp.example.com",
      "--set-json",
      'governedCli.gatewayApi.httpRoute.parentRefs=[{"name":"public-gateway","namespace":"gateway-system","sectionName":"https"}]',
    ]);
    const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-governed-cli");

    expect(rendered).not.toContain("kind: Ingress");
    expect(route).toContain("name: public-gateway");
    expect(route).toContain("type: PathPrefix");
    expect(route).toContain("value: /cli");
    expect(route).toContain("name: mcp-gateway-governed-cli");
    expect(route).not.toContain("agentgateway");
  });

  test("renders governed CLI by tag when its digest is empty", () => {
    const digest = `sha256:${"d".repeat(64)}`;
    const digestRendered = helmTemplate(governedCliArgs());
    const tagRendered = helmTemplate([
      ...governedCliArgs(),
      "--set-string",
      "governedCli.image.digest=",
      "--set-string",
      "governedCli.image.tag=0.8.11",
    ]);

    expect(digestRendered).toContain(`mcp-gw-governed-cli@${digest}`);
    expect(tagRendered).toContain("mcp-gw-governed-cli:0.8.11");
  });

  test("rejects incomplete or conflicting governed CLI wiring", () => {
    const disabledRoute = helmTemplateResult([
      "--set",
      "governedCli.gatewayApi.httpRoute.enabled=true",
    ]);
    assertHelmRejected(disabledRoute);
    expect(disabledRoute.stderr.toString()).toContain("requires governedCli.enabled=true");

    for (const [name, overrides] of [
      [
        "neither tag nor digest",
        ["--set-string", "governedCli.image.digest=", "--set-string", "governedCli.image.tag="],
      ],
      ["missing kubeconfig", ["--set-string", "governedCli.kubeconfigSecretRef.name="]],
      ["missing ingress peer", ["--set-json", "governedCli.networkPolicy.ingressPeers=[]"]],
      ["missing issuer", ["--set-json", "hop1.issuers=[]"]],
      [
        "both route kinds",
        [
          "--set",
          "governedCli.gatewayApi.httpRoute.enabled=true",
          "--set-string",
          "governedCli.gatewayApi.httpRoute.hostname=mcp.example.com",
          "--set-json",
          'governedCli.gatewayApi.httpRoute.parentRefs=[{"name":"public-gateway"}]',
        ],
      ],
      [
        "incomplete HTTPRoute",
        [
          "--set",
          "governedCli.ingress.enabled=false",
          "--set",
          "governedCli.gatewayApi.httpRoute.enabled=true",
        ],
      ],
    ] as const) {
      const result = helmTemplateResult([...governedCliArgs(), ...overrides]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), name).toMatch(/governedCli|values don't meet/i);
    }
  });

  test("routes AgentGateway through a shared Gateway with a stream timeout and named database key", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--set",
      "agentgateway.gatewayApi.httpRoute.enabled=true",
      "--set-string",
      "agentgateway.gatewayApi.httpRoute.hostname=mcp.example.com",
      "--set-json",
      'agentgateway.gatewayApi.httpRoute.parentRefs=[{"name":"shared-gateway","namespace":"gateway-system","sectionName":"https"}]',
      "--set-string",
      "agentgateway.gatewayApi.httpRoute.timeouts.request=0s",
      "--set",
      "dbMcp.enabled=true",
      "--set-string",
      "dbMcp.secretRef.name=runtime-secrets",
      "--set-string",
      "dbMcp.databaseUrl.secretKey=database-url",
    ]);
    const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway");
    const database = renderedResource(rendered, "Deployment", "mcp-gateway-db-mcp");

    expect(rendered).not.toContain("kind: Ingress");
    expect(route).toContain("name: shared-gateway");
    expect(route).toContain("namespace: gateway-system");
    expect(route).toContain("sectionName: https");
    expect(route).toContain('value: "/mcp"');
    expect(route).toContain('value: "/.well-known/oauth-protected-resource/mcp"');
    expect(route).toContain("request: 0s");
    expect(database).toContain("name: DB_MCP_DSN");
    expect(database).toContain("name: runtime-secrets");
    expect(database).toContain("key: database-url");
    expect(database).not.toContain("envFrom:");
  });

  test("keeps provider callback routing byte-identical when disabled", () => {
    const args = [
      ...providerCallbackRouteArgs(),
      "--set",
      "googleWorkspace.enabled=true",
      "--set-string",
      "googleWorkspace.secretRef.name=mcp-runtime",
      "--set",
      "githubWrapper.enabled=true",
      "--set-string",
      "githubWrapper.secretRef.name=mcp-runtime",
    ];
    const implicitDefault = helmTemplate(args);
    const explicitDefault = helmTemplate([
      ...args,
      "--set",
      "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=false",
    ]);

    expect(explicitDefault).toBe(implicitDefault);
    expect(implicitDefault).not.toContain("/oauth/google/callback");
    expect(implicitDefault).not.toContain("/oauth/github/callback");
  });

  test.each([
    [
      "Google Workspace",
      [
        "--set",
        "googleWorkspace.enabled=true",
        "--set-string",
        "googleWorkspace.secretRef.name=mcp-runtime",
      ],
      "/oauth/google/callback",
      "mcp-gateway-google-workspace",
      "/oauth/github/callback",
    ],
    [
      "GitHub",
      [
        "--set",
        "githubWrapper.enabled=true",
        "--set-string",
        "githubWrapper.secretRef.name=mcp-runtime",
      ],
      "/oauth/github/callback",
      "mcp-gateway-github-wrapper",
      "/oauth/google/callback",
    ],
  ])(
    "renders only the enabled %s provider callback on the shared HTTPRoute",
    (_provider, providerArgs, callbackPath, serviceName, disabledCallbackPath) => {
      const rendered = helmTemplate([
        ...providerCallbackRouteArgs(),
        "--set",
        "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
        ...providerArgs,
      ]);
      const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway");

      expect(route).toContain("name: shared-gateway");
      expect(route).toContain("namespace: gateway-system");
      expect(route).toContain("sectionName: https");
      expect(route).toContain('"mcp.example.com"');
      expect(route).toContain(`value: "${callbackPath}"`);
      expect(route).toContain(`name: ${serviceName}`);
      expect(route).not.toContain(disabledCallbackPath);
      expect(countOccurrences(route, "type: Exact")).toBe(1);
      expect(countOccurrences(route, "request: 0s")).toBe(2);
      for (const operation of ["start", "status", "disconnect"]) {
        expect(route).not.toContain(`/oauth/google/${operation}`);
        expect(route).not.toContain(`/oauth/github/${operation}`);
      }
    },
  );

  test("renders the callback of each per-user OAuth wrapper on the shared HTTPRoute", () => {
    const [staticWrapper] = genericWrappers();
    const wrapperArgs = [
      ...providerCallbackRouteArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([genericOAuthWrapper("search", "search", "search-provider"), staticWrapper])}`,
    ];
    const rendered = helmTemplate([
      ...wrapperArgs,
      "--set",
      "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
    ]);
    const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway");

    expect(route).toContain(
      [
        "    - matches:",
        "        - path:",
        "            type: Exact",
        '            value: "/oauth/search-provider/callback"',
        "      timeouts:",
        "        request: 0s",
        "      backendRefs:",
        "        - name: mcp-gateway-generic-wrapper-search",
        "          port: 8080",
      ].join("\n"),
    );
    expect(route).not.toContain("mcp-gateway-generic-wrapper-public-search");
    expect(countOccurrences(route, "type: Exact")).toBe(1);
    for (const operation of ["start", "status", "disconnect"]) {
      expect(route).not.toContain(`/oauth/search-provider/${operation}`);
    }

    const callbacksDisabled = renderedResource(
      helmTemplate(wrapperArgs),
      "HTTPRoute",
      "mcp-gateway-agentgateway",
    );
    expect(callbacksDisabled).not.toContain("/oauth/search-provider/callback");
    expect(callbacksDisabled).not.toContain("mcp-gateway-generic-wrapper-search");
  });

  test("renders no callback route for a wrapper without per-user OAuth", () => {
    const route = renderedResource(
      helmTemplate([
        ...providerCallbackRouteArgs(),
        "--set",
        "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
        "--set-json",
        `wrappers=${JSON.stringify(genericWrappers())}`,
      ]),
      "HTTPRoute",
      "mcp-gateway-agentgateway",
    );

    expect(route).not.toContain("type: Exact");
    expect(route).not.toContain("generic-wrapper");
    expect(route).not.toContain("/callback");
  });

  test("rejects provider callback routing without the shared AgentGateway HTTPRoute", () => {
    const result = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--set",
      "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain(
      "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled requires agentgateway.gatewayApi.httpRoute.enabled=true",
    );
  });

  test("rejects private provider lifecycle paths on the callback-enabled public route", () => {
    for (const path of [
      "/oauth/google/start",
      "/oauth/google/status",
      "/oauth/google/disconnect",
      "/oauth/github/start",
      "/oauth/github/status",
      "/oauth/github/disconnect",
    ]) {
      const result = helmTemplateResult([
        ...providerCallbackRouteArgs(),
        "--set",
        "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
        "--set-json",
        `agentgateway.ingress.paths=["/mcp","${path}"]`,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString(), path).toContain(
        "provider lifecycle paths must use chart-managed exact routes",
      );
    }
  });

  test("rejects a broker-owned Google callback that duplicates the provider callback route", () => {
    const result = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set",
      "agentgateway.ingress.enabled=false",
      "--set",
      "agentgateway.gatewayApi.httpRoute.enabled=true",
      "--set",
      "agentgateway.gatewayApi.httpRoute.providerCallbacks.enabled=true",
      "--set-string",
      "agentgateway.gatewayApi.httpRoute.hostname=mcp.example.com",
      "--set-json",
      'agentgateway.gatewayApi.httpRoute.parentRefs=[{"name":"shared-gateway"}]',
      "--set",
      "agentgateway.gatewayApi.brokerHttpRoute.enabled=true",
      "--set-json",
      'agentgateway.gatewayApi.brokerHttpRoute.parentRefs=[{"name":"shared-gateway"}]',
      "--set-string",
      "googleWorkspace.authorizationBroker.googleCallbackUri=https://mcp.example.com/oauth/google/callback",
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain(
      "googleWorkspace.authorizationBroker.googleCallbackUri must not overlap the chart-managed Google provider callback",
    );
  });

  test("keeps public GitHub lifecycle routing byte-identical when disabled", () => {
    const args = [
      ...providerCallbackRouteArgs(),
      "--set",
      "githubWrapper.enabled=true",
      "--set-string",
      "githubWrapper.secretRef.name=mcp-runtime",
    ];
    const implicitDefault = helmTemplate(args);
    const explicitDefault = helmTemplate([
      ...args,
      "--set",
      "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=false",
    ]);

    expect(explicitDefault).toBe(implicitDefault);
    expect(implicitDefault).not.toContain("/oauth/github/start");
    expect(implicitDefault).not.toContain("/connections/github/status");
    expect(implicitDefault).not.toContain("/oauth/github/disconnect");
  });

  test("routes only the three exact public GitHub lifecycle paths to its wrapper", () => {
    const rendered = helmTemplate([
      ...providerCallbackRouteArgs(),
      "--set",
      "githubWrapper.enabled=true",
      "--set-string",
      "githubWrapper.secretRef.name=mcp-runtime",
      "--set",
      "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true",
    ]);
    const route = parse(renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway")) as {
      spec: {
        hostnames: string[];
        parentRefs: Record<string, string>[];
        rules: Array<{
          matches: Array<{ path: { type: string; value: string } }>;
          timeouts?: { request?: string };
          backendRefs: Array<{ name: string; port: number }>;
        }>;
      };
    };
    const lifecycleRules = route.spec.rules.filter((rule) =>
      rule.backendRefs.some((backend) => backend.name === "mcp-gateway-github-wrapper"),
    );

    expect(route.spec.hostnames).toEqual(["mcp.example.com"]);
    expect(route.spec.parentRefs).toEqual([
      { name: "shared-gateway", namespace: "gateway-system", sectionName: "https" },
    ]);
    expect(lifecycleRules).toEqual([
      {
        matches: [
          { path: { type: "Exact", value: "/oauth/github/start" } },
          { path: { type: "Exact", value: "/connections/github/status" } },
          { path: { type: "Exact", value: "/oauth/github/disconnect" } },
        ],
        timeouts: { request: "0s" },
        backendRefs: [{ name: "mcp-gateway-github-wrapper", port: 8080 }],
      },
    ]);
    expect(rendered).not.toContain("/oauth/google/start");
    expect(rendered).not.toContain("/connections/google/status");
    expect(rendered).not.toContain("/oauth/google/disconnect");
    expect(rendered).not.toContain("/oauth/github/status");
  });

  test.each([
    {
      label: "shared HTTPRoute disabled",
      args: [
        "--values",
        "deploy/k8s/examples/values-k8s-smoke.yaml",
        "--set",
        "githubWrapper.enabled=true",
        "--set-string",
        "githubWrapper.secretRef.name=mcp-runtime",
      ],
      expected:
        "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled requires agentgateway.gatewayApi.httpRoute.enabled=true",
    },
    {
      label: "GitHub wrapper disabled",
      args: providerCallbackRouteArgs(),
      expected:
        "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled requires githubWrapper.enabled=true",
    },
  ])("rejects public GitHub lifecycle routing with $label", ({ args, expected }) => {
    const result = helmTemplateResult([
      ...args,
      "--set",
      "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true",
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain(expected);
  });

  test("rejects configurable or extra public lifecycle paths", () => {
    const configurablePath = helmTemplateResult([
      ...providerCallbackRouteArgs(),
      "--set",
      "githubWrapper.enabled=true",
      "--set-string",
      "githubWrapper.secretRef.name=mcp-runtime",
      "--set",
      "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true",
      "--set-string",
      "agentgateway.gatewayApi.httpRoute.githubLifecycle.path=/oauth/github/other",
    ]);
    assertHelmRejected(configurablePath);
    expect(configurablePath.stderr.toString()).toContain("path");
    expect(configurablePath.stderr.toString()).toContain("not allowed");

    for (const path of [
      "/oauth/google/start",
      "/oauth/google/status",
      "/oauth/google/disconnect",
      "/connections/google/status",
      "/oauth/github/status",
      "/connections/github/start",
      "/connections/github/disconnect",
    ]) {
      const result = helmTemplateResult([
        ...providerCallbackRouteArgs(),
        "--set",
        "githubWrapper.enabled=true",
        "--set-string",
        "githubWrapper.secretRef.name=mcp-runtime",
        "--set",
        "agentgateway.gatewayApi.httpRoute.githubLifecycle.enabled=true",
        "--set-json",
        `agentgateway.ingress.paths=["/mcp","${path}"]`,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString(), path).toContain(
        "provider lifecycle paths must use chart-managed exact routes",
      );
    }
  });

  test("rejects incomplete shared routes and ambiguous named database keys", () => {
    const routeBase = [
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--set",
      "agentgateway.gatewayApi.httpRoute.enabled=true",
    ];
    const databaseBase = [
      "--set",
      "dbMcp.enabled=true",
      "--set-string",
      "dbMcp.databaseUrl.secretKey=database-url",
    ];

    for (const [label, args] of [
      ["missing route coordinates", routeBase],
      [
        "invalid request timeout",
        [
          ...routeBase,
          "--set-string",
          "agentgateway.gatewayApi.httpRoute.hostname=mcp.example.com",
          "--set-json",
          'agentgateway.gatewayApi.httpRoute.parentRefs=[{"name":"shared-gateway"}]',
          "--set-string",
          "agentgateway.gatewayApi.httpRoute.timeouts.request=never",
        ],
      ],
      ["missing Secret name", databaseBase],
      [
        "duplicate database environment source",
        [
          ...databaseBase,
          "--set-string",
          "dbMcp.secretRef.name=runtime-secrets",
          "--set-json",
          'dbMcp.secretRef.envKeys=["DB_MCP_DSN"]',
        ],
      ],
    ] as const) {
      const result = helmTemplateResult([...args]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), label).toMatch(
        /gatewayApi|timeout|database|Secret|values don't meet/i,
      );
    }
  });

  test("renders opt-in generic wrappers and registers matching AgentGateway targets", () => {
    const rendered = helmTemplate(genericWrapperArgs());
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );

    for (const name of ["public-search", "private-search"]) {
      const component = `generic-wrapper-${name}`;
      const deployment = renderedResource(rendered, "Deployment", `mcp-gateway-${component}`);
      expect(renderedResource(rendered, "Service", `mcp-gateway-${component}`)).toContain(
        "targetPort: http",
      );
      expect(renderedResource(rendered, "NetworkPolicy", `mcp-gateway-${component}`)).toContain(
        "app.kubernetes.io/component: agentgateway",
      );
      const config = renderedResource(rendered, "ConfigMap", `mcp-gateway-${component}-config`);
      expect(config).toContain("mcp-gateway.generic-wrapper/v1");
      expect(config).toContain("mcp-gateway.generic-catalog/v1");
      const configObject = parseAllDocuments(rendered)
        .map((document) => document.toJSON() as Record<string, unknown>)
        .find(
          (resource) =>
            resource.kind === "ConfigMap" &&
            (resource.metadata as { name?: string } | undefined)?.name ===
              `mcp-gateway-${component}-config`,
        );
      const data = configObject?.data as Record<string, string> | undefined;
      const descriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));
      expect(() =>
        parseGenericToolCatalog(parse(data?.["catalog.yaml"] ?? ""), descriptor.toolPrefix),
      ).not.toThrow();
      expect(deployment).toContain("GENERIC_WRAPPER_DESCRIPTOR_PATH");
      expect(deployment).toContain("path: /health/live");
      expect(deployment).toContain("path: /health/ready");
      expect(deployment).toContain(
        "ghcr.io/apelogic-ai/mcp-gw-generic-wrapper@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );
      expect(gatewayConfig).toContain(`name: ${name}`);
      expect(gatewayConfig).toContain(`http://mcp-gateway-${component}:8080/mcp`);
    }

    const publicDeployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-generic-wrapper-public-search",
    );
    expect(publicDeployment).not.toContain("secretKeyRef:");
    expect(publicDeployment).not.toContain("name: upstream");

    const privateDeployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-generic-wrapper-private-search",
    );
    expect(privateDeployment).toContain("name: SEARCH_API_KEY");
    expect(privateDeployment).toContain("name: hosted-search-credentials");
    expect(privateDeployment).toContain("name: upstream");
    expect(privateDeployment).toContain(
      "registry.example.com/reference/search@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
  });

  test("enforces Task-approved tools by default with one explicit legacy-token opt-out", () => {
    const production = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);
    for (const name of ["mcp-gateway-google-workspace", "mcp-gateway-github-wrapper"]) {
      expect(
        deploymentEnvValue(
          renderedResource(production, "Deployment", name),
          "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
        ),
      ).toBe("false");
    }

    const optedOut = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "taskToolAuthorization.allowLegacyUnscopedTaskTokens=true",
    ]);
    for (const name of ["mcp-gateway-google-workspace", "mcp-gateway-github-wrapper"]) {
      expect(
        deploymentEnvValue(
          renderedResource(optedOut, "Deployment", name),
          "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
        ),
      ).toBe("true");
    }

    const generic = helmTemplate([
      ...genericWrapperArgs(),
      "--set",
      "taskToolAuthorization.allowLegacyUnscopedTaskTokens=true",
    ]);
    expect(
      deploymentEnvValue(
        renderedResource(generic, "Deployment", "mcp-gateway-generic-wrapper-public-search"),
        "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
      ),
    ).toBe("true");

    const genericDefault = helmTemplate(genericWrapperArgs());
    expect(
      deploymentEnvValue(
        renderedResource(genericDefault, "Deployment", "mcp-gateway-generic-wrapper-public-search"),
        "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
      ),
    ).toBe("false");

    const wrappedDb = helmTemplate([
      ...dbMcpWrappedArgs(),
      "--set",
      "taskToolAuthorization.allowLegacyUnscopedTaskTokens=true",
    ]);
    expect(
      deploymentEnvValue(
        renderedResource(wrappedDb, "Deployment", "mcp-gateway-db-mcp"),
        "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
      ),
    ).toBe("true");

    const wrappedDbDefault = helmTemplate(dbMcpWrappedArgs());
    expect(
      deploymentEnvValue(
        renderedResource(wrappedDbDefault, "Deployment", "mcp-gateway-db-mcp"),
        "MCP_GW_ALLOW_LEGACY_UNSCOPED_TASK_TOKENS",
      ),
    ).toBe("false");

    const invalid = helmTemplateResult([
      "--set-string",
      "taskToolAuthorization.allowLegacyUnscopedTaskTokens=yes",
    ]);
    assertHelmRejected(invalid);
    expect(invalid.stderr.toString()).toContain("allowLegacyUnscopedTaskTokens");
  });

  test("keeps db-mcp direct by default and renders its wrapper only when explicitly enabled", () => {
    const direct = helmTemplate(dbMcpArgs());
    const directDeployment = renderedResource(direct, "Deployment", "mcp-gateway-db-mcp");
    const directService = renderedResource(direct, "Service", "mcp-gateway-db-mcp");
    expect(directDeployment).not.toContain("name: generic-wrapper");
    expect(direct).not.toContain("mcp-gateway-db-mcp-wrapper-config");
    expect(directService).toContain("targetPort: http");

    const wrapped = helmTemplate(dbMcpWrappedArgs());
    const deployment = renderedResource(wrapped, "Deployment", "mcp-gateway-db-mcp");
    const service = renderedResource(wrapped, "Service", "mcp-gateway-db-mcp");
    const networkPolicy = renderedResource(wrapped, "NetworkPolicy", "mcp-gateway-db-mcp");
    const config = renderedResource(wrapped, "ConfigMap", "mcp-gateway-db-mcp-wrapper-config");
    const configObject = parseAllDocuments(wrapped)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "ConfigMap" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-db-mcp-wrapper-config",
      );
    const data = configObject?.data as Record<string, string> | undefined;
    const descriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));
    const catalog = parseGenericToolCatalog(
      parse(data?.["catalog.yaml"] ?? ""),
      descriptor.toolPrefix,
    );

    expect(config).toContain("mcp-gateway.generic-wrapper/v1");
    expect(descriptor.upstream).toEqual({
      transport: "http",
      url: "http://127.0.0.1:8080/mcp",
    });
    expect(descriptor.credential).toEqual({ mode: "none" });
    expect(catalog.tools.map((tool) => tool.exposedName)).toEqual(["db_protocol"]);
    expect(deployment).toContain("name: generic-wrapper");
    expect(deployment).toContain("GENERIC_WRAPPER_DESCRIPTOR_PATH");
    expect(deployment).toContain("containerPort: 8081");
    expect(deployment).toContain(
      `ghcr.io/apelogic-ai/mcp-gw-generic-wrapper@sha256:${"c".repeat(64)}`,
    );
    expect(service).toContain("targetPort: wrapper-http");
    expect(networkPolicy).toContain("port: 8081");
    expect(networkPolicy).not.toContain("port: 8080");
  });

  test("rejects incomplete or ambiguous db-mcp wrapper configurations", () => {
    const wrapper = dbMcpWrapper();
    const cases = [
      {
        label: "unpinned image",
        wrapper: { ...wrapper, image: { repository: "example.com/generic-wrapper" } },
        expected: /digest/,
      },
      {
        label: "empty catalog",
        wrapper: { ...wrapper, catalog: { catalogId: "", tools: [] } },
        expected: /catalog/,
      },
      {
        label: "colliding port",
        wrapper: { ...wrapper, port: 8080 },
        expected: /port/,
      },
      {
        label: "unbounded principal share",
        wrapper: {
          ...wrapper,
          sessions: { maxTotal: 2, maxPerPrincipal: 3, idleTtlMs: 1_800_000 },
        },
        expected: /maxPerPrincipal/,
      },
      {
        label: "unwritable audit path",
        wrapper: { ...wrapper, audit: { jsonlPath: "/var/log/mcp-gw/audit.jsonl" } },
        expected: /jsonlPath|pattern/,
      },
    ];

    for (const fixture of cases) {
      const result = helmTemplateResult([
        ...dbMcpArgs(),
        "--set-json",
        `dbMcp.wrapper=${JSON.stringify(fixture.wrapper)}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), fixture.label).toMatch(fixture.expected);
    }

    const parentDisabled = helmTemplateResult([
      "--set-json",
      `dbMcp.wrapper=${JSON.stringify(wrapper)}`,
    ]);
    assertHelmRejected(parentDisabled);
    expect(parentDisabled.stderr.toString()).toContain(
      "dbMcp.wrapper.enabled requires dbMcp.enabled=true",
    );
  });

  test("renders the public generic wrapper example", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-generic-wrappers.example.yaml",
    ]);

    expect(rendered).toContain("mcp-gateway-generic-wrapper-public-reference");
    expect(rendered).toContain("mcp-gateway-generic-wrapper-hosted-search");
    expect(rendered).toContain("name: HOSTED_SEARCH_API_KEY");
    expect(rendered).not.toContain("<provider-api-key>");
  });

  test("renders the opt-in wrapped db-mcp example", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-db-mcp-wrapped.example.yaml",
    ]);

    expect(rendered).toContain("name: mcp-gateway-db-mcp-wrapper-config");
    expect(rendered).toContain("name: generic-wrapper");
    expect(renderedResource(rendered, "Service", "mcp-gateway-db-mcp")).toContain(
      "targetPort: wrapper-http",
    );
  });

  describe("shared generic-wrapper image", () => {
    const repository = "registry.example.com/platform/mcp-gw-generic-wrapper";
    const shared = `sha256:${"b".repeat(64)}`;
    const sharedArgs = (image: Record<string, string>) =>
      Object.entries(image).flatMap(([key, value]) => [
        "--set-string",
        `genericWrapper.image.${key}=${value}`,
      ]);
    const withoutImage = () => {
      const [wrapper] = genericWrappers();
      const { image: _image, ...rest } = wrapper!;
      return rest;
    };
    const wrapperImageLines = (wrappers: unknown[], extraArgs: string[] = []) => {
      const rendered = helmTemplate([
        ...genericWrapperBaseArgs(),
        ...extraArgs,
        "--set-json",
        `wrappers=${JSON.stringify(wrappers)}`,
      ]);
      const name = String((wrappers[0] as { name: string }).name);
      return renderedResource(rendered, "Deployment", `mcp-gateway-generic-wrapper-${name}`)
        .split("\n")
        .filter((line) => line.trim().startsWith("image:"));
    };

    test("keeps a wrapper's own image even when a shared image is set", () => {
      const [wrapper] = genericWrappers();
      const own = wrapperImageLines([wrapper]);
      expect(own).toEqual([
        expect.stringContaining(`mcp-gw-generic-wrapper@sha256:${"a".repeat(64)}`),
      ]);
      expect(
        wrapperImageLines([wrapper], sharedArgs({ repository, tag: "0.8.6", digest: shared })),
      ).toEqual(own);
    });

    test("runs a wrapper without its own image from the shared image, by digest", () => {
      expect(
        wrapperImageLines(
          [withoutImage()],
          sharedArgs({ repository, tag: "0.8.6", digest: shared }),
        ),
      ).toEqual([expect.stringContaining(`image: ${repository}@${shared}`)]);
    });

    // A plain chart version bump moves the wrapper: with nothing set, it runs the release's own image.
    test("runs a wrapper without its own image from the released image when nothing is set", async () => {
      const released = "ghcr.io/apelogic-ai/mcp-gw-generic-wrapper";
      const { appVersion } = parse(await Bun.file("deploy/k8s/chart/Chart.yaml").text()) as {
        appVersion: string;
      };
      expect(wrapperImageLines([withoutImage()])).toEqual([
        expect.stringContaining(`image: ${released}:${appVersion}`),
      ]);
      // A mirror named once keeps following the chart's version.
      expect(wrapperImageLines([withoutImage()], sharedArgs({ repository }))).toEqual([
        expect.stringContaining(`image: ${repository}:${appVersion}`),
      ]);
      // A tag is used when there is no digest, and a digest wins over both.
      expect(wrapperImageLines([withoutImage()], sharedArgs({ repository, tag: "0.8.6" }))).toEqual(
        [expect.stringContaining(`image: ${repository}:0.8.6`)],
      );
      expect(wrapperImageLines([withoutImage()], sharedArgs({ digest: shared }))).toEqual([
        expect.stringContaining(`image: ${released}@${shared}`),
      ]);
    });

    test("refuses a shared image with a malformed digest or an emptied repository", () => {
      for (const [label, image, expected] of [
        ["malformed digest", { repository, tag: "0.8.6", digest: "sha256:not-a-digest" }, "digest"],
        [
          "emptied repository",
          { repository: "", digest: shared },
          "genericWrapper.image.repository",
        ],
      ] as const) {
        const result = helmTemplateResult([
          ...genericWrapperBaseArgs(),
          ...sharedArgs(image),
          "--set-json",
          `wrappers=${JSON.stringify([withoutImage()])}`,
        ]);
        assertHelmRejected(result);
        expect(result.stderr.toString(), label).toContain(expected);
      }
    });

    test("refuses unknown shared image fields", () => {
      const result = helmTemplateResult([
        ...genericWrapperBaseArgs(),
        "--set-string",
        "genericWrapper.image.registry=registry.example.com",
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toContain("registry");
    });
  });

  // A release writes the digest of each image it published into the packaged chart, keyed by repository.
  // An install that follows the chart's version from that repository then runs by digest; anything an
  // install sets itself (a mirror, a tag, a digest) is used as it is.
  describe("release image digests", () => {
    const gateway = "ghcr.io/apelogic-ai/mcp-gw-agentgateway";
    const wrapper = "ghcr.io/apelogic-ai/mcp-gw-generic-wrapper";
    const gatewayDigest = `sha256:${"c".repeat(64)}`;
    const wrapperDigest = `sha256:${"d".repeat(64)}`;
    const released = [
      "--set-json",
      `releaseImageDigests=${JSON.stringify({ [gateway]: gatewayDigest, [wrapper]: wrapperDigest })}`,
    ];
    const withoutImage = () => {
      const [entry] = genericWrappers();
      const { image: _image, ...rest } = entry!;
      return rest;
    };
    const images = (extraArgs: string[] = []) => {
      const rendered = helmTemplate([
        ...genericWrapperBaseArgs(),
        ...extraArgs,
        "--set-json",
        `wrappers=${JSON.stringify([withoutImage()])}`,
      ]);
      const first = (kind: string, name: string) =>
        renderedResource(rendered, kind, name)
          .split("\n")
          .find((line) => line.trim().startsWith("image:"))!
          .trim();
      const entry = withoutImage() as { name: string };
      return {
        gateway: first("Deployment", "mcp-gateway-agentgateway"),
        wrapper: first("Deployment", `mcp-gateway-generic-wrapper-${entry.name}`),
      };
    };

    test("runs an image that follows the chart's version by the release's digest", () => {
      expect(images(released)).toEqual({
        gateway: `image: ${gateway}@${gatewayDigest}`,
        wrapper: `image: ${wrapper}@${wrapperDigest}`,
      });
    });

    test("renders as before when the chart carries no release digests", async () => {
      const { appVersion } = parse(await Bun.file("deploy/k8s/chart/Chart.yaml").text()) as {
        appVersion: string;
      };
      expect(images()).toEqual({
        gateway: `image: ${gateway}:${appVersion}`,
        wrapper: `image: ${wrapper}:${appVersion}`,
      });
    });

    test("leaves what an install sets itself alone: a tag, a mirror, a digest", async () => {
      const { appVersion } = parse(await Bun.file("deploy/k8s/chart/Chart.yaml").text()) as {
        appVersion: string;
      };
      const mirror = "registry.example.com/platform/mcp-gw-agentgateway";
      const own = `sha256:${"e".repeat(64)}`;
      expect(images([...released, "--set-string", "agentgateway.image.tag=0.8.6"]).gateway).toBe(
        `image: ${gateway}:0.8.6`,
      );
      expect(
        images([...released, "--set-string", `agentgateway.image.repository=${mirror}`]).gateway,
      ).toBe(`image: ${mirror}:${appVersion}`);
      expect(
        images([...released, "--set-string", `agentgateway.image.digest=${own}`]).gateway,
      ).toBe(`image: ${gateway}@${own}`);
      expect(images([...released, "--set-string", "genericWrapper.image.tag=0.8.6"]).wrapper).toBe(
        `image: ${wrapper}:0.8.6`,
      );
    });

    test("refuses a release digest that is not a sha256 digest", () => {
      const result = helmTemplateResult([
        ...genericWrapperBaseArgs(),
        "--set-json",
        `releaseImageDigests=${JSON.stringify({ [gateway]: "latest" })}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toContain("releaseImageDigests");
    });

    test("every container image in the chart goes through the shared image helpers", async () => {
      const templates = new Bun.Glob("deploy/k8s/chart/templates/**/*.yaml");
      const direct: string[] = [];
      for await (const file of templates.scan(".")) {
        for (const line of (await Bun.file(file).text()).split("\n")) {
          if (!/^\s*image:/.test(line)) continue;
          if (!/include "mcp-gateway\.(image|genericWrapperImage)"/.test(line)) {
            direct.push(`${file}: ${line.trim()}`);
          }
        }
      }
      expect(direct).toEqual([]);
    });
  });

  test("rejects unpinned and colliding generic wrapper definitions", () => {
    const wrappers = genericWrappers();
    const cases = [
      {
        label: "unpinned image",
        wrappers: [{ ...wrappers[0], image: { repository: "example.com/wrapper" } }],
        expected: "digest",
      },
      {
        label: "duplicate name",
        wrappers: [wrappers[0], { ...wrappers[1], name: wrappers[0]?.name }],
        expected: "names must be unique",
      },
      {
        label: "duplicate prefix",
        wrappers: [wrappers[0], { ...wrappers[1], toolPrefix: wrappers[0]?.toolPrefix }],
        expected: "toolPrefix values must be unique",
      },
    ];

    for (const testCase of cases) {
      const result = helmTemplateResult([
        ...genericWrapperBaseArgs(),
        "--set-json",
        `wrappers=${JSON.stringify(testCase.wrappers)}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), testCase.label).toContain(testCase.expected);
    }

    const builtInPrefixResult = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      "--set-json",
      'agentgateway.backends=[{"name":"github-mcp","enabled":true,"serviceName":"github-wrapper","port":8080,"path":"/mcp"}]',
      "--set-json",
      `wrappers=${JSON.stringify([{ ...wrappers[0], toolPrefix: "github" }])}`,
    ]);
    assertHelmRejected(builtInPrefixResult);
    expect(builtInPrefixResult.stderr.toString()).toContain(
      "toolPrefix github conflicts with an enabled built-in backend",
    );
  });

  test("honors generic wrapper workload controls without weakening owned configuration", () => {
    const [wrapper] = genericWrappers();
    const configured = {
      ...wrapper,
      serviceAccount: { create: false, name: "existing-generic-wrapper" },
      sessions: { maxTotal: 20, maxPerPrincipal: 3, idleTtlMs: 60_000 },
      securityContext: { readOnlyRootFilesystem: false, runAsUser: 10001 },
      probes: {
        liveness: {
          enabled: true,
          httpGet: { path: "/health/live", port: "http" },
          initialDelaySeconds: 3,
        },
        readiness: {
          enabled: true,
          httpGet: { path: "/health/ready", port: "http" },
          initialDelaySeconds: 1,
        },
      },
    };
    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([configured])}`,
    ]);
    const deployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-generic-wrapper-public-search",
    );

    expect(deployment).toContain("serviceAccountName: existing-generic-wrapper");
    expect(deployment).toContain("path: /health/live");
    expect(deployment).toContain("path: /health/ready");
    expect(rendered).not.toMatch(/kind: ServiceAccount[\s\S]*name: existing-generic-wrapper/);
    const deploymentObject = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "Deployment" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-generic-wrapper-public-search",
      );
    const containers = ((
      deploymentObject?.spec as { template?: { spec?: { containers?: unknown[] } } } | undefined
    )?.template?.spec?.containers ?? []) as Array<{ securityContext?: Record<string, unknown> }>;
    expect(containers[0]?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: false,
      runAsUser: 10001,
      capabilities: { drop: ["ALL"] },
    });
    const config = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-generic-wrapper-public-search-config",
    );
    expect(config).toContain("maxTotal: 20");
    expect(config).toContain("maxPerPrincipal: 3");
    expect(config).toContain("idleTtlMs: 60000");
  });

  test("rejects unsafe generic wrapper environment and session configurations", () => {
    const [wrapper] = genericWrappers();
    const cases = [
      {
        label: "owned variable in extraEnv",
        wrapper: {
          ...wrapper,
          extraEnv: [{ name: "HOP1_ISSUERS_JSON", value: "[]" }],
        },
        expected: "must not override chart-managed HOP1_ISSUERS_JSON",
      },
      {
        label: "owned variable in Secret",
        wrapper: {
          ...wrapper,
          secretRef: { name: "unsafe", envKeys: ["GENERIC_WRAPPER_DESCRIPTOR_PATH"] },
        },
        expected: "contains chart-managed variable GENERIC_WRAPPER_DESCRIPTOR_PATH",
      },
      {
        label: "duplicate Secret and extraEnv key",
        wrapper: {
          ...wrapper,
          credential: { mode: "static_secret", env: "SEARCH_API_KEY", header: "x-api-key" },
          secretRef: { name: "search", envKeys: ["SEARCH_API_KEY"] },
          extraEnv: [{ name: "SEARCH_API_KEY", value: "not-a-secret" }],
        },
        expected: "also set in extraEnv",
      },
      {
        label: "replicated stdio session state",
        wrapper: {
          ...wrapper,
          replicas: 2,
          upstream: { transport: "stdio", command: "/app/bin/reference-mcp", args: [] },
        },
        expected: "replicas",
      },
      {
        label: "credential-bearing upstream URL",
        wrapper: {
          ...wrapper,
          upstream: { transport: "http", url: "https://api-key@mcp.example.com/mcp" },
        },
        expected: "upstream URL must not contain credentials or a fragment",
      },
      {
        label: "per-principal session quota exceeds global cap",
        wrapper: {
          ...wrapper,
          sessions: { maxTotal: 2, maxPerPrincipal: 3 },
        },
        expected: "sessions.maxPerPrincipal must not exceed sessions.maxTotal",
      },
      {
        label: "credentialed stdio without injection target",
        wrapper: {
          ...wrapper,
          upstream: { transport: "stdio", command: "/app/bin/reference-mcp", args: [] },
          credential: { mode: "static_secret", env: "SEARCH_API_KEY", header: "x-api-key" },
          secretRef: { name: "search", envKeys: ["SEARCH_API_KEY"] },
        },
        expected: "credentialEnv",
      },
      {
        label: "external service account without a name",
        wrapper: {
          ...wrapper,
          serviceAccount: { create: false },
        },
        expected: "serviceAccount",
      },
      {
        label: "partial token exchange client credentials",
        wrapper: {
          ...wrapper,
          credential: {
            mode: "token_exchange",
            endpoint: "https://identity.example.com/oauth/token",
            audience: "https://mcp.example.com",
            clientIdEnv: "EXCHANGE_CLIENT_ID",
          },
          secretRef: { name: "exchange", envKeys: ["EXCHANGE_CLIENT_ID"] },
        },
        expected: "clientSecretEnv",
      },
    ];

    for (const testCase of cases) {
      const result = helmTemplateResult([
        ...genericWrapperBaseArgs(),
        "--set-json",
        `wrappers=${JSON.stringify([testCase.wrapper])}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), testCase.label).toContain(testCase.expected);
    }
  });

  test("rejects colliding generic OAuth providers and requires callback reachability", () => {
    const first = genericOAuthWrapper("search-one", "search_one", "search-provider");
    const second = genericOAuthWrapper("search-two", "search_two", "search-provider");
    const unavailableScope = genericOAuthWrapper(
      "search-scope",
      "search_scope",
      "search-scope-provider",
    );
    const unavailableCatalog = unavailableScope.catalog as {
      catalogId: string;
      tools: Array<Record<string, unknown>>;
    };
    unavailableScope.catalog = {
      ...unavailableCatalog,
      tools: unavailableCatalog.tools.map((tool) => ({
        ...tool,
        grants: { actionClass: "read", operation: "search.query", scopes: ["search.write"] },
      })),
    };
    const cases = [
      {
        label: "duplicate provider",
        wrappers: [first, second],
        extraArgs: lifecycleCallerArgs(),
        expected: "OAuth providerId values must be unique",
      },
      {
        label: "reserved provider",
        wrappers: [genericOAuthWrapper("search-one", "search_one", "google")],
        extraArgs: lifecycleCallerArgs(),
        expected: "providerId google is reserved",
      },
      {
        label: "missing callback caller",
        wrappers: [first],
        extraArgs: [],
        expected: "per-user OAuth wrappers require connectionLifecycle.enabled=true",
      },
      {
        label: "tool scope omitted from consent",
        wrappers: [unavailableScope],
        extraArgs: lifecycleCallerArgs(),
        expected: "catalog scope search.write is absent from OAuth consent scopes",
      },
    ];

    for (const testCase of cases) {
      const result = helmTemplateResult([
        ...genericWrapperBaseArgs(),
        ...testCase.extraArgs,
        "--set-json",
        `wrappers=${JSON.stringify(testCase.wrappers)}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), testCase.label).toContain(testCase.expected);
    }
  });

  test("renders a generic per-user OAuth wrapper without publishing its lifecycle routes", () => {
    const wrapper = genericOAuthWrapper("search-one", "search_one", "search-provider");
    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    const component = "mcp-gateway-generic-wrapper-search-one";
    const config = renderedResource(rendered, "ConfigMap", `${component}-config`);
    const deployment = renderedResource(rendered, "Deployment", component);
    const policy = renderedResource(rendered, "NetworkPolicy", component);

    expect(config).toContain("providerId: search-provider");
    expect(config).toContain("redirectUri: https://mcp.example.com/oauth/search-provider/callback");
    expect(deployment).toContain("name: SEARCH_OAUTH_CLIENT_ID");
    expect(deployment).toContain("name: SEARCH_TOKEN_ENCRYPTION_KEY");
    expect(policy).toContain("app.kubernetes.io/name: public-gateway");
    const policySpec = (parse(policy) as { spec?: { ingress?: unknown[] } }).spec;
    expect(policySpec?.ingress).toHaveLength(2);
    expect(policySpec?.ingress?.[1]).toEqual({
      from: [
        {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": "gateway-system" },
          },
          podSelector: { matchLabels: { "app.kubernetes.io/name": "public-gateway" } },
        },
      ],
      ports: [{ protocol: "TCP", port: 8080 }],
    });
    expect(rendered).not.toContain("kind: HTTPRoute");
    expect(rendered).not.toContain("kind: Ingress");
  });

  test("renders hideToolsUntilConnected and lifecycleToolNames into the descriptor ConfigMap", () => {
    const wrapper = {
      ...genericOAuthWrapper("search-one", "search_one", "search-provider"),
      hideToolsUntilConnected: true,
      lifecycleToolNames: { start: "auth_start", status: "auth_status" },
    };
    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    const config = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "ConfigMap" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-generic-wrapper-search-one-config",
      );
    const data = config?.data as Record<string, string> | undefined;
    const descriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));

    expect(descriptor.hideToolsUntilConnected).toBe(true);
    expect(descriptor.lifecycleToolNames).toEqual({ start: "auth_start", status: "auth_status" });
  });

  test("rejects hideToolsUntilConnected on a wrapper that is not per-user OAuth", () => {
    const [wrapper] = genericWrappers();
    const result = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([{ ...wrapper, hideToolsUntilConnected: true }])}`,
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain("per_user_oauth");
  });

  test("checks catalog collisions against renamed lifecycle helpers", () => {
    const base = genericOAuthWrapper("search-one", "search_one", "search-provider");
    const render = (wrapper: Record<string, unknown>) =>
      helmTemplateResult([
        ...genericWrapperBaseArgs(),
        ...lifecycleCallerArgs(),
        "--set-json",
        `wrappers=${JSON.stringify([wrapper])}`,
      ]);
    const catalog = base.catalog as { tools: Record<string, unknown>[] };

    const collides = render({
      ...base,
      lifecycleToolNames: { start: "query", status: "auth_status" },
    });
    assertHelmRejected(collides);
    expect(collides.stderr.toString()).toContain(
      "generic wrapper lifecycle helper search_one_query collides with a catalog tool",
    );

    const freedDefault = render({
      ...base,
      catalog: { ...catalog, tools: [{ ...catalog.tools[0], name: "oauth_start" }] },
      lifecycleToolNames: { start: "auth_start", status: "auth_status" },
    });
    expect(freedDefault.exitCode, freedDefault.stderr.toString()).toBe(0);

    const same = render({ ...base, lifecycleToolNames: { start: "auth", status: "auth" } });
    assertHelmRejected(same);
    expect(same.stderr.toString()).toContain(
      "lifecycleToolNames.start and lifecycleToolNames.status must differ",
    );
  });

  test("renders a generic per-user OAuth wrapper when migrations are applied separately", () => {
    const wrapper = genericOAuthWrapper("search-one", "search_one", "search-provider");
    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(false),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);

    expect(rendered).toContain("mcp-gateway-generic-wrapper-search-one");
    expect(rendered).not.toContain("kind: Job");
  });

  test("renders the Jira asserted-identity contract with a loopback callback and stable alias", () => {
    const wrapper = genericOAuthWrapper("jira", "jira", "jira");
    wrapper.credential = {
      mode: "per_user_oauth",
      providerId: "jira",
      authorizationUrl: "https://auth.atlassian.com/authorize",
      tokenUrl: "https://auth.atlassian.com/oauth/token",
      userInfoUrl: "https://api.atlassian.com/oauth/token/accessible-resources",
      redirectUri: "http://127.0.0.1:28080/oauth/jira/callback",
      scopes: [
        "read:jira-user",
        "read:jira-work",
        "read:jira:agent-interface",
        "write:jira:agent-interface",
        "search:jira:agent-interface",
        "offline_access",
      ],
      clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
      clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
      encryptionKeyEnv: "JIRA_TOKEN_ENCRYPTION_KEY",
      tokenStoreDsnEnv: "TOKEN_STORE_DSN",
      identity: {
        mode: "atlassian_jira_asserted_email",
        siteUrl: "https://example.atlassian.net",
      },
      authorizationParams: { audience: "api.atlassian.com", prompt: "consent" },
      tokenEndpointAuthMethod: "client_secret_post",
    };
    wrapper.secretRef = {
      name: "jira-oauth",
      envKeys: [
        "JIRA_OAUTH_CLIENT_ID",
        "JIRA_OAUTH_CLIENT_SECRET",
        "JIRA_TOKEN_ENCRYPTION_KEY",
        "TOKEN_STORE_DSN",
      ],
    };
    wrapper.upstream = {
      transport: "http",
      url: "https://mcp.atlassian.com/v2/mcp?tools=all",
    };
    wrapper.catalog = { preset: "jira", experimental: true };

    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    const component = "mcp-gateway-generic-wrapper-jira";
    const configObject = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "ConfigMap" &&
          (resource.metadata as { name?: string } | undefined)?.name === `${component}-config`,
      );
    const data = configObject?.data as Record<string, string> | undefined;
    const parsedDescriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));
    const parsedCatalog = loadGenericToolSource(
      "servers/generic-wrapper/catalog/jira/decisions.yaml",
      parsedDescriptor.toolPrefix,
    );

    expect(parsedDescriptor.credential).toMatchObject({
      providerId: "jira",
      redirectUri: "http://127.0.0.1:28080/oauth/jira/callback",
      scopes: [
        "read:jira-user",
        "read:jira-work",
        "read:jira:agent-interface",
        "write:jira:agent-interface",
        "search:jira:agent-interface",
        "offline_access",
      ],
      identity: { mode: "atlassian_jira_asserted_email" },
    });
    expect(isLiveToolCatalog(parsedCatalog)).toBeTrue();
    expect(parsedCatalog.catalogId).toBe("atlassian-rovo-v2-live");
    expect(parsedCatalog.tools).toHaveLength(41);
    expect(parsedCatalog.tools).toContainEqual(
      expect.objectContaining({
        upstreamName: "getJiraIssue",
        exposedName: "jira_get_issue",
      }),
    );
    expect(parsedCatalog.tools).toContainEqual(
      expect.objectContaining({
        upstreamName: "manageJiraSprint",
        exposedName: "jira_manage_sprint",
        grants: expect.objectContaining({ actionClass: "write" }),
      }),
    );
    expect(parsedCatalog.tools.map((tool) => tool.upstreamName)).not.toContain("search");
    expect(parsedCatalog.tools.map((tool) => tool.upstreamName)).not.toContain(
      "downloadJiraIssueAttachment",
    );
    expect(data).not.toHaveProperty("catalog.yaml");
    expect(parsedDescriptor.catalogPath).toBe(
      "/app/servers/generic-wrapper/catalog/jira/decisions.yaml",
    );

    const credential = wrapper.credential as { scopes: string[] };
    credential.scopes = credential.scopes.filter((scope) => scope !== "read:jira-work");
    const missingReadWork = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    assertHelmRejected(missingReadWork);
    expect(missingReadWork.stderr.toString()).toContain(
      "Jira jira preset requires OAuth consent scope read:jira-work",
    );
  });

  test("pins the Jira catalog preset to the Jira provider and upstream", () => {
    const wrapper = genericOAuthWrapper("jira", "other", "jira");
    wrapper.upstream = {
      transport: "http",
      url: "https://mcp.atlassian.com/v2/mcp?tools=all",
    };
    wrapper.catalog = { preset: "jira", experimental: true };

    const result = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain(
      "Jira catalog preset requires toolPrefix jira, OAuth providerId jira",
    );
  });

  test("renders the Jira read-only preset without write authority or tools", () => {
    const wrapper = genericOAuthWrapper("jira", "jira", "jira");
    wrapper.credential = {
      mode: "per_user_oauth",
      providerId: "jira",
      authorizationUrl: "https://auth.atlassian.com/authorize",
      tokenUrl: "https://auth.atlassian.com/oauth/token",
      userInfoUrl: "https://api.atlassian.com/oauth/token/accessible-resources",
      redirectUri: "http://127.0.0.1:28080/oauth/jira/callback",
      scopes: ["read:jira-user", "read:jira-work", "offline_access"],
      clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
      clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
      encryptionKeyEnv: "JIRA_TOKEN_ENCRYPTION_KEY",
      tokenStoreDsnEnv: "TOKEN_STORE_DSN",
      identity: {
        mode: "atlassian_jira_asserted_email",
        siteUrl: "https://example.atlassian.net",
      },
      authorizationParams: { audience: "api.atlassian.com", prompt: "consent" },
      tokenEndpointAuthMethod: "client_secret_post",
    };
    wrapper.secretRef = {
      name: "jira-oauth",
      envKeys: [
        "JIRA_OAUTH_CLIENT_ID",
        "JIRA_OAUTH_CLIENT_SECRET",
        "JIRA_TOKEN_ENCRYPTION_KEY",
        "TOKEN_STORE_DSN",
      ],
    };
    wrapper.upstream = {
      transport: "http",
      url: "https://mcp.atlassian.com/v2/mcp?tools=all",
    };
    wrapper.catalog = { preset: "jira-read-only" };

    const rendered = helmTemplate([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    const config = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-generic-wrapper-jira-config",
    );
    const configObject = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "ConfigMap" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-generic-wrapper-jira-config",
      );
    const data = configObject?.data as Record<string, string> | undefined;
    const descriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));
    const catalog = loadGenericToolSource(
      "servers/generic-wrapper/catalog/jira/read-only.yaml",
      descriptor.toolPrefix,
    );

    expect(descriptor.credential).toMatchObject({
      scopes: ["read:jira-user", "read:jira-work", "offline_access"],
    });
    expect(isLiveToolCatalog(catalog)).toBeFalse();
    expect(catalog.catalogId).toBe("jira-cloud-rest-v3-read-only");
    expect(catalog.tools.map((tool) => tool.exposedName)).toEqual([
      "jira_get_current_user",
      "jira_search_issues",
      "jira_get_issue",
      "jira_get_project_issue_types",
      "jira_list_comments",
    ]);
    expect(config).not.toContain("jira:agent-interface");
    expect(data).not.toHaveProperty("catalog.yaml");

    const missingMigrations = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(false),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    assertHelmRejected(missingMigrations);
    expect(missingMigrations.stderr.toString()).toContain(
      "Jira catalog presets require oauthMigrations.enabled=true",
    );

    const credential = wrapper.credential as { scopes: string[] };
    const requiredScopeIndex = credential.scopes.indexOf("read:jira-work");
    credential.scopes.splice(requiredScopeIndex, 1);
    const missingReadWork = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    assertHelmRejected(missingReadWork);
    expect(missingReadWork.stderr.toString()).toContain(
      "Jira jira-read-only preset requires OAuth consent scope read:jira-work",
    );
    credential.scopes.splice(requiredScopeIndex, 0, "read:jira-work");
    credential.scopes.push("write:jira:agent-interface");
    const excessiveAuthority = helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([wrapper])}`,
    ]);
    assertHelmRejected(excessiveAuthority);
    expect(excessiveAuthority.stderr.toString()).toContain(
      "Jira jira-read-only preset must not request OAuth consent scope write:jira:agent-interface",
    );
  });

  test("renders the generic per-user OAuth example with externally applied migrations", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-generic-oauth-existing-migrations.example.yaml",
    ]);

    expect(rendered).toContain("mcp-gateway-generic-wrapper-hosted-search");
    expect(rendered).not.toContain("kind: Job");
  });

  function jiraPresetWrapper(preset: string, scopes: string[]): Record<string, unknown> {
    const wrapper = genericOAuthWrapper("jira", "jira", "jira");
    wrapper.credential = {
      mode: "per_user_oauth",
      providerId: "jira",
      authorizationUrl: "https://auth.atlassian.com/authorize",
      tokenUrl: "https://auth.atlassian.com/oauth/token",
      userInfoUrl: "https://api.atlassian.com/oauth/token/accessible-resources",
      redirectUri: "http://127.0.0.1:28080/oauth/jira/callback",
      scopes,
      clientIdEnv: "JIRA_OAUTH_CLIENT_ID",
      clientSecretEnv: "JIRA_OAUTH_CLIENT_SECRET",
      encryptionKeyEnv: "JIRA_TOKEN_ENCRYPTION_KEY",
      tokenStoreDsnEnv: "TOKEN_STORE_DSN",
      identity: { mode: "atlassian_jira_asserted_email", siteUrl: "https://example.atlassian.net" },
      authorizationParams: { audience: "api.atlassian.com", prompt: "consent" },
      tokenEndpointAuthMethod: "client_secret_post",
    };
    wrapper.secretRef = {
      name: "jira-oauth",
      envKeys: [
        "JIRA_OAUTH_CLIENT_ID",
        "JIRA_OAUTH_CLIENT_SECRET",
        "JIRA_TOKEN_ENCRYPTION_KEY",
        "TOKEN_STORE_DSN",
      ],
    };
    wrapper.upstream = { transport: "http", url: "https://mcp.atlassian.com/v2/mcp?tools=all" };
    wrapper.catalog = { preset };
    return wrapper;
  }

  function jiraPresetResult(preset: string, scopes: string[]) {
    return helmTemplateResult([
      ...genericWrapperBaseArgs(),
      ...lifecycleCallerArgs(),
      "--set-json",
      `wrappers=${JSON.stringify([jiraPresetWrapper(preset, scopes)])}`,
    ]);
  }

  const jiraReadOnlyScopes = ["read:jira-user", "read:jira-work", "offline_access"];
  const jiraReadWriteScopes = [
    "read:jira-user",
    "read:jira-work",
    "write:jira-work",
    "offline_access",
  ];

  test("renders the Jira read-write preset with exactly the reviewed REST tools", () => {
    const result = jiraPresetResult("jira-read-write", jiraReadWriteScopes);
    expect(result.exitCode).toBe(0);
    const rendered = result.stdout.toString();
    const configObject = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "ConfigMap" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-generic-wrapper-jira-config",
      );
    const data = configObject?.data as Record<string, string> | undefined;
    const descriptor = parseGenericWrapperDescriptor(parse(data?.["descriptor.yaml"] ?? ""));
    expect(descriptor.catalogPath).toBe(
      "/app/servers/generic-wrapper/catalog/jira/read-write.yaml",
    );
    expect(descriptor.credential).toMatchObject({ scopes: jiraReadWriteScopes });
    const catalog = loadGenericToolSource(
      "servers/generic-wrapper/catalog/jira/read-write.yaml",
      descriptor.toolPrefix,
    );
    expect(isLiveToolCatalog(catalog)).toBeFalse();
    expect(catalog.catalogId).toBe("jira-cloud-rest-v3-read-write");
    expect(catalog.tools.map((tool) => `${tool.exposedName}:${tool.grants.actionClass}`)).toEqual([
      "jira_get_current_user:read",
      "jira_search_issues:read",
      "jira_get_issue:read",
      "jira_get_project_issue_types:read",
      "jira_list_comments:read",
      "jira_list_transitions:read",
      "jira_create_issue:write",
      "jira_add_comment:write",
      "jira_transition_issue:write",
      "jira_update_issue:write",
      "jira_assign_issue:write",
      "jira_create_issue_link:write",
      "jira_add_remote_link:write",
    ]);
    expect(rendered).not.toContain("jira:agent-interface");
    expect(data).not.toHaveProperty("catalog.yaml");
  });

  test("refuses any OAuth scope outside each Jira REST preset", () => {
    const readOnlyWithWrite = jiraPresetResult("jira-read-only", [
      ...jiraReadOnlyScopes,
      "write:jira-work",
    ]);
    assertHelmRejected(readOnlyWithWrite);
    expect(readOnlyWithWrite.stderr.toString()).toContain(
      "Jira jira-read-only preset must not request OAuth consent scope write:jira-work",
    );

    for (const extra of [
      "write:jira:agent-interface",
      "manage:jira-project",
      "manage:jira-configuration",
      "delete:issue:jira",
    ]) {
      const excessive = jiraPresetResult("jira-read-write", [...jiraReadWriteScopes, extra]);
      assertHelmRejected(excessive);
      expect(excessive.stderr.toString()).toContain(
        `Jira jira-read-write preset must not request OAuth consent scope ${extra}`,
      );
    }

    const missingWrite = jiraPresetResult("jira-read-write", jiraReadOnlyScopes);
    assertHelmRejected(missingWrite);
    expect(missingWrite.stderr.toString()).toContain(
      "Jira jira-read-write preset requires OAuth consent scope write:jira-work",
    );
  });

  test("renders the opt-in Jira values example with the governed catalog", () => {
    const rendered = helmTemplate(["--values", "deploy/k8s/examples/values-jira.example.yaml"]);
    const config = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-generic-wrapper-jira-config",
    );

    expect(config).toContain(
      "catalogPath: /app/servers/generic-wrapper/catalog/jira/read-only.yaml",
    );
    expect(config).not.toContain("catalog.yaml");
    expect(config).not.toContain("jira:agent-interface");
    expect(config).not.toMatch(/^\s+- name: search$/m);
    expect(config).not.toContain("name: uploadAttachmentToJiraIssue");
    expect(config).toContain("id: allow-read-only");
    expect(config).toContain("actionClass: read");
    expect(rendered).not.toContain("/connections/jira/");
    expect(rendered).not.toContain("kind: HTTPRoute");
    expect(rendered).not.toContain("kind: Ingress");
  });

  test("ships an exact-only Gateway API route for the Jira provider callback", async () => {
    const example = await readExample("jira-provider-callback.example.yaml");
    const [route] = parseAllDocuments(example).map(
      (document) => document.toJSON() as Record<string, unknown>,
    );
    const rules = (route?.spec as { rules?: unknown[] } | undefined)?.rules;

    expect(route?.kind).toBe("HTTPRoute");
    expect(rules).toEqual([
      {
        matches: [
          {
            path: {
              type: "Exact",
              value: "/oauth/jira/callback",
            },
          },
        ],
        backendRefs: [
          {
            name: "mcp-gateway-generic-wrapper-jira",
            port: 8080,
          },
        ],
      },
    ]);
    expect(JSON.stringify(route)).not.toContain("/connections/jira/");
    expect(JSON.stringify(route)).not.toContain("PathPrefix");
  });

  test("rejects an enabled AgentGateway without a resource or backend target", () => {
    const issuer =
      'hop1.issuers=[{"name":"fixture","issuer":"https://identity.example.com","audiences":["mcp-gateway"],"jwksUrl":"https://identity.example.com/.well-known/jwks.json","allowedAlgorithms":["EdDSA"]}]';
    for (const [args, expected] of [
      [
        [
          "--set",
          "agentgateway.enabled=true",
          "--set-json",
          issuer,
          "--set-json",
          'agentgateway.backends=[{"name":"fixture","enabled":true,"host":"http://fixture:8080/mcp"}]',
        ],
        "resourceMetadata.resource",
      ],
      [
        [
          "--set",
          "agentgateway.enabled=true",
          "--set-string",
          "agentgateway.mcpAuthentication.resourceMetadata.resource=https://mcp.example.com/mcp",
          "--set-json",
          issuer,
        ],
        "backend",
      ],
    ] as const) {
      const result = helmTemplateResult([...args]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toContain(expected);
    }
  });

  test("documents an inline install with a resource and enabled Google backend", async () => {
    const readme = await Bun.file("deploy/k8s/chart/README.md").text();

    expect(readme).toContain(
      "agentgateway.mcpAuthentication.resourceMetadata.resource=https://mcp.example.com/mcp",
    );
    expect(readme).toContain('agentgateway.backends=[{"name":"google-workspace","enabled":true');
  });

  test("renders a complete OAuth broker contract with a read-only Secret keyring projection", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );
    const ingress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway");
    const brokerIngress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway-broker");
    const networkPolicy = renderedResource(
      rendered,
      "NetworkPolicy",
      "mcp-gateway-google-workspace",
    );

    expect(deployment).toContain("name: MCP_BROKER_ENABLED");
    expect(deployment).toContain('value: "true"');
    expect(deployment).toContain("name: MCP_AUTHORIZATION_ISSUER");
    expect(deployment).toContain('value: "https://mcp.example.com/oauth"');
    expect(deployment).toContain("name: MCP_RESOURCE_URI");
    expect(deployment).toContain('value: "https://mcp.example.com/mcp"');
    expect(deployment).toContain("name: MCP_BROKER_GOOGLE_REDIRECT_URI");
    expect(deployment).toContain('value: "https://mcp.example.com/oauth/google/broker/callback"');
    expect(deployment).toContain("name: MCP_BROKER_ACTIVE_KID");
    expect(deployment).toContain('value: "broker-signing-2026-08"');
    expect(deployment).toContain("name: MCP_BROKER_SIGNING_JWKS_FILE");
    expect(deployment).toContain('value: "/var/run/secrets/mcp-gateway/broker/signing-jwks.json"');
    expect(deployment).toContain("name: MCP_DCR_ENABLED");
    expect(deployment).toContain("name: broker-signing-keyring");
    expect(deployment).toContain("secretName: mcp-broker-signing-keyring");
    expect(deployment).toContain("key: signing-jwks.json");
    expect(deployment).toContain("path: signing-jwks.json");
    expect(deployment).toContain("defaultMode: 0440");
    expect(deployment).toContain("fsGroup: 10001");
    expect(deployment).toContain("fsGroupChangePolicy: OnRootMismatch");
    expect(deployment).toContain('mountPath: "/var/run/secrets/mcp-gateway/broker"');
    expect(deployment).toContain("readOnly: true");
    expect(deployment).not.toContain("BEGIN PRIVATE KEY");
    expect(deployment).not.toContain('value: "{\\"keys\\"');
    expect(deployment).not.toMatch(/name: MCP_BROKER_SIGNING_JWKS_FILE[\s\S]{0,120}secretKeyRef:/);
    expect(gatewayConfig).toContain("- issuer: https://mcp.example.com/oauth");
    expect(gatewayConfig).toContain("- https://mcp.example.com/mcp");
    expect(gatewayConfig).toContain(
      "url: http://mcp-gateway-authorization-broker:8080/oauth/.well-known/jwks.json",
    );
    expect(gatewayConfig).toMatch(/scopesSupported:\n\s+- mcp/);
    for (const path of ["/mcp", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(ingress).toContain(`path: ${path}`);
    }
    // The public MCP resource route stays on the main Ingress and must never
    // carry the broker transport caps (e.g. a small request-body limit).
    expect(ingress).toMatch(/path: \/mcp[\s\S]*?name: mcp-gateway-agentgateway/);
    expect(ingress).not.toContain("proxy-body-size");
    for (const path of [
      "/.well-known/oauth-authorization-server/oauth",
      "/oauth/authorize",
      "/oauth/token",
      "/oauth/register",
      "/oauth/.well-known/jwks.json",
      "/oauth/google/broker/callback",
    ]) {
      expect(brokerIngress).toContain(`path: ${path}`);
      expect(ingress).not.toContain(`path: ${path}`);
    }
    expect(brokerIngress).toMatch(
      /path: \/oauth\/authorize[\s\S]*?name: mcp-gateway-authorization-broker/,
    );
    expect(brokerIngress).toMatch(/path: \/oauth\/authorize\n\s+pathType: Exact/);
    // The dedicated broker Ingress carries the operator-configured transport caps.
    expect(brokerIngress).toContain("nginx.ingress.kubernetes.io/proxy-body-size");
    expect(brokerIngress).toContain("nginx.ingress.kubernetes.io/limit-rps");
    expect(brokerIngress).toContain("nginx.ingress.kubernetes.io/limit-connections");
    expect(networkPolicy).toContain("ports:");
    expect(networkPolicy).toContain("app.kubernetes.io/component: agentgateway");
    expect(networkPolicy).toContain("kubernetes.io/metadata.name: ingress-nginx");
    expect(networkPolicy).toContain("app.kubernetes.io/component: controller");
    expect(networkPolicy).toMatch(/namespaceSelector:[\s\S]*podSelector:/);
  });

  test("imports only selected runtime Secret keys while projecting a shared signing key as a file", () => {
    const rendered = helmTemplate([
      ...brokerWithGithubArgs(),
      "--set-string",
      "googleWorkspace.secretRef.name=mcp-runtime",
      "--set-json",
      'googleWorkspace.secretRef.envKeys=["GOOGLE_OAUTH_CLIENT_ID","GOOGLE_OAUTH_CLIENT_SECRET","TOKEN_STORE_DSN"]',
      "--set-json",
      'githubWrapper.secretRef.envKeys=["GITHUB_OAUTH_CLIENT_ID","GITHUB_OAUTH_CLIENT_SECRET","TOKEN_STORE_DSN"]',
      "--set-string",
      "googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.name=mcp-runtime",
      "--set",
      "dbMcp.enabled=true",
      "--set-string",
      "dbMcp.secretRef.name=mcp-runtime",
      "--set-json",
      'dbMcp.secretRef.envKeys=["DB_MCP_DSN"]',
    ]);

    for (const [deploymentName, keys] of [
      [
        "mcp-gateway-google-workspace",
        ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "TOKEN_STORE_DSN"],
      ],
      [
        "mcp-gateway-github-wrapper",
        ["GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET", "TOKEN_STORE_DSN"],
      ],
      ["mcp-gateway-db-mcp", ["DB_MCP_DSN"]],
    ] as const) {
      const deployment = renderedResource(rendered, "Deployment", deploymentName);
      expect(deployment).not.toContain("envFrom:");
      for (const key of keys) {
        expect(deployment).toMatch(
          new RegExp(
            `- name: ${key}\\n\\s+valueFrom:\\n\\s+secretKeyRef:\\n\\s+name: mcp-runtime\\n\\s+key: ${key}`,
          ),
        );
      }
      expect(deployment).not.toMatch(/- name: signing-jwks\.json\n\s+valueFrom:/);
    }

    const google = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    expect(google).toContain("secretName: mcp-runtime");
    expect(google).toContain("key: signing-jwks.json");
    expect(google).toContain("path: signing-jwks.json");
  });

  test("keeps legacy whole-Secret envFrom when no key allowlist is configured", () => {
    const rendered = helmTemplate(brokerWithGithubArgs());
    for (const name of ["mcp-gateway-google-workspace", "mcp-gateway-github-wrapper"]) {
      const deployment = renderedResource(rendered, "Deployment", name);
      expect(deployment).toContain("envFrom:");
    }
  });

  test.each([
    [
      "missing Secret name",
      [
        "--set-json",
        'googleWorkspace.secretRef.envKeys=["TOKEN_STORE_DSN"]',
        "--set-string",
        "googleWorkspace.secretRef.name=",
      ],
    ],
    [
      "duplicate key",
      ["--set-json", 'googleWorkspace.secretRef.envKeys=["TOKEN_STORE_DSN","TOKEN_STORE_DSN"]'],
    ],
    [
      "non-environment key",
      ["--set-json", 'googleWorkspace.secretRef.envKeys=["signing-jwks.json"]'],
    ],
    [
      "explicit environment collision",
      ["--set-json", 'googleWorkspace.secretRef.envKeys=["PORT"]'],
    ],
    [
      "chart-managed environment collision",
      ["--set-json", 'googleWorkspace.secretRef.envKeys=["MCP_BROKER_ENABLED"]'],
    ],
    [
      "mounted signing key",
      [
        "--set-string",
        "googleWorkspace.secretRef.name=mcp-runtime",
        "--set-string",
        "googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.name=mcp-runtime",
        "--set-string",
        "googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.key=SIGNING_JWKS_JSON",
        "--set-json",
        'googleWorkspace.secretRef.envKeys=["SIGNING_JWKS_JSON"]',
      ],
    ],
  ])("rejects unsafe selective Secret import: %s", (_name, args) => {
    assertHelmRejected(
      helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        ...args,
      ]),
    );
  });

  test("renders only exact broker paths on an opt-in Gateway API HTTPRoute", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--values",
      "deploy/k8s/examples/values-gateway-api-broker.example.yaml",
    ]);
    const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway-broker");
    const brokerService = renderedResource(rendered, "Service", "mcp-gateway-authorization-broker");
    const networkPolicy = renderedResource(
      rendered,
      "NetworkPolicy",
      "mcp-gateway-google-workspace",
    );
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );

    expect(rendered).not.toContain("kind: Ingress");
    expect(route).toContain("name: public-gateway");
    expect(route).toContain("namespace: gateway-system");
    expect(route).toContain("sectionName: https");
    expect(route).toContain('"mcp.example.com"');
    expect(route).toContain("name: mcp-gateway-authorization-broker");
    expect(route).toContain("port: 8080");
    expect(countOccurrences(route, "type: Exact")).toBe(6);
    for (const path of [
      "/.well-known/oauth-authorization-server/oauth",
      "/oauth/authorize",
      "/oauth/token",
      "/oauth/register",
      "/oauth/.well-known/jwks.json",
      "/oauth/google/broker/callback",
    ]) {
      expect(route).toContain(`value: "${path}"`);
    }
    expect(route).not.toContain('value: "/mcp"');
    expect(route).not.toContain('value: "/oauth/google"');
    expect(brokerService).toContain("app.kubernetes.io/component: authorization-broker");
    expect(networkPolicy).toContain("kubernetes.io/metadata.name: gateway-system");
    expect(networkPolicy).toContain("app.kubernetes.io/name: gateway-proxy");
    expect(gatewayConfig).toMatch(/authorizationServers:\n\s+- https:\/\/mcp\.example\.com\/oauth/);
  });

  test("omits registration from a static-only broker HTTPRoute", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--values",
      "deploy/k8s/examples/values-gateway-api-broker.example.yaml",
      "--set",
      "googleWorkspace.authorizationBroker.dcr.enabled=false",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify(VALID_STATIC_CLIENT)}]`,
    ]);
    const route = renderedResource(rendered, "HTTPRoute", "mcp-gateway-agentgateway-broker");

    expect(route).not.toContain('value: "/oauth/register"');
    expect(countOccurrences(route, "type: Exact")).toBe(5);
  });

  test("rejects incomplete or conflicting Gateway API broker routing", () => {
    const base = ["--values", "deploy/k8s/examples/values-oauth-broker.example.yaml"];
    const gateway = [
      ...base,
      "--values",
      "deploy/k8s/examples/values-gateway-api-broker.example.yaml",
    ];
    for (const args of [
      [...base, "--set", "agentgateway.ingress.enabled=false"],
      [...gateway, "--set", "agentgateway.ingress.enabled=true"],
      [...gateway, "--set-json", "agentgateway.gatewayApi.brokerHttpRoute.parentRefs=[]"],
      [...gateway, "--set", "googleWorkspace.authorizationBroker.enabled=false"],
      [...base, "--set", "agentgateway.gatewayApi.brokerHttpRoute.enabled=true"],
    ]) {
      const result = helmTemplateResult(args);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/broker|Ingress|HTTPRoute|values don't meet/i);
    }
  });

  test("runs the authorization broker without the Google Workspace MCP backend", () => {
    const rendered = helmTemplate(brokerWithoutWorkspaceBackendArgs());
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );
    const targets = gatewayConfig.slice(gatewayConfig.indexOf("targets:"));
    const googleDeployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-google-workspace",
    );

    // No Workspace target, so a broker token's tools/list carries no Workspace tools.
    expect(targets).not.toContain("- name: google-workspace");
    expect(targets).toContain("- name: github-mcp");
    expect(gatewayConfig).toContain("- issuer: https://mcp.example.com/oauth");
    expect(gatewayConfig).toContain(
      "url: http://mcp-gateway-authorization-broker:8080/oauth/.well-known/jwks.json",
    );
    expect(gatewayConfig).toMatch(/authorizationServers:\n\s+- https:\/\/mcp\.example\.com\/oauth/);
    // The wrapper still hosts the broker behind its own Service and Ingress.
    expect(deploymentEnvValue(googleDeployment, "MCP_AUTHORIZATION_ISSUER")).toBe(
      "https://mcp.example.com/oauth",
    );
    expect(renderedResource(rendered, "Service", "mcp-gateway-authorization-broker")).toContain(
      "app.kubernetes.io/component: google-workspace",
    );
    expect(renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway-broker")).toContain(
      "name: mcp-gateway-authorization-broker",
    );
  });

  test("still refuses more than one Google Workspace backend with the broker", () => {
    const backend = { name: "google-workspace", enabled: true, serviceName: "google-workspace" };
    const result = helmTemplateResult([
      ...brokerWithoutWorkspaceBackendArgs(),
      "--set-json",
      `agentgateway.backends=${JSON.stringify([backend, backend])}`,
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toContain(
      "googleWorkspace.authorizationBroker permits at most one enabled agentgateway backend named google-workspace",
    );
  });

  test("lets the production profile run the broker without the Workspace backend, never an idle wrapper", () => {
    const productionBroker = [
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      ...brokerWithoutWorkspaceBackendArgs(),
      "--set",
      "productionProfile.enabled=true",
      "--set",
      "githubMcp.enabled=true",
    ];
    const rendered = helmTemplate(productionBroker);
    expect(renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace")).toContain(
      "MCP_AUTHORIZATION_ISSUER",
    );

    const idle = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "agentgateway.backends[0].enabled=false",
    ]);
    assertHelmRejected(idle);
    expect(idle.stderr.toString()).toContain(
      "productionProfile requires googleWorkspace.enabled to match the google-workspace backend or the authorization broker",
    );
  });

  test("propagates one canonical broker profile to Google, GitHub, and AgentGateway", () => {
    const rendered = helmTemplate(brokerWithGithubArgs());
    const googleDeployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-google-workspace",
    );
    const githubDeployment = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );
    const brokerService = renderedResource(rendered, "Service", "mcp-gateway-authorization-broker");
    const brokerIngress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway-broker");
    const networkPolicy = renderedResource(
      rendered,
      "NetworkPolicy",
      "mcp-gateway-google-workspace",
    );
    const githubProfiles = JSON.parse(
      deploymentEnvValue(githubDeployment, "HOP1_ISSUERS_JSON"),
    ) as Array<Record<string, unknown>>;
    const brokerProfiles = githubProfiles.filter(
      (profile) => profile.issuer === "https://mcp.example.com/oauth",
    );

    expect(deploymentEnvValue(googleDeployment, "MCP_AUTHORIZATION_ISSUER")).toBe(
      "https://mcp.example.com/oauth",
    );
    expect(brokerProfiles).toEqual([
      {
        name: "mcp-oauth-broker",
        issuer: "https://mcp.example.com/oauth",
        jwksUrl: "http://mcp-gateway-authorization-broker:8080/oauth/.well-known/jwks.json",
        audiences: ["https://mcp.example.com/mcp"],
        allowedAlgorithms: ["RS256"],
        emailClaim: "email",
        subjectClaim: "sub",
      },
    ]);
    expect(brokerProfiles[0]).not.toHaveProperty("introspectionUrl");
    expect(brokerProfiles[0]).not.toHaveProperty("introspectionClientCredentialEnv");
    expect(githubProfiles[0]).toMatchObject({
      name: "enterprise-identity",
      issuer: "https://identity.example.com",
      allowedAlgorithms: ["EdDSA"],
    });

    const providers = gatewayConfig.slice(
      gatewayConfig.indexOf("providers:"),
      gatewayConfig.indexOf("resourceMetadata:"),
    );
    expect(countOccurrences(providers, "- issuer: https://mcp.example.com/oauth")).toBe(1);
    expect(providers).toContain("- https://mcp.example.com/mcp");
    expect(providers).toContain("- RS256");
    expect(providers).toContain(
      "url: http://mcp-gateway-authorization-broker:8080/oauth/.well-known/jwks.json",
    );
    expect(brokerService).toContain("app.kubernetes.io/component: authorization-broker");
    expect(brokerService).toContain("app.kubernetes.io/component: google-workspace");
    expect(brokerService).toMatch(/port: 8080\n\s+targetPort: http/);
    expect(brokerIngress).toContain("name: mcp-gateway-authorization-broker");
    expect(brokerIngress).not.toContain("name: mcp-gateway-google-workspace");
    expect(networkPolicy).toContain("app.kubernetes.io/component: agentgateway");
    expect(networkPolicy).toContain("app.kubernetes.io/component: github-wrapper");
    expect(networkPolicy).toMatch(/protocol: TCP\n\s+port: 8080/);
    expect(rendered).not.toMatch(/policyTypes:\n(?:\s+- \w+\n)*\s+- Egress/);
    expect(rendered).not.toMatch(/^\s*egress:/m);
    expect(rendered).not.toContain("0.0.0.0/0");
  });

  test("admits every component that verifies broker tokens to the broker JWKS", () => {
    const rendered = helmTemplate(brokerWithEveryVerifierArgs());
    const brokerIssuer = "https://mcp.example.com/oauth";
    const verifiers = renderedDocuments(rendered)
      .filter((doc) => doc.kind === "Deployment")
      .filter((doc) =>
        containerEnv(doc).some(
          (env) =>
            env.name === "HOP1_ISSUERS_JSON" &&
            (JSON.parse(env.value ?? "[]") as Array<{ issuer?: string }>).some(
              (profile) => profile.issuer === brokerIssuer,
            ),
        ),
      )
      .map((doc) => componentLabel(doc))
      .sort();

    // Every component the chart hands the broker profile to, so a new one fails here until admitted.
    expect(verifiers).toEqual([
      "db-mcp",
      "generic-wrapper-private-search",
      "generic-wrapper-public-search",
      "github-wrapper",
      "governed-cli",
      "remote-shell",
    ]);
    const policy = renderedDocuments(rendered).find(
      (doc) =>
        doc.kind === "NetworkPolicy" && doc.metadata?.name === "mcp-gateway-google-workspace",
    );
    expect(policy).toBeDefined();
    const brokerPortPeers = (policy!.spec?.ingress ?? [])
      .filter((rule) => (rule.ports ?? []).some((port) => port.port === 8080))
      .flatMap((rule) => rule.from ?? [])
      .filter((peer) => peer.namespaceSelector === undefined && peer.ipBlock === undefined)
      .map((peer) => peer.podSelector?.matchLabels ?? {});
    for (const component of verifiers) {
      expect(brokerPortPeers).toContainEqual({
        "app.kubernetes.io/name": "mcp-gateway",
        "app.kubernetes.io/instance": "mcp-gateway",
        "app.kubernetes.io/component": component,
      });
    }
  });

  test("admits only agentgateway to Google Workspace when the broker is off", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      ...everyBrokerVerifierArgs(),
    ]);
    const policy = renderedResource(rendered, "NetworkPolicy", "mcp-gateway-google-workspace");

    expect(policy).toContain("app.kubernetes.io/component: agentgateway");
    for (const component of [
      "github-wrapper",
      "generic-wrapper-public-search",
      "generic-wrapper-private-search",
      "db-mcp",
      "governed-cli",
      "remote-shell",
    ]) {
      expect(policy).not.toContain(`app.kubernetes.io/component: ${component}`);
    }
  });

  test("keeps broker-disabled Google and GitHub issuer rendering unchanged", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);
    const googleDeployment = renderedResource(
      rendered,
      "Deployment",
      "mcp-gateway-google-workspace",
    );
    const githubDeployment = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");
    const googleProfiles = deploymentEnvValue(googleDeployment, "HOP1_ISSUERS_JSON");
    const githubProfiles = deploymentEnvValue(githubDeployment, "HOP1_ISSUERS_JSON");

    expect(githubProfiles).toBe(googleProfiles);
    expect(githubProfiles).not.toContain("mcp-oauth-broker");
    expect(rendered).not.toContain("mcp-gateway-authorization-broker");
    expect(rendered).not.toContain("MCP_AUTHORIZATION_ISSUER");
    expect(rendered).not.toContain("/.well-known/oauth-authorization-server");
  });

  test("preserves external claim mappings while fixing broker claims to email and sub", () => {
    const enterpriseIssuers = [
      {
        name: "enterprise-one",
        issuer: "https://one.identity.example.com",
        audiences: ["https://mcp.example.com/mcp"],
        jwksUrl: "https://one.identity.example.com/jwks.json",
        allowedAlgorithms: ["RS256"],
        emailClaim: "mail",
        subjectClaim: "oid",
      },
      {
        name: "enterprise-two",
        issuer: "https://two.identity.example.com",
        audiences: ["urn:enterprise:mcp"],
        jwksUrl: "https://two.identity.example.com/keys",
        allowedAlgorithms: ["EdDSA"],
        emailClaim: "email_address",
        subjectClaim: "subject_id",
      },
    ];
    const rendered = helmTemplate([
      ...brokerWithGithubArgs(),
      "--set-json",
      `hop1.issuers=${JSON.stringify(enterpriseIssuers)}`,
      "--set-string",
      "googleWorkspace.env.HOP1_EMAIL_CLAIM=mail",
      "--set-string",
      "googleWorkspace.env.HOP1_SUBJECT_CLAIM=oid",
    ]);
    const githubDeployment = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");
    const profiles = JSON.parse(deploymentEnvValue(githubDeployment, "HOP1_ISSUERS_JSON")) as Array<
      Record<string, unknown>
    >;

    expect(profiles.slice(0, 2)).toEqual(enterpriseIssuers);
    expect(profiles[2]).toMatchObject({
      name: "mcp-oauth-broker",
      issuer: "https://mcp.example.com/oauth",
      audiences: ["https://mcp.example.com/mcp"],
      allowedAlgorithms: ["RS256"],
      emailClaim: "email",
      subjectClaim: "sub",
    });
  });

  test("reserves the generated broker profile name independently from its issuer", () => {
    const cases = [
      {
        label: "reserved name with a different issuer",
        issuer: {
          name: "mcp-oauth-broker",
          issuer: "https://identity.example.com",
          audiences: ["https://mcp.example.com/mcp"],
          jwksUrl: "https://identity.example.com/.well-known/jwks.json",
          allowedAlgorithms: ["RS256"],
        },
        message: /profile name mcp-oauth-broker is reserved/,
      },
      {
        label: "broker issuer under another name",
        issuer: {
          name: "operator-broker-copy",
          issuer: "https://mcp.example.com/oauth",
          audiences: ["https://mcp.example.com/mcp"],
          jwksUrl: "https://mcp.example.com/oauth/.well-known/jwks.json",
          allowedAlgorithms: ["RS256"],
        },
        message: /distinct from configured hop1 issuers/,
      },
      {
        label: "slash-equivalent broker issuer under another name",
        issuer: {
          name: "operator-broker-copy",
          issuer: "https://mcp.example.com/oauth/",
          audiences: ["https://mcp.example.com/mcp"],
          jwksUrl: "https://mcp.example.com/oauth/.well-known/jwks.json",
          allowedAlgorithms: ["RS256"],
        },
        message: /distinct from configured hop1 issuers/,
      },
    ];

    for (const fixture of cases) {
      const result = helmTemplateResult([
        ...brokerWithGithubArgs(),
        "--set-json",
        `hop1.issuers=[${JSON.stringify(fixture.issuer)}]`,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString(), fixture.label).toMatch(fixture.message);
    }

    const brokerDisabled = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set-string",
      "hop1.issuers[0].name=mcp-oauth-broker",
    ]);
    expect(brokerDisabled.exitCode).toBe(0);
    expect(brokerDisabled.signalCode).toBeNull();
  });

  test("bounds the broker Service name and every generated reference to one DNS label", () => {
    const releaseCases = [
      { label: "immediately below boundary", releaseName: "a".repeat(42) },
      { label: "would otherwise be 64 characters", releaseName: "b".repeat(43) },
      { label: "maximum Helm release name", releaseName: "c".repeat(53) },
    ];

    for (const fixture of releaseCases) {
      assertBoundedBrokerServiceReferences(
        helmTemplateForRelease(fixture.releaseName, brokerWithGithubArgs()),
        fixture.label,
      );
    }

    assertBoundedBrokerServiceReferences(
      helmTemplateForRelease("mcp-gateway", [
        ...brokerWithGithubArgs(),
        "--set-string",
        `fullnameOverride=${"long-fullname-override-".repeat(5)}end`,
      ]),
      "long fullnameOverride",
    );

    const sharedPrefix = "d".repeat(42);
    const firstLongRelease = brokerServiceName(
      helmTemplateForRelease(`${sharedPrefix}${"1".repeat(11)}`, brokerWithGithubArgs()),
    );
    const secondLongRelease = brokerServiceName(
      helmTemplateForRelease(`${sharedPrefix}${"2".repeat(11)}`, brokerWithGithubArgs()),
    );
    expect(firstLongRelease).not.toBe(secondLongRelease);

    for (const fixture of [
      {
        label: "digit-leading fullnameOverride",
        releaseName: "mcp-gateway",
        args: [...brokerWithGithubArgs(), "--set-string", "fullnameOverride=1gateway"],
        message: /fullnameOverride.*does not match pattern/i,
      },
      {
        label: "digit-leading Helm release name",
        releaseName: "1gateway",
        args: brokerWithGithubArgs(),
        message: /must start with an alphabetic character/,
      },
    ]) {
      const result = helmTemplateResultForRelease(fixture.releaseName, fixture.args);
      assertHelmRejected(result);
      expect(result.stderr.toString(), fixture.label).toMatch(fixture.message);
    }
  });

  test("rejects broker issuer or resource values inconsistent with the public MCP contract", () => {
    for (const override of [
      "googleWorkspace.authorizationBroker.issuer=https://other.example.com/oauth",
      "googleWorkspace.authorizationBroker.resource=https://mcp.example.com/not-mcp",
    ]) {
      const result = helmTemplateResult([...brokerWithGithubArgs(), "--set-string", override]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker|agentgateway\.ingress\.paths/);
    }
  });

  test("canonicalizes a slash-terminated broker issuer across every rendered consumer", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      "googleWorkspace.authorizationBroker.issuer=https://mcp.example.com/oauth/",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );
    const brokerIngress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway-broker");

    expect(deployment).toContain("name: MCP_AUTHORIZATION_ISSUER");
    expect(deployment).toContain('value: "https://mcp.example.com/oauth"');
    expect(gatewayConfig).toContain("- issuer: https://mcp.example.com/oauth");
    expect(gatewayConfig).toMatch(/authorizationServers:\n\s+- https:\/\/mcp\.example\.com\/oauth/);
    expect(gatewayConfig).toContain(
      "url: http://mcp-gateway-authorization-broker:8080/oauth/.well-known/jwks.json",
    );
    expect(gatewayConfig).not.toContain("https://mcp.example.com/oauth//");
    for (const path of [
      "/.well-known/oauth-authorization-server/oauth",
      "/oauth/authorize",
      "/oauth/token",
      "/oauth/register",
      "/oauth/.well-known/jwks.json",
    ]) {
      expect(brokerIngress).toContain(`path: ${path}`);
    }
  });

  test("canonicalizes root broker issuers with or without a trailing slash", () => {
    for (const issuer of ["https://mcp.example.com", "https://mcp.example.com/"]) {
      const rendered = helmTemplate([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        `googleWorkspace.authorizationBroker.issuer=${issuer}`,
      ]);
      const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
      const gatewayConfig = renderedResource(
        rendered,
        "ConfigMap",
        "mcp-gateway-agentgateway-config",
      );
      const brokerIngress = renderedResource(
        rendered,
        "Ingress",
        "mcp-gateway-agentgateway-broker",
      );

      expect(deployment).toContain('value: "https://mcp.example.com"');
      expect(gatewayConfig).toContain("- issuer: https://mcp.example.com");
      expect(gatewayConfig).toMatch(/authorizationServers:\n\s+- https:\/\/mcp\.example\.com/);
      expect(gatewayConfig).toContain(
        "url: http://mcp-gateway-authorization-broker:8080/.well-known/jwks.json",
      );
      expect(gatewayConfig).not.toContain("https://mcp.example.com//");
      for (const path of [
        "/.well-known/oauth-authorization-server",
        "/authorize",
        "/token",
        "/register",
        "/.well-known/jwks.json",
      ]) {
        expect(brokerIngress).toContain(`path: ${path}`);
      }
    }
  });

  test("renders a broker-only Google deployment without an unrelated HOP-1 issuer", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      "hop1.issuers=[]",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );

    expect(deployment).not.toContain("HOP1_ISSUERS_JSON");
    expect(gatewayConfig).toContain("- issuer: https://mcp.example.com/oauth");
    expect(gatewayConfig).not.toContain("https://identity.example.com");
  });

  test("keeps hybrid token issuers while selecting only the public broker for discovery", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
    ]);
    const gatewayConfig = renderedResource(
      rendered,
      "ConfigMap",
      "mcp-gateway-agentgateway-config",
    );
    const providers = gatewayConfig.slice(
      gatewayConfig.indexOf("providers:"),
      gatewayConfig.indexOf("resourceMetadata:"),
    );
    const resourceMetadata = gatewayConfig.slice(
      gatewayConfig.indexOf("resourceMetadata:"),
      gatewayConfig.indexOf("backends:"),
    );

    expect(providers).toContain("- issuer: https://identity.example.com");
    expect(providers).toContain("- issuer: https://mcp.example.com/oauth");
    expect(resourceMetadata).toMatch(
      /authorizationServers:\n\s+- https:\/\/mcp\.example\.com\/oauth/,
    );
    expect(resourceMetadata).not.toContain("https://identity.example.com");
  });

  test("rolls AgentGateway pods when its generated ConfigMap changes", () => {
    const baseline = renderedResource(
      helmTemplate(["--values", "deploy/k8s/examples/values-oauth-broker.example.yaml"]),
      "Deployment",
      "mcp-gateway-agentgateway",
    );
    const changed = renderedResource(
      helmTemplate([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set",
        "hop1.issuers[0].discoverable=true",
      ]),
      "Deployment",
      "mcp-gateway-agentgateway",
    );
    const checksumPattern = /checksum\/agentgateway-config: ([a-f0-9]{64})/;
    const baselineChecksum = baseline.match(checksumPattern)?.[1];
    const changedChecksum = changed.match(checksumPattern)?.[1];

    expect(baselineChecksum).toHaveLength(64);
    expect(changedChecksum).toHaveLength(64);
    expect(changedChecksum).not.toBe(baselineChecksum);
  });

  test("renders ALB/IP-target broker ingress with CIDR NetworkPolicy peers", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      'googleWorkspace.authorizationBroker.ingressControllerPeer={"namespaceSelector":{"matchLabels":{}},"podSelector":{"matchLabels":{}}}',
      "--set-string",
      "googleWorkspace.authorizationBroker.ingressSourceCidrs[0]=10.0.0.0/8",
    ]);
    const networkPolicy = renderedResource(
      rendered,
      "NetworkPolicy",
      "mcp-gateway-google-workspace",
    );

    expect(networkPolicy).toContain("ipBlock:");
    expect(networkPolicy).toContain("cidr: 10.0.0.0/8");
    expect(networkPolicy).not.toContain("app.kubernetes.io/component: controller");
  });

  test.each([
    [
      "missing broker ingress source",
      [
        "--set-json",
        'googleWorkspace.authorizationBroker.ingressControllerPeer={"namespaceSelector":{"matchLabels":{}},"podSelector":{"matchLabels":{}}}',
      ],
    ],
    [
      "mixed broker ingress sources",
      ["--set-string", "googleWorkspace.authorizationBroker.ingressSourceCidrs[0]=10.0.0.0/8"],
    ],
    [
      "partial controller broker ingress source",
      [
        "--set-json",
        'googleWorkspace.authorizationBroker.ingressControllerPeer={"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}},"podSelector":{"matchLabels":{}}}',
      ],
    ],
    [
      "unsafe broker ingress CIDRs",
      [
        "--set-json",
        'googleWorkspace.authorizationBroker.ingressControllerPeer={"namespaceSelector":{"matchLabels":{}},"podSelector":{"matchLabels":{}}}',
        "--set-string",
        "googleWorkspace.authorizationBroker.ingressSourceCidrs[0]=0.0.0.0/0",
      ],
    ],
    [
      "invalid broker ingress CIDR prefixes",
      [
        "--set-json",
        'googleWorkspace.authorizationBroker.ingressControllerPeer={"namespaceSelector":{"matchLabels":{}},"podSelector":{"matchLabels":{}}}',
        "--set-string",
        "googleWorkspace.authorizationBroker.ingressSourceCidrs[0]=10.0.0.0/33",
      ],
    ],
  ])("rejects %s", (name, args) => {
    const result = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      ...args,
    ]);

    assertHelmRejected(result);
    if (name === "missing broker ingress source") {
      expect(result.stderr.toString()).toContain("data-plane proxy Pods");
    }
  });

  test("merges base and broker Ingress annotations with broker keys winning", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      "agentgateway.ingress.annotations.shared=base-value",
      "--set-string",
      "agentgateway.ingress.annotations.base-only=base-only-value",
      "--set-string",
      "agentgateway.ingress.brokerAnnotations.shared=broker-value",
    ]);
    const ingress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway");
    const brokerIngress = renderedResource(rendered, "Ingress", "mcp-gateway-agentgateway-broker");

    // Base annotations reach both Ingress objects.
    expect(ingress).toContain("base-only: base-only-value");
    expect(brokerIngress).toContain("base-only: base-only-value");
    // Broker-specific keys win on conflict and only land on the broker Ingress.
    expect(brokerIngress).toContain("shared: broker-value");
    expect(brokerIngress).not.toContain("shared: base-value");
    expect(ingress).toContain("shared: base-value");
    // Broker-only transport caps never leak onto the main /mcp Ingress.
    expect(ingress).not.toContain("proxy-body-size");
    expect(brokerIngress).toContain("nginx.ingress.kubernetes.io/proxy-body-size");
  });

  test("renders no dedicated broker Ingress when the broker is disabled", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-private-overlay.example.yaml",
    ]);

    expect(rendered).toContain("name: mcp-gateway-agentgateway");
    expect(rendered).not.toContain("name: mcp-gateway-agentgateway-broker");
    expect(rendered).not.toContain("proxy-body-size");
  });

  test("keeps broker env, Secret projection, and mount absent when broker mode is disabled", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");

    expect(deployment).not.toContain("MCP_BROKER_");
    expect(deployment).not.toContain("MCP_AUTHORIZATION_ISSUER");
    expect(deployment).not.toContain("MCP_RESOURCE_URI");
    expect(deployment).not.toContain("broker-signing-keyring");
    expect(deployment).not.toContain("/var/run/secrets/mcp-gateway/broker");
    expect(rendered).not.toContain("/.well-known/oauth-authorization-server");
  });

  test("rejects broker mode without a complete signing keyring Secret reference", () => {
    for (const [field, value] of [
      ["name", ""],
      ["key", ""],
    ]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        `googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.${field}=${value}`,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker.*signingKeyring.*secretKeyRef/);
    }
  });

  test("rejects partial or incoherent non-secret broker configuration", () => {
    const invalidOverrides = [
      "googleWorkspace.authorizationBroker.issuer=",
      "googleWorkspace.authorizationBroker.resource=http://mcp.example.com/mcp",
      "googleWorkspace.authorizationBroker.googleCallbackUri=https://other.example.com/oauth/google/broker/callback",
      "googleWorkspace.authorizationBroker.activeSigningKid=",
      "googleWorkspace.authorizationBroker.dcr.enabled=false",
      "agentgateway.mcpAuthentication.resourceMetadata.scopesSupported[0]=openid",
    ];

    for (const override of invalidOverrides) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        override,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker/);
    }

    const silentlyDisabled = helmTemplateResult([
      "--set",
      "googleWorkspace.authorizationBroker.issuer=https://mcp.example.com/oauth",
    ]);
    assertHelmRejected(silentlyDisabled);
    expect(silentlyDisabled.stderr.toString()).toMatch(/authorizationBroker/);

    for (const selector of ["namespaceSelector", "podSelector"]) {
      const missingIngressPeer = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-json",
        `googleWorkspace.authorizationBroker.ingressControllerPeer.${selector}.matchLabels={}`,
      ]);
      assertHelmRejected(missingIngressPeer);
      expect(missingIngressPeer.stderr.toString()).toMatch(/ingressControllerPeer/);
    }

    const disabledScopeOverride = helmTemplateResult([
      "--set-string",
      "googleWorkspace.authorizationBroker.scopes[0]=openid",
    ]);
    assertHelmRejected(disabledScopeOverride);
    expect(disabledScopeOverride.stderr.toString()).toMatch(/authorizationBroker/);

    const disabledDcrPolicy = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set",
      "googleWorkspace.authorizationBroker.dcr.enabled=false",
      "--set-string",
      "googleWorkspace.authorizationBroker.staticClients[0].clientId=static-client",
      "--set-string",
      "googleWorkspace.authorizationBroker.staticClients[0].redirectUris[0]=https://client.example.com/callback",
      "--set",
      "googleWorkspace.authorizationBroker.dcr.rateLimit=10",
    ]);
    assertHelmRejected(disabledDcrPolicy);
    expect(disabledDcrPolicy.stderr.toString()).toMatch(/authorizationBroker.*dcr/);

    const loopbackClient = [
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      "googleWorkspace.authorizationBroker.staticClients[0].clientId=native-client",
      "--set-string",
      "googleWorkspace.authorizationBroker.staticClients[0].redirectUris[0]=http://127.0.0.1:53682/callback",
    ];
    const rejectedLoopback = helmTemplateResult(loopbackClient);
    assertHelmRejected(rejectedLoopback);
    expect(rejectedLoopback.stderr.toString()).toMatch(/loopback/);

    const acceptedLoopback = helmTemplateResult([
      ...loopbackClient,
      "--set",
      "googleWorkspace.authorizationBroker.dcr.allowLoopbackRedirects=true",
    ]);
    expect(acceptedLoopback.exitCode).toBe(0);
  });

  test("rejects broker URLs that are not canonical public HTTPS endpoints", () => {
    const invalidCases: string[][] = [
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://localhost/oauth"],
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://10.0.0.1/oauth"],
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://broker.internal/oauth"],
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://intranet/oauth"],
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://[2001:db8::1]/oauth"],
      ["--set-string", "googleWorkspace.authorizationBroker.issuer=https://mcp.example.com//"],
      [
        "--set-string",
        "googleWorkspace.authorizationBroker.issuer=https://user:pass@mcp.example.com/oauth",
      ],
      ["--set-string", "googleWorkspace.authorizationBroker.resource=https://192.168.1.1/mcp"],
      [
        "--set-string",
        "googleWorkspace.authorizationBroker.googleCallbackUri=https://localhost/oauth/callback",
      ],
      ["--set-string", "googleWorkspace.authorizationBroker.resource=https://mcp.example.com/mcp/"],
      [
        "--set-string",
        "googleWorkspace.authorizationBroker.googleCallbackUri=https://mcp.example.com/a/../oauth/callback",
      ],
      [
        "--set-string",
        "googleWorkspace.authorizationBroker.googleCallbackUri=https://mcp.example.com/oauth/%2e%2e/callback",
      ],
      [
        "--set-json",
        `googleWorkspace.authorizationBroker.issuer=${JSON.stringify("https://mcp.example.com/oauth\\evil")}`,
      ],
      [
        "--set-string",
        "googleWorkspace.authorizationBroker.googleCallbackUri=https://mcp.example.com/oauth/call back",
      ],
    ];

    for (const args of invalidCases) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        ...args,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker/);
    }

    for (const host of ["localhost", "10.0.0.1", "broker.internal"]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        `googleWorkspace.authorizationBroker.issuer=https://${host}/oauth`,
        "--set-string",
        `googleWorkspace.authorizationBroker.resource=https://${host}/mcp`,
        "--set-string",
        `googleWorkspace.authorizationBroker.googleCallbackUri=https://${host}/oauth/google/broker/callback`,
        "--set-string",
        `agentgateway.ingress.host=${host}`,
        "--set-string",
        `agentgateway.mcpAuthentication.resourceMetadata.resource=https://${host}/mcp`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker/);
    }
  });

  test.each(INVALID_PUBLIC_IPV4_HOSTS)("rejects broker IPv4 host %s", (host) => {
    const broker = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      `googleWorkspace.authorizationBroker.issuer=https://${host}/oauth`,
      "--set-string",
      `googleWorkspace.authorizationBroker.resource=https://${host}/mcp`,
      "--set-string",
      `googleWorkspace.authorizationBroker.googleCallbackUri=https://${host}/oauth/google/broker/callback`,
      "--set-string",
      `agentgateway.ingress.host=${host}`,
      "--set-string",
      `agentgateway.mcpAuthentication.resourceMetadata.resource=https://${host}/mcp`,
    ]);
    assertHelmRejected(broker);
  });

  test.each(INVALID_PUBLIC_IPV4_HOSTS)("rejects client metadata IPv4 host %s", (host) => {
    const clientUri = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...VALID_STATIC_CLIENT, clientUri: `https://${host}/app` })}]`,
    ]);
    assertHelmRejected(clientUri);
  });

  test.each(INVALID_PUBLIC_IPV4_HOSTS)("rejects HTTPS redirect IPv4 host %s", (host) => {
    const redirect = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...VALID_STATIC_CLIENT, redirectUris: [`https://${host}/callback`] })}]`,
    ]);
    assertHelmRejected(redirect);
  });

  test.each([...NONCANONICAL_WHATWG_IPV4_HOSTS])("rejects HTTP loopback IPv4 alias %s", (host) => {
    const loopbackAlias = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set",
      "googleWorkspace.authorizationBroker.dcr.allowLoopbackRedirects=true",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...VALID_STATIC_CLIENT, redirectUris: [`http://${host}/callback`] })}]`,
    ]);
    assertHelmRejected(loopbackAlias);
  });

  test.each([...CANONICAL_PUBLIC_IPV4_HOSTS])("accepts canonical public IPv4 host %s", (host) => {
    const accepted = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...VALID_STATIC_CLIENT, clientUri: `https://${host}/app`, redirectUris: [`https://${host}/callback`] })}]`,
    ]);
    expect(accepted.exitCode).toBe(0);
  });

  test("bounds and reaps chart subprocesses", () => {
    const result = boundedSpawnSync([process.execPath, "-e", "await Bun.sleep(10000)"], 25);

    expect(result.exitCode).toBeNull();
    expect(result.signalCode).toBe("SIGKILL");
    expect(() => assertHelmRejected(result)).toThrow(/terminated by signal SIGKILL/);
  });

  test("rejects every broker route collision before deployment", () => {
    for (const callbackPath of [
      "/oauth/authorize",
      "/oauth/token",
      "/oauth/register",
      "/oauth/.well-known/jwks.json",
      "/.well-known/oauth-authorization-server/oauth",
      "/.well-known/oauth-protected-resource/mcp",
      "/mcp",
      "/oauth/google/start",
      "/oauth/google/status",
      "/oauth/google/disconnect",
      "/oauth/google/callback",
      "/oauth/github/start",
      "/oauth/github/status",
      "/oauth/github/disconnect",
      "/oauth/github/callback",
    ]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        `googleWorkspace.authorizationBroker.googleCallbackUri=https://mcp.example.com${callbackPath}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker.*route/i);
    }

    const resourceCollision = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      "googleWorkspace.authorizationBroker.resource=https://mcp.example.com/oauth/token",
      "--set-string",
      "agentgateway.mcpAuthentication.resourceMetadata.resource=https://mcp.example.com/oauth/token",
      "--set-json",
      'agentgateway.ingress.paths=["/oauth/token","/.well-known/oauth-protected-resource/oauth/token"]',
    ]);
    assertHelmRejected(resourceCollision);
    expect(resourceCollision.stderr.toString()).toMatch(/authorizationBroker.*route/i);

    const operatorPathCollision = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      'agentgateway.ingress.paths=["/mcp","/.well-known/oauth-protected-resource/mcp","/oauth/token"]',
    ]);
    assertHelmRejected(operatorPathCollision);
    expect(operatorPathCollision.stderr.toString()).toMatch(/ingress\.paths/);
  });

  test("rejects static clients that the runtime registry would reject", () => {
    const validClient = {
      clientId: "browser-client",
      redirectUris: ["https://client.example.com/callback"],
      clientName: "Example client",
      clientUri: "https://client.example.com/app?source=mcp",
      scopes: ["mcp"],
    };
    const invalidClients = [
      { ...validClient, clientId: "x" },
      { ...validClient, clientId: "bad client" },
      { ...validClient, clientId: "x".repeat(201) },
      { ...validClient, scopes: ["admin"] },
      { ...validClient, clientUri: "https://localhost/app" },
      { ...validClient, clientUri: "https://10.0.0.1/app" },
      { ...validClient, redirectUris: ["https://user:pass@client.example.com/callback"] },
      { ...validClient, redirectUris: ["https://192.168.1.1/callback"] },
      { ...validClient, redirectUris: ["https://192.0.1.1/callback"] },
      { ...validClient, redirectUris: ["https://999.999.999.999/callback"] },
      { ...validClient, redirectUris: ["https://client.example.com"] },
      { ...validClient, redirectUris: ["https://client.example.com:99999/callback"] },
      { ...validClient, redirectUris: ["https://client.example.com/cb\\x"] },
      { ...validClient, redirectUris: ["https://client.example.com/call back"] },
      { ...validClient, redirectUris: ["https://client.example.com/callback?x=hello world"] },
      {
        ...validClient,
        redirectUris: Array.from(
          { length: 11 },
          (_, i) => `https://client.example.com/callback-${i}`,
        ),
      },
    ];

    for (const client of invalidClients) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-json",
        `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify(client)}]`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker|values don't meet/i);
    }

    const accepted = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify(validClient)}]`,
    ]);
    expect(accepted.exitCode).toBe(0);

    const duplicateIds = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify(validClient)},${JSON.stringify({ ...validClient, redirectUris: ["https://other.example.com/callback"] })}]`,
    ]);
    assertHelmRejected(duplicateIds);

    for (const redirect of [
      "http://127.0.0.1:080/callback",
      "http://localhost/callback/../other",
      "http://localhost",
      "http://localhost/cb\\x",
      "http://localhost/call back",
      "http://localhost/callback?x=hello world",
    ]) {
      const invalidLoopback = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set",
        "googleWorkspace.authorizationBroker.dcr.allowLoopbackRedirects=true",
        "--set-json",
        `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...validClient, redirectUris: [redirect] })}]`,
      ]);
      assertHelmRejected(invalidLoopback);
    }

    const canonicalLoopback = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set",
      "googleWorkspace.authorizationBroker.dcr.allowLoopbackRedirects=true",
      "--set-json",
      `googleWorkspace.authorizationBroker.staticClients=[${JSON.stringify({ ...validClient, redirectUris: ["http://native.localhost:53682/callback?source=mcp"] })}]`,
    ]);
    expect(canonicalLoopback.exitCode).toBe(0);
  });

  test("rejects malformed trusted proxy IP literals and unsafe DCR bounds", () => {
    for (const address of ["not-an-ip", "10.0.0.999", "01.2.3.4", "2001:DB8::1"]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        "googleWorkspace.authorizationBroker.dcr.trustedProxy.header=x-forwarded-for",
        "--set-string",
        `googleWorkspace.authorizationBroker.dcr.trustedProxy.addresses[0]=${address}`,
      ]);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/authorizationBroker|values don't meet/i);
    }

    const unsafeBound = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-string",
      "googleWorkspace.authorizationBroker.dcr.maxClients=9007199254740992",
    ]);
    assertHelmRejected(unsafeBound);

    for (const address of ["203.0.113.10", "2001:db8::1", "1:2:3:4:5::1.2.3.4", "::1.2.3.4"]) {
      const accepted = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-string",
        "googleWorkspace.authorizationBroker.dcr.trustedProxy.header=x-forwarded-for",
        "--set-string",
        `googleWorkspace.authorizationBroker.dcr.trustedProxy.addresses[0]=${address}`,
      ]);
      expect(accepted.exitCode).toBe(0);
    }
  });

  test("rejects broker scope transport ambiguities and direct Google hop-1 trust", () => {
    for (const scope of ["bad scope", "bad,scope", "bad\\scope", "mcp💥"]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-oauth-broker.example.yaml",
        "--set-json",
        `googleWorkspace.authorizationBroker.scopes=[${JSON.stringify(scope)}]`,
        "--set-json",
        `agentgateway.mcpAuthentication.resourceMetadata.scopesSupported=[${JSON.stringify(scope)}]`,
      ]);
      assertHelmRejected(result);
    }

    const googleHop1 = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-oauth-broker.example.yaml",
      "--set-json",
      'hop1.issuers=[{"name":"google","issuer":"https://accounts.google.com","audiences":["google-client"],"jwksUrl":"https://www.googleapis.com/oauth2/v3/certs","allowedAlgorithms":["RS256"]}]',
    ]);
    assertHelmRejected(googleHop1);
    expect(googleHop1.stderr.toString()).toMatch(/authorizationBroker|Google/i);
  });

  test("rejects broker configuration and signing material through generic environment values", async () => {
    for (const name of [
      "MCP_BROKER_ENABLED",
      "MCP_BROKER_SIGNING_JWKS_FILE",
      "MCP_DCR_ENABLED",
      "MCP_AUTHORIZATION_ISSUER",
      "MCP_RESOURCE_URI",
      "MCP_OAUTH_STATIC_CLIENTS_JSON",
    ]) {
      const result = helmTemplateResult([
        "--values",
        "deploy/k8s/examples/values-production-bundle.example.yaml",
        "--set-string",
        `googleWorkspace.env.${name}=forbidden`,
      ]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/googleWorkspace\.env.*reserved/);
    }

    const files = await Promise.all([
      Bun.file("deploy/k8s/chart/values.yaml").text(),
      Bun.file("deploy/k8s/examples/values-oauth-broker.example.yaml").text(),
    ]);
    for (const content of files) {
      expect(content).not.toMatch(/BEGIN (?:RSA |EC )?PRIVATE KEY/);
      expect(content).not.toMatch(/^\s*(?:kty|d|p|q|dp|dq|qi):/m);
    }
  });

  test("renders a blocking, secret-backed OAuth migration hook", () => {
    const rendered = helmTemplate([
      "--set",
      "oauthMigrations.enabled=true",
      "--set",
      "oauthMigrations.secretKeyRef.name=oauth-database",
      "--set",
      "oauthMigrations.secretKeyRef.key=dsn",
    ]);

    expect(rendered).toContain("kind: Job");
    expect(rendered).toContain('helm.sh/hook: "pre-install,pre-upgrade"');
    expect(rendered).toContain('helm.sh/hook-delete-policy: "before-hook-creation,hook-succeeded"');
    expect(rendered).toContain("name: TOKEN_STORE_DSN");
    expect(rendered).toContain("name: oauth-database");
    expect(rendered).toContain("key: dsn");
    expect(rendered).toContain("shared/oauth/migrate.ts");
    expect(rendered).toContain("restartPolicy: Never");
  });

  test("rejects an enabled OAuth migration without a complete Secret key reference", () => {
    for (const args of [
      ["--set", "oauthMigrations.enabled=true"],
      [
        "--set",
        "oauthMigrations.enabled=true",
        "--set",
        "oauthMigrations.secretKeyRef.name=oauth-database",
      ],
    ]) {
      const result = helmTemplateResult(args);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/oauthMigrations.*secretKeyRef/);
    }
  });

  test("mounts one operator-owned PostgreSQL CA bundle into every OAuth database client", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "postgresql.caBundle.enabled=true",
      "--set",
      "postgresql.caBundle.configMapKeyRef.name=database-ca",
      "--set",
      "postgresql.caBundle.configMapKeyRef.key=ca.pem",
    ]);

    const databaseClientDocuments = rendered
      .split("---")
      .filter((document) => document.includes("kind: Deployment") || document.includes("kind: Job"))
      .filter((document) =>
        ["oauth-migrations", "google-workspace", "github-wrapper"].some((component) =>
          document.includes(`app.kubernetes.io/component: ${component}`),
        ),
      );

    expect(databaseClientDocuments).toHaveLength(3);
    for (const document of databaseClientDocuments) {
      expect(document).toContain("name: POSTGRES_CA_BUNDLE_PATH");
      expect(document).toContain('value: "/var/run/secrets/mcp-gateway/postgresql/ca.crt"');
      expect(document).toContain("name: postgresql-ca");
      expect(document).toContain('mountPath: "/var/run/secrets/mcp-gateway/postgresql"');
      expect(document).toContain("readOnly: true");
      expect(document).toContain("name: database-ca");
      expect(document).toContain("key: ca.pem");
      expect(document).toContain("path: ca.crt");
    }
  });

  test("supports a Secret-backed PostgreSQL CA bundle without rendering its value", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "postgresql.caBundle.enabled=true",
      "--set",
      "postgresql.caBundle.secretKeyRef.name=database-ca",
      "--set",
      "postgresql.caBundle.secretKeyRef.key=ca.pem",
    ]);

    expect(rendered).toContain("secret:");
    expect(rendered).toContain("name: database-ca");
    expect(rendered).toContain("key: ca.pem");
    expect(rendered).not.toContain("BEGIN CERTIFICATE");
  });

  test("mounts one issuer trust bundle into AgentGateway and both authenticated wrappers", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "trustBundle.enabled=true",
      "--set-string",
      "trustBundle.configMapKeyRef.name=platform-trust",
      "--set-string",
      "trustBundle.configMapKeyRef.key=ca-bundle.pem",
    ]);
    const path = "/var/run/secrets/mcp-gateway/trust/ca-bundle.pem";
    const agentgateway = renderedResource(rendered, "Deployment", "mcp-gateway-agentgateway");
    const google = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    const github = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");

    expect(deploymentEnvValue(agentgateway, "SSL_CERT_FILE")).toBe(path);
    expect(deploymentEnvValue(google, "NODE_EXTRA_CA_CERTS")).toBe(path);
    expect(deploymentEnvValue(github, "NODE_EXTRA_CA_CERTS")).toBe(path);
    for (const deployment of [agentgateway, google, github]) {
      expect(deployment).toContain("name: issuer-trust-bundle");
      expect(deployment).toContain('mountPath: "/var/run/secrets/mcp-gateway/trust"');
      expect(deployment).toContain("name: platform-trust");
      expect(deployment).toContain("key: ca-bundle.pem");
      expect(deployment).toContain("path: ca-bundle.pem");
      expect(deployment).toContain("readOnly: true");
    }
  });

  test("renders a governed external issuer, shared policy endpoint, and GitHub return origins", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-external-platform-issuer.example.yaml",
    ]);
    const gateway = renderedResource(rendered, "ConfigMap", "mcp-gateway-agentgateway-config");
    const google = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");
    const github = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");

    expect(gateway).toContain("- issuer: https://tokens.platform.example");
    expect(gateway).toContain("- mcp-gateway-workload");
    expect(gateway).toContain("- EdDSA");
    expect(gateway).toContain("url: https://tokens.platform.example/oauth2/introspect");
    expect(gateway).toContain(
      "credentialFile: /var/run/secrets/mcp-gateway/introspection/issuer-0",
    );

    for (const deployment of [google, github]) {
      const profiles = JSON.parse(deploymentEnvValue(deployment, "HOP1_ISSUERS_JSON")) as Array<
        Record<string, unknown>
      >;
      expect(profiles).toEqual([
        {
          name: "governing-platform",
          issuer: "https://tokens.platform.example",
          jwksUrl: "https://tokens.platform.example/.well-known/jwks.json",
          audiences: ["mcp-gateway-workload"],
          allowedAlgorithms: ["EdDSA"],
          emailClaim: "email",
          subjectClaim: "sub",
          introspectionUrl: "https://tokens.platform.example/oauth2/introspect",
          introspectionClientCredentialEnv: "HOP1_INTROSPECTION_CREDENTIAL_0",
        },
      ]);
      expect(deploymentEnvValue(deployment, "OPA_POLICY_URL")).toBe(
        "http://policy.governing-platform.svc:8181/v1/data/mcp/allow",
      );
    }
    expect(deploymentEnvValue(github, "GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS")).toBe(
      "https://portal.platform.example,http://127.0.0.1:8765",
    );
  });

  test("keeps legacy wrapper env compatible when typed governance values are empty", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set-string",
      "googleWorkspace.env.OPA_POLICY_URL=http://legacy-opa:8181/v1/data/mcp/allow",
      "--set-string",
      "githubWrapper.env.OPA_POLICY_URL=http://legacy-opa:8181/v1/data/mcp/allow",
      "--set-string",
      "githubWrapper.env.GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS=https://legacy.example.com",
    ]);

    expect(
      deploymentEnvValue(
        renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace"),
        "OPA_POLICY_URL",
      ),
    ).toBe("http://legacy-opa:8181/v1/data/mcp/allow");
    const github = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");
    expect(deploymentEnvValue(github, "OPA_POLICY_URL")).toBe(
      "http://legacy-opa:8181/v1/data/mcp/allow",
    );
    expect(deploymentEnvValue(github, "GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS")).toBe(
      "https://legacy.example.com",
    );
  });

  test("rejects invalid or conflicting typed governance values", () => {
    const base = ["--values", "deploy/k8s/examples/values-production-bundle.example.yaml"];
    for (const args of [
      ["--set-string", "policy.opaUrl=file:///etc/policy"],
      ["--set-string", "policy.opaUrl=http://user:pass@opa.example.com/v1/data/mcp/allow"],
      ["--set-string", "policy.opaUrl=https://opa.example.com/v1/data/mcp/allow#fragment"],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["http://portal.example.com"]',
      ],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["https://portal.example.com/path"]',
      ],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["https://portal.example.com:99999"]',
      ],
      ["--set-json", 'githubWrapper.oauth.redirectAfterAllowedOrigins=["http://[::1]:99999"]'],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["https://portal.example.com"]',
        "--set-string",
        "githubWrapper.env.GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS=https://legacy.example.com",
      ],
      [
        "--set-string",
        "policy.opaUrl=http://opa:8181/v1/data/mcp/allow",
        "--set-string",
        "googleWorkspace.env.OPA_POLICY_URL=http://legacy-opa:8181/v1/data/mcp/allow",
      ],
      [
        "--set-string",
        "policy.opaUrl=http://opa:8181/v1/data/mcp/allow",
        "--set-json",
        'githubWrapper.extraEnv=[{"name":"OPA_POLICY_URL","value":"http://legacy-opa:8181"}]',
      ],
      [
        "--set-string",
        "policy.opaUrl=http://opa:8181/v1/data/mcp/allow",
        "--set-json",
        'googleWorkspace.secretRef.envKeys=["OPA_POLICY_URL"]',
      ],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["https://portal.example.com"]',
        "--set-json",
        'githubWrapper.extraEnv=[{"name":"GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS","value":"https://legacy.example.com"}]',
      ],
      [
        "--set-json",
        'githubWrapper.oauth.redirectAfterAllowedOrigins=["https://portal.example.com"]',
        "--set-json",
        'githubWrapper.secretRef.envKeys=["GITHUB_OAUTH_REDIRECT_AFTER_ALLOWED_ORIGINS"]',
      ],
    ]) {
      assertHelmRejected(helmTemplateResult([...base, ...args]));
    }
  });

  test("supports a Secret-backed issuer trust bundle without rendering certificate data", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "trustBundle.enabled=true",
      "--set-string",
      "trustBundle.secretKeyRef.name=platform-trust",
      "--set-string",
      "trustBundle.secretKeyRef.key=ca-bundle.pem",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-google-workspace");

    expect(deployment).toContain("secret:");
    expect(deployment).toContain("name: platform-trust");
    expect(deployment).toContain("key: ca-bundle.pem");
    expect(deployment).not.toContain("BEGIN CERTIFICATE");
  });

  test("rejects incomplete, ambiguous, or silently disabled issuer trust references", () => {
    for (const args of [
      ["--set", "trustBundle.enabled=true"],
      [
        "--set",
        "trustBundle.enabled=true",
        "--set-string",
        "trustBundle.configMapKeyRef.name=platform-trust",
      ],
      [
        "--set",
        "trustBundle.enabled=true",
        "--set-string",
        "trustBundle.configMapKeyRef.name=platform-trust",
        "--set-string",
        "trustBundle.configMapKeyRef.key=ca.pem",
        "--set-string",
        "trustBundle.secretKeyRef.name=platform-trust",
        "--set-string",
        "trustBundle.secretKeyRef.key=ca.pem",
      ],
      [
        "--set-string",
        "trustBundle.configMapKeyRef.name=platform-trust",
        "--set-string",
        "trustBundle.configMapKeyRef.key=ca.pem",
      ],
    ]) {
      assertHelmRejected(helmTemplateResult(args));
    }
  });

  test("renders generic environment and volume extensions for every chart workload", () => {
    const workloads = [
      ["agentgateway", "Deployment", "mcp-gateway-agentgateway"],
      ["googleWorkspace", "Deployment", "mcp-gateway-google-workspace"],
      ["githubWrapper", "Deployment", "mcp-gateway-github-wrapper"],
      ["dbMcp", "Deployment", "mcp-gateway-db-mcp"],
      ["githubMcp", "Deployment", "mcp-gateway-github-mcp"],
      ["oauthMigrations", "Job", "mcp-gateway-oauth-migrations"],
    ] as const;
    const args = [
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "dbMcp.enabled=true",
    ];
    for (const [valuesKey] of workloads) {
      args.push(
        "--set-json",
        `${valuesKey}.extraEnv=[{"name":"EXTENSION_MODE","value":"${valuesKey}"}]`,
        "--set-json",
        `${valuesKey}.extraVolumeMounts=[{"name":"extension","mountPath":"/etc/extension","readOnly":true}]`,
        "--set-json",
        `${valuesKey}.extraVolumes=[{"name":"extension","configMap":{"name":"${valuesKey}-extension"}}]`,
      );
    }
    const rendered = helmTemplate(args);

    for (const [valuesKey, kind, name] of workloads) {
      const resource = renderedResource(rendered, kind, name);
      expect(resource).toContain("name: EXTENSION_MODE");
      expect(resource).toContain(`value: ${valuesKey}`);
      expect(resource).toContain("name: extension");
      expect(resource).toContain("mountPath: /etc/extension");
      expect(resource).toContain(`name: ${valuesKey}-extension`);
    }
  });

  test("rejects incomplete, ambiguous, or silently disabled PostgreSQL CA references", () => {
    const invalidArgs = [
      [
        "--set",
        "postgresql.caBundle.enabled=true",
        "--set",
        "postgresql.caBundle.configMapKeyRef.name=database-ca",
      ],
      [
        "--set",
        "postgresql.caBundle.enabled=true",
        "--set",
        "postgresql.caBundle.configMapKeyRef.name=database-ca",
        "--set",
        "postgresql.caBundle.configMapKeyRef.key=ca.pem",
        "--set",
        "postgresql.caBundle.secretKeyRef.name=database-ca-secret",
        "--set",
        "postgresql.caBundle.secretKeyRef.key=ca.pem",
      ],
      [
        "--set",
        "postgresql.caBundle.enabled=true",
        "--set",
        "postgresql.caBundle.configMapKeyRef.name=database-ca",
        "--set",
        "postgresql.caBundle.configMapKeyRef.key=ca.pem",
        "--set",
        "postgresql.caBundle.secretKeyRef.name=partial-database-ca-secret",
      ],
      [
        "--set",
        "postgresql.caBundle.enabled=true",
        "--set",
        "postgresql.caBundle.secretKeyRef.name=database-ca-secret",
        "--set",
        "postgresql.caBundle.secretKeyRef.key=ca.pem",
        "--set",
        "postgresql.caBundle.configMapKeyRef.key=partial-ca.pem",
      ],
      [
        "--set",
        "postgresql.caBundle.configMapKeyRef.name=database-ca",
        "--set",
        "postgresql.caBundle.configMapKeyRef.key=ca.pem",
      ],
    ];

    for (const args of invalidArgs) {
      const result = helmTemplateResult(args);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/postgresql(?:\.|\/)caBundle/);
    }
  });

  test("uses existing Kubernetes Secrets without creating provider-specific secret resources", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-private-overlay.example.yaml",
    ]);

    expect(rendered).toContain("name: mcp-runtime");
    expect(rendered).toContain("secretRef:");
    expect(rendered).not.toContain("kind: ExternalSecret");
    expect(rendered).not.toContain("secretStoreRef:");
    expect(rendered).not.toContain("remoteKey:");
  });

  test("uses component-scoped selectors so workloads cannot overlap", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-private-overlay.example.yaml",
    ]);

    expect(rendered).toContain("app.kubernetes.io/component: agentgateway");
    expect(rendered).toContain("app.kubernetes.io/component: google-workspace");
    expect(rendered).toContain("app.kubernetes.io/component: db-mcp");
    expect(rendered).toContain("selector:");
    expect(rendered).toContain("type: ClusterIP");
  });

  test("renders agentgateway MCP backend targets from values", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-extra-backend.example.yaml",
    ]);

    expect(rendered).not.toContain("name: mcp-gateway-db-mcp");
    expect(rendered).toContain("failureMode: failOpen");
    expect(rendered).toContain("prefixMode: never");
    expect(rendered).not.toContain("host: http://mcp-gateway-db-mcp:8080/mcp");
    expect(rendered).toContain("name: enterprise-search");
    expect(rendered).toContain("host: http://enterprise-search.search.svc.cluster.local:8080/mcp");
  });

  test("renders configurable CORS and backend failure behavior", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--set-json",
      'agentgateway.cors.allowOrigins=["https://client.example.com"]',
      "--set-json",
      'agentgateway.cors.allowHeaders=["authorization","content-type"]',
      "--set-json",
      'agentgateway.cors.exposeHeaders=["Mcp-Session-Id","X-Request-Id"]',
      "--set-string",
      "agentgateway.backendFailureMode=failClosed",
    ]);
    const config = renderedResource(rendered, "ConfigMap", "mcp-gateway-agentgateway-config");

    expect(config).toContain("- https://client.example.com");
    expect(config).toContain("- authorization");
    expect(config).toContain("- X-Request-Id");
    expect(config).toContain("failureMode: failClosed");
    expect(config).not.toContain('allowOrigins: ["*"]');
  });

  test("renders optional GitHub wrapper and internal official MCP workload", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
    ]);

    expect(rendered).toContain("name: mcp-gateway-github-wrapper");
    expect(rendered).toContain("image: ghcr.io/apelogic-ai/mcp-gw-github-wrapper:0.8.11");
    expect(rendered).toContain("GITHUB_MCP_UPSTREAM_URL");
    expect(rendered).toContain("name: mcp-runtime");
    expect(rendered).toContain("name: mcp-gateway-github-mcp");
    expect(rendered).toContain("image: ghcr.io/github/github-mcp-server:v1.6.0");
    expect(rendered).toContain("name: github-mcp");
    expect(rendered).toContain("host: http://mcp-gateway-github-wrapper:8080/mcp");
    expect(rendered).toContain("GITHUB_TOOLSETS");
    expect(rendered).not.toContain("GITHUB_PERSONAL_ACCESS_TOKEN");
    expect(rendered).toContain(
      'value: "default,actions,code_security,discussions,notifications,orgs,projects"',
    );
    expect(rendered).toContain("app.kubernetes.io/component: github-wrapper");

    const githubMcpDeployment = rendered
      .split("---")
      .find(
        (document) =>
          document.includes("kind: Deployment") &&
          document.includes("name: mcp-gateway-github-mcp"),
      );
    expect(githubMcpDeployment).toBeDefined();
    expect(githubMcpDeployment).toMatch(/name: github-mcp[\s\S]*runAsUser: 10001/);
    expect(githubMcpDeployment).toMatch(/name: github-mcp[\s\S]*runAsGroup: 10001/);
  });

  test("keeps GitHub separate by default and renders the upstream as a loopback sidecar only when opted in", () => {
    const base = [
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
    ];
    const separate = helmTemplate(base);
    const sidecar = helmTemplate([...base, "--set-string", "githubMcp.topology=sidecar"]);
    const separateWrapper = renderedResource(separate, "Deployment", "mcp-gateway-github-wrapper");
    const sidecarWrapper = renderedResource(sidecar, "Deployment", "mcp-gateway-github-wrapper");

    expect(deploymentEnvValue(separateWrapper, "GITHUB_MCP_UPSTREAM_URL")).toBe(
      "http://mcp-gateway-github-mcp:8082/mcp",
    );
    expect(deploymentEnvValue(sidecarWrapper, "GITHUB_MCP_UPSTREAM_URL")).toBe(
      "http://127.0.0.1:8082/mcp",
    );
    expect(sidecarWrapper).toContain("name: github-mcp");
    expect(sidecarWrapper).toContain("--listen-host");
    expect(sidecarWrapper).toContain("127.0.0.1");
    expect(sidecarWrapper).toContain("containerPort: 8082");
    expect(sidecarWrapper).toContain("runAsUser: 10001");
    expect(sidecarWrapper).toContain("runAsGroup: 10001");
    expect(sidecarWrapper).toContain("GITHUB_TOOLSETS");

    for (const kind of [
      "Deployment",
      "Service",
      "NetworkPolicy",
      "ServiceAccount",
      "HorizontalPodAutoscaler",
      "PodDisruptionBudget",
    ]) {
      expect(findRenderedResource(sidecar, kind, "mcp-gateway-github-mcp"), kind).toBeUndefined();
    }
    expect(findRenderedResource(separate, "Deployment", "mcp-gateway-github-mcp")).toBeDefined();
    expect(renderedResource(sidecar, "Service", "mcp-gateway-github-wrapper")).toBe(
      renderedResource(separate, "Service", "mcp-gateway-github-wrapper"),
    );
    expect(renderedResource(sidecar, "ConfigMap", "mcp-gateway-agentgateway-config")).toBe(
      renderedResource(separate, "ConfigMap", "mcp-gateway-agentgateway-config"),
    );
  });

  test("preserves GitHub upstream container controls in sidecar mode", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
      "--set-string",
      "githubMcp.topology=sidecar",
      "--set-json",
      'githubMcp.resources={"requests":{"cpu":"25m","memory":"64Mi"},"limits":{"cpu":"250m","memory":"256Mi"}}',
      "--set-json",
      'githubMcp.extraEnv=[{"name":"SIDECAR_FIXTURE","value":"enabled"}]',
      "--set-json",
      'githubMcp.extraVolumeMounts=[{"name":"github-config","mountPath":"/etc/github-mcp","readOnly":true}]',
      "--set-json",
      'githubMcp.extraVolumes=[{"name":"github-config","configMap":{"name":"github-mcp-config"}}]',
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-github-wrapper");
    const deploymentObject = parseAllDocuments(rendered)
      .map((document) => document.toJSON() as Record<string, unknown>)
      .find(
        (resource) =>
          resource.kind === "Deployment" &&
          (resource.metadata as { name?: string } | undefined)?.name ===
            "mcp-gateway-github-wrapper",
      );
    const containers = ((
      deploymentObject?.spec as { template?: { spec?: { containers?: unknown[] } } }
    ).template?.spec?.containers ?? []) as Array<Record<string, unknown>>;
    const podSpec = (deploymentObject?.spec as { template?: { spec?: Record<string, unknown> } })
      .template?.spec;
    const sidecar = containers.find((container) => container.name === "github-mcp");

    expect(sidecar?.resources).toEqual({
      requests: { cpu: "25m", memory: "64Mi" },
      limits: { cpu: "250m", memory: "256Mi" },
    });
    expect(sidecar?.env).toContainEqual({ name: "SIDECAR_FIXTURE", value: "enabled" });
    expect(sidecar?.volumeMounts).toContainEqual({
      name: "github-config",
      mountPath: "/etc/github-mcp",
      readOnly: true,
    });
    expect((sidecar?.livenessProbe as { exec?: { command?: string[] } }).exec?.command).toEqual([
      "/opt/mcp-gateway-probe/bun",
      "-e",
      expect.stringContaining("http://127.0.0.1:8082/mcp"),
    ]);
    expect((sidecar?.readinessProbe as { exec?: { command?: string[] } }).exec?.command).toEqual([
      "/opt/mcp-gateway-probe/bun",
      "-e",
      expect.stringContaining("http://127.0.0.1:8082/mcp"),
    ]);
    expect(sidecar?.livenessProbe).toMatchObject({ initialDelaySeconds: 10, periodSeconds: 10 });
    expect(sidecar?.readinessProbe).toMatchObject({ initialDelaySeconds: 2, periodSeconds: 5 });
    expect(podSpec?.securityContext).toMatchObject({ runAsNonRoot: true, fsGroup: 10001 });
    expect(podSpec?.initContainers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "github-mcp-probe-installer",
          command: ["/bin/cp", "/usr/local/bin/bun", "/probe/bun"],
        }),
      ]),
    );
    expect(deployment).toContain("name: github-config");
  });

  test("rejects ambiguous or unsupported GitHub sidecar configurations", () => {
    const base = [
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
      "--set-string",
      "githubMcp.topology=sidecar",
    ];
    for (const [label, args, expected] of [
      ["wrapper disabled", ["--set", "githubWrapper.enabled=false"], /githubWrapper/],
      ["port collision", ["--set", "githubMcp.port=8080"], /port/],
      [
        "external override",
        [
          "--set-string",
          "githubWrapper.env.GITHUB_MCP_UPSTREAM_URL=http://external.example.com/mcp",
        ],
        /GITHUB_MCP_UPSTREAM_URL/,
      ],
      ["independent HPA", ["--set", "githubMcp.hpa.enabled=true"], /githubWrapper.hpa/],
      ["independent PDB", ["--set", "githubMcp.pdb.enabled=true"], /githubWrapper.pdb/],
    ] as const) {
      const result = helmTemplateResult([...base, ...args]);
      assertHelmRejected(result);
      expect(result.stderr.toString(), label).toMatch(expected);
    }
  });

  test("derives the GitHub upstream URL from the release-scoped Service name", () => {
    for (const [releaseName, extraArgs, componentName] of [
      ["team-gateway", [], "team-gateway-github-mcp"],
      [
        "ignored-release",
        ["--set-string", "fullnameOverride=platform-mcp"],
        "platform-mcp-github-mcp",
      ],
    ] as const) {
      const rendered = helmTemplateForRelease(releaseName, [
        "--values",
        "deploy/k8s/examples/values-k8s-smoke.yaml",
        "--values",
        "deploy/k8s/examples/values-github-mcp.example.yaml",
        ...extraArgs,
      ]);
      const wrapper = renderedResource(
        rendered,
        "Deployment",
        componentName.replace(/-github-mcp$/u, "-github-wrapper"),
      );

      expect(deploymentEnvValue(wrapper, "GITHUB_MCP_UPSTREAM_URL")).toBe(
        `http://${componentName}:8082/mcp`,
      );
    }
  });

  test("preserves an explicit legacy GitHub upstream URL override", () => {
    const rendered = helmTemplateForRelease("team-gateway", [
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
      "--set-string",
      "githubWrapper.env.GITHUB_MCP_UPSTREAM_URL=http://external-github-mcp.tools.svc:8082/mcp",
    ]);
    const wrapper = renderedResource(rendered, "Deployment", "team-gateway-github-wrapper");

    expect(deploymentEnvValue(wrapper, "GITHUB_MCP_UPSTREAM_URL")).toBe(
      "http://external-github-mcp.tools.svc:8082/mcp",
    );
    expect(countOccurrences(wrapper, "name: GITHUB_MCP_UPSTREAM_URL")).toBe(1);
  });

  test("rejects ambiguous GitHub upstream URL injection paths", () => {
    const base = [
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-github-mcp.example.yaml",
    ];
    for (const args of [
      [
        "--set-json",
        'githubWrapper.extraEnv=[{"name":"GITHUB_MCP_UPSTREAM_URL","value":"http://other:8082/mcp"}]',
      ],
      ["--set-json", 'githubWrapper.secretRef.envKeys=["GITHUB_MCP_UPSTREAM_URL"]'],
    ]) {
      const result = helmTemplateResult([...base, ...args]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toContain("GITHUB_MCP_UPSTREAM_URL");
    }
  });

  test("renders the opt-in full provider bundle production profile", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);

    expect(rendered).toContain("kind: Job");
    expect(rendered).toContain("name: mcp-gateway-agentgateway");
    expect(rendered).toContain("name: mcp-gateway-google-workspace");
    expect(rendered).toContain("name: mcp-gateway-github-wrapper");
    expect(rendered).toContain("name: mcp-gateway-github-mcp");
    expect(rendered).toContain("name: google-workspace");
    expect(rendered).toContain("name: github-mcp");
    expect(rendered).toContain("name: mcp-provider-runtime");
    expect(rendered).toContain("name: mcp-oauth-database");
    expect(rendered).toMatch(
      /jwtValidationOptions:\n\s+requiredClaims:\n\s+- exp\n\s+- iss\n\s+- sub\n\s+- aud/,
    );
    expect(rendered).not.toContain("kind: Ingress");
  });

  test("supports Google-only and GitHub-only production profiles", () => {
    const googleOnly = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "githubWrapper.enabled=false",
      "--set",
      "githubMcp.enabled=false",
      "--set",
      "agentgateway.backends[1].enabled=false",
    ]);
    const githubOnly = helmTemplateResult([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
      "--set",
      "googleWorkspace.enabled=false",
      "--set",
      "agentgateway.backends[0].enabled=false",
    ]);

    expect(googleOnly.exitCode).toBe(0);
    expect(githubOnly.exitCode).toBe(0);
  });

  test("keeps resource defaults opt-in and documents production sizing with read-only wrappers", async () => {
    const [values, rendered] = await Promise.all([
      Bun.file("deploy/k8s/chart/values.yaml").text(),
      Promise.resolve(
        helmTemplate(["--values", "deploy/k8s/examples/values-production-bundle.example.yaml"]),
      ),
    ]);

    expect(values.match(/resources: \{\}/g)).toHaveLength(9);
    for (const component of ["agentgateway", "google-workspace", "github-wrapper", "github-mcp"]) {
      const deployment = renderedResource(rendered, "Deployment", `mcp-gateway-${component}`);
      expect(deployment).toContain("requests:");
      expect(deployment).toContain("limits:");
    }
    for (const component of ["google-workspace", "github-wrapper"]) {
      const deployment = renderedResource(rendered, "Deployment", `mcp-gateway-${component}`);
      expect(deployment).toContain("readOnlyRootFilesystem: true");
      expect(deployment).toContain("mountPath: /tmp");
      expect(deployment).toContain("emptyDir:");
    }
  });

  test("scopes internal NetworkPolicy peers to the Helm release instance", () => {
    const rendered = helmTemplateForRelease("team-gateway", [
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);

    for (const component of ["google-workspace", "github-wrapper", "github-mcp"]) {
      const policy = renderedResource(rendered, "NetworkPolicy", `team-gateway-${component}`);
      expect(policy).toMatch(
        /from:[\s\S]*podSelector:[\s\S]*app\.kubernetes\.io\/instance: team-gateway/,
      );
    }
  });

  test("publishes chart discovery metadata and operator notes", async () => {
    const [chartYaml, notes] = await Promise.all([
      Bun.file("deploy/k8s/chart/Chart.yaml").text(),
      Bun.file("deploy/k8s/chart/templates/NOTES.txt").text(),
    ]);

    expect(chartYaml).toContain("icon: https://");
    expect(notes).toContain("MCP Gateway");
    expect(notes).toContain("kubectl get pods");
    expect(notes).toContain("ClusterIP");
    // A wrapper that pins its own image is named, because a chart upgrade does not move it.
    expect(notes).toContain(
      "These wrappers pin their own image, so a chart upgrade does not move them:",
    );
    expect(notes).toContain("{{- if and .enabled .image }}");
  });

  test("rejects incomplete production profiles and incomplete or duplicate provider targets", () => {
    for (const args of [
      ["--set", "productionProfile.enabled=true"],
      [
        "--values",
        "deploy/k8s/examples/values-production-bundle.example.yaml",
        "--set-json",
        "agentgateway.backends=[]",
      ],
      [
        "--values",
        "deploy/k8s/examples/values-production-bundle.example.yaml",
        "--set",
        "agentgateway.backends[0].enabled=false",
      ],
      [
        "--values",
        "deploy/k8s/examples/values-production-bundle.example.yaml",
        "--set",
        "agentgateway.backends[1].enabled=false",
      ],
      [
        "--values",
        "deploy/k8s/examples/values-production-bundle.example.yaml",
        "--set",
        "agentgateway.backends[1].name=google-workspace",
      ],
    ]) {
      const result = helmTemplateResult(args);
      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/productionProfile/);
    }
  });

  test("does not expose the agentgateway admin UI by default", async () => {
    const rendered = helmTemplate(["--values", "deploy/k8s/examples/values-k8s-smoke.yaml"]);
    const examplesReadme = await readExample("README.md");

    expect(rendered).not.toContain("port: 15000");
    expect(rendered).not.toContain("targetPort: admin");
    expect(examplesReadme).toContain("Do not expose the agentgateway Admin UI");
    expect(examplesReadme).toContain("kubectl port-forward");
  });

  test("renders Google Workspace YAML policy from values", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-google-policy.example.yaml",
    ]);

    expect(rendered).toContain("name: mcp-gateway-google-workspace-policy");
    expect(rendered).toContain("GOOGLE_WORKSPACE_POLICY_FILE");
    expect(rendered).toContain("/etc/mcp-gw/google-workspace-policy.yaml");
    expect(rendered).toContain("default: deny");
    expect(rendered).toContain("outboundEmail:");
    expect(rendered).toContain("allowedRecipientDomains:");
    expect(rendered).toContain("example.org");
    expect(rendered).toContain("actionClass: read");
  });

  test("renders with the private overlay example values", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-k8s-smoke.yaml",
      "--values",
      "deploy/k8s/examples/values-private-overlay.example.yaml",
    ]);

    expect(rendered).toContain("host: mcp-gateway.internal.example.com");
    expect(rendered).toContain("ingressClassName: nginx");
    expect(rendered).toContain("ghcr.io/example/mcp-gateway-google-workspace");
    expect(rendered).toContain("ghcr.io/example/mcp-gateway-db-mcp");
    expect(rendered).toContain("ghcr.io/example/agentgateway");
    expect(rendered).toContain("name: mcp-runtime");
  });

  test("supports the complete environment-owned workload contract", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-enterprise-contract.example.yaml",
    ]);
    expect(rendered).toContain(
      "image: ghcr.io/example/agentgateway@sha256:1111111111111111111111111111111111111111111111111111111111111111",
    );
    expect(rendered).toContain("type: ClusterIP");
    expect(rendered).toContain("replicas: 2");
    expect(rendered).toContain("name: existing-agentgateway-sa");
    expect(rendered).toContain("identity.example.com/workload: gateway");
    expect(rendered).toContain("nodeSelector:");
    expect(rendered).toContain("kubernetes.io/os: linux");
    expect(rendered).toContain("tolerations:");
    expect(rendered).toContain("affinity:");
    expect(rendered).toContain("topologySpreadConstraints:");
    expect(rendered).toContain("livenessProbe:");
    expect(rendered).toContain("readinessProbe:");
    expect(rendered).toContain("kind: HorizontalPodAutoscaler");
    expect(rendered).toContain("kind: PodDisruptionBudget");
  });

  test("admits named private control-plane callers to provider lifecycle services", () => {
    const callers = [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "governing-platform" },
        },
        podSelector: {
          matchLabels: { "app.kubernetes.io/name": "connections-bridge" },
        },
      },
      {
        namespaceSelector: {
          matchLabels: { "platform.example.com/provider-control": "allowed" },
        },
      },
    ];
    const rendered = helmTemplate([
      ...brokerWithGithubArgs(),
      "--set",
      "connectionLifecycle.enabled=true",
      "--set-json",
      `connectionLifecycle.allowedCallers=${JSON.stringify(callers)}`,
    ]);

    for (const [component, port] of [
      ["google-workspace", 8080],
      ["github-wrapper", 8080],
    ] as const) {
      const policy = renderedResource(rendered, "NetworkPolicy", `mcp-gateway-${component}`);
      const service = renderedResource(rendered, "Service", `mcp-gateway-${component}`);

      expect(service).toContain("type: ClusterIP");
      expect(service).toContain(`port: ${port}`);
      expect(policy).toContain("kubernetes.io/metadata.name: governing-platform");
      expect(policy).toContain("app.kubernetes.io/name: connections-bridge");
      expect(policy).toContain("platform.example.com/provider-control: allowed");
      expect(policy).toMatch(
        /namespaceSelector:[\s\S]*kubernetes\.io\/metadata\.name: governing-platform[\s\S]*podSelector:[\s\S]*app\.kubernetes\.io\/name: connections-bridge/,
      );
    }
  });

  test("keeps provider lifecycle services private unless callers are explicitly configured", () => {
    const rendered = helmTemplate(brokerWithGithubArgs());

    for (const component of ["google-workspace", "github-wrapper"]) {
      const policy = renderedResource(rendered, "NetworkPolicy", `mcp-gateway-${component}`);
      expect(policy).not.toContain("governing-platform");
      expect(policy).not.toContain("connections-bridge");
    }
  });

  test("rejects incomplete provider lifecycle access configuration", () => {
    const validCaller = [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "governing-platform" },
        },
      },
    ];
    for (const args of [
      ["--set", "connectionLifecycle.enabled=true"],
      ["--set-json", `connectionLifecycle.allowedCallers=${JSON.stringify(validCaller)}`],
      [
        "--set",
        "connectionLifecycle.enabled=true",
        "--set-json",
        'connectionLifecycle.allowedCallers=[{"namespaceSelector":{"matchLabels":{}}}]',
      ],
    ]) {
      assertHelmRejected(helmTemplateResult(args));
    }
  });

  test("renders multiple HOP-1 issuers and secret-backed introspection credentials", () => {
    const rendered = helmTemplate([
      "--values",
      "deploy/k8s/examples/values-enterprise-contract.example.yaml",
    ]);
    const deployment = renderedResource(rendered, "Deployment", "mcp-gateway-agentgateway");

    expect(rendered).toContain("issuer: https://identity.example.com");
    expect(rendered).toContain("issuer: https://automation.example.com");
    expect(rendered).toContain("allowedAlgorithms:");
    expect(rendered).toContain("- EdDSA");
    expect(rendered).toContain("url: https://identity.example.com/.well-known/jwks.json");
    expect(rendered).toContain("url: https://automation.example.com/oauth2/introspect");
    expect(rendered).toContain(
      "credentialFile: /var/run/secrets/mcp-gateway/introspection/issuer-1",
    );
    expect(deployment).toContain("name: hop1-introspection");
    expect(deployment).toContain("mountPath: /var/run/secrets/mcp-gateway/introspection");
    expect(deployment).toContain("readOnly: true");
    expect(deployment).toContain("runAsNonRoot: true");
    expect(deployment).toContain("runAsUser: 65532");
    expect(deployment).toContain("runAsGroup: 65532");
    expect(deployment).toContain("fsGroup: 65532");
    expect(deployment).toContain("fsGroupChangePolicy: OnRootMismatch");
    expect(deployment).toContain("allowPrivilegeEscalation: false");
    expect(deployment).toContain("readOnlyRootFilesystem: true");
    expect(deployment).toContain("defaultMode: 0440");
    expect(deployment).not.toContain("defaultMode: 0444");
    expect(deployment).toContain("path: issuer-1");
    expect(rendered).toContain("HOP1_ISSUERS_JSON");
    expect(rendered).toContain("introspectionClientCredentialEnv");
    expect(rendered).toContain("HOP1_INTROSPECTION_CREDENTIAL_1");
    expect(rendered).toContain("secretKeyRef:");
    expect(rendered).toContain("name: identity-runtime");
    expect(rendered).toContain("key: introspection-client-credential");
    expect(rendered).not.toContain('introspectionClientCredential":"');

    const configStart = rendered.indexOf("config.yaml: |");
    const config = rendered.slice(configStart, rendered.indexOf("\n---\n# Source:", configStart));
    expect(config).not.toContain("identity-runtime");
    expect(config).not.toContain("introspection-client-credential");
  });

  test("rejects issuer profiles without a non-empty algorithm allowlist", () => {
    const issuer = {
      name: "fixture",
      issuer: "https://issuer.example.com",
      audiences: ["https://mcp.example.com/mcp"],
      jwksUrl: "https://issuer.example.com/.well-known/jwks.json",
    };

    const missing = helmTemplateResult(["--set-json", `hop1.issuers=[${JSON.stringify(issuer)}]`]);
    assertHelmRejected(missing);
    expect(missing.stderr.toString()).toMatch(/allowedAlgorithms/);

    const empty = helmTemplateResult([
      "--set-json",
      `hop1.issuers=[${JSON.stringify({ ...issuer, allowedAlgorithms: [] })}]`,
    ]);
    assertHelmRejected(empty);
    expect(empty.stderr.toString()).toMatch(/allowedAlgorithms/);
  });

  test("rejects enabled authenticated workloads without an issuer profile", () => {
    for (const component of ["agentgateway", "googleWorkspace", "githubWrapper"]) {
      const result = helmTemplateResult(["--set", `${component}.enabled=true`]);

      assertHelmRejected(result);
      expect(result.stderr.toString()).toMatch(/hop1|authorizationBroker/);
    }
  });

  test("rejects malformed introspection secret references", () => {
    const result = helmTemplateResult([
      "--set-json",
      `hop1.issuers=[${JSON.stringify({
        name: "fixture",
        issuer: "https://issuer.example.com",
        audiences: ["https://mcp.example.com/mcp"],
        jwksUrl: "https://issuer.example.com/.well-known/jwks.json",
        allowedAlgorithms: ["EdDSA"],
        introspection: {
          url: "https://issuer.example.com/oauth/introspect",
          credentialSecretKeyRef: { name: "", key: "credential" },
        },
      })}]`,
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toMatch(/credentialSecretKeyRef/);
  });

  test("normalizes one issuer to failure-isolated provider configuration", () => {
    const rendered = helmTemplate(["--values", "deploy/k8s/examples/values-k8s-smoke.yaml"]);
    const config = rendered.slice(
      rendered.indexOf("config.yaml: |"),
      rendered.indexOf("---\napiVersion: apps/v1"),
    );

    expect(config).toContain("mcpAuthentication:");
    expect(config).toContain("providers:");
    expect(config).toContain("- issuer: https://unavailable.example.com");
    expect(config).not.toMatch(/\n\s+issuer: https:\/\/unavailable\.example\.com/);
  });

  test("ships a JSON schema that rejects invalid chart values", async () => {
    const schema = await Bun.file("deploy/k8s/chart/values.schema.json").json();
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");

    const result = boundedSpawnSync([
      "helm",
      "template",
      "mcp-gateway",
      "deploy/k8s/chart",
      "--set-string",
      "agentgateway.replicas=not-a-number",
    ]);

    assertHelmRejected(result);
    expect(result.stderr.toString()).toMatch(/agentgateway(?:\.|\/)replicas/);
  });

  test("ships Flux and Argo CD consumer examples", async () => {
    const flux = await readExample("flux-helmrelease.yaml");
    const argo = await readExample("argocd-application.yaml");

    expect(flux).toContain("kind: HelmRelease");
    expect(flux).toContain("kind: OCIRepository");
    expect(flux).toContain("oci://ghcr.io/apelogic-ai/charts/mcp-gateway");
    expect(flux).toContain("chartRef:");
    expect(flux).toContain("valuesFrom:");
    expect(argo).toContain("kind: Application");
    expect(argo).toContain("repoURL: ghcr.io/apelogic-ai/charts");
    expect(argo).toContain("chart: mcp-gateway");
    expect(argo).toContain("$values/");
  });

  test("documents the external platform issuer and typed governance contract", async () => {
    const guide = await Bun.file("docs/external-platform-issuer.md").text();
    const chartReadme = await Bun.file("deploy/k8s/chart/README.md").text();

    for (const content of [guide, chartReadme]) {
      expect(content).toContain("policy.opaUrl");
      expect(content).toContain("taskToolAuthorization.allowLegacyUnscopedTaskTokens");
      expect(content).toContain("githubWrapper.oauth.redirectAfterAllowedOrigins");
      expect(content).toContain("connectionLifecycle.allowedCallers");
      expect(content).toContain("introspection.credentialSecretKeyRef");
      expect(content).toMatch(/verified GitHub email/i);
      expect(content).toMatch(/case-insensitive/i);
      expect(content).toContain("identity_mismatch");
    }
    expect(guide).toContain("provider + hop1_issuer + hop1_subject");
    expect(guide).toContain("google_workspace_gws");
    expect(guide).toContain("jira_...");
    expect(guide).toContain("AgentGateway routing by itself does not inspect");
    expect(chartReadme).toContain("dbMcp.wrapper.enabled=true");
    expect(guide).toContain("mcp-gateway-workload");
    expect(guide).toContain("values-external-platform-issuer.example.yaml");
  });

  test("public deployment examples do not contain private environment values", async () => {
    const examples = await readAllExampleFiles();
    const privatePatterns = [
      /18\.210\.100\.44/,
      /54\.211\.134\.28/,
      new RegExp(["project", "n"].join(""), "i"),
      new RegExp(`bur${"ble"}`, "i"),
      /\/Users\/lbelyaev/,
      /\/private\/tmp/,
      /client_secret\s*[:=]\s*[^<{\n]/i,
      /refresh_token\s*[:=]\s*[^<{\n]/i,
    ];

    for (const content of examples.values()) {
      for (const pattern of privatePatterns) {
        expect(content).not.toMatch(pattern);
      }
    }
  });
});

function helmTemplate(extraArgs: string[] = []): string {
  return helmTemplateForRelease("mcp-gateway", extraArgs);
}

function manifestGoldenDigest(rendered: string): string {
  const documents = parseAllDocuments(rendered).map((document) => document.toJSON());
  return createHash("sha256").update(stableManifestString(documents)).digest("hex");
}

function stableManifestString(value: unknown, key?: string): string {
  // Helm derives this rollout annotation by rendering the ConfigMap internally.
  // Its bytes vary between Helm/Sprig builds even when the resulting objects do not.
  if (key === "checksum/agentgateway-config") return JSON.stringify("<render-derived>");
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableManifestString(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((entry) => `${JSON.stringify(entry)}:${stableManifestString(record[entry], entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function helmTemplateForRelease(releaseName: string, extraArgs: string[] = []): string {
  const result = helmTemplateResultForRelease(releaseName, extraArgs);

  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

function helmTemplateResult(extraArgs: string[] = []): BoundedProcessResult {
  return helmTemplateResultForRelease("mcp-gateway", extraArgs);
}

function helmTemplateResultForRelease(
  releaseName: string,
  extraArgs: string[] = [],
): BoundedProcessResult {
  return boundedSpawnSync(["helm", "template", releaseName, "deploy/k8s/chart", ...extraArgs]);
}

function assertHelmRejected(result: BoundedProcessResult): void {
  const stderr = result.stderr.toString().slice(0, 4_096).trim() || "<empty>";
  if (result.signalCode !== null) {
    throw new Error(
      `Expected Helm validation rejection, but process terminated by signal ${result.signalCode}. stderr: ${stderr}`,
    );
  }
  if (!Number.isInteger(result.exitCode) || result.exitCode === 0) {
    throw new Error(
      `Expected Helm validation rejection with a real nonzero exit code, got ${String(result.exitCode)}. stderr: ${stderr}`,
    );
  }
}

function boundedSpawnSync(cmd: string[], timeout = HELM_PROCESS_TIMEOUT_MS): BoundedProcessResult {
  const result = Bun.spawnSync({
    cmd,
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: HELM_PROCESS_MAX_BUFFER_BYTES,
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    signalCode: result.signalCode ?? null,
  };
}

function renderedResource(rendered: string, kind: string, name: string): string {
  const resource = findRenderedResource(rendered, kind, name);

  expect(resource).toBeDefined();
  return resource!;
}

function findRenderedResource(rendered: string, kind: string, name: string): string | undefined {
  return rendered
    .split(/^---$/m)
    .find(
      (document) =>
        document.includes(`kind: ${kind}\n`) && document.includes(`\n  name: ${name}\n`),
    );
}

function deploymentEnvValue(deployment: string, name: string): string {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`- name: ${escapedName}\\n\\s+value: ("(?:[^"\\\\]|\\\\.)*")`, "u").exec(
    deployment,
  );

  expect(match?.[1]).toBeString();
  return JSON.parse(match![1]!) as string;
}

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function assertBoundedBrokerServiceReferences(rendered: string, label: string): void {
  const resourceIdentities = new Set<string>();
  for (const document of parseAllDocuments(rendered)) {
    const resource = document.toJSON() as { kind?: unknown; metadata?: { name?: unknown } } | null;
    if (typeof resource?.metadata?.name === "string") {
      expect(
        resource.metadata.name.length,
        `${label}: ${String(resource.kind)} metadata.name`,
      ).toBeLessThanOrEqual(63);
      const identity = `${String(resource.kind)}/${resource.metadata.name}`;
      expect(resourceIdentities.has(identity), `${label}: duplicate ${identity}`).toBe(false);
      resourceIdentities.add(identity);
    }
  }

  const serviceName = brokerServiceName(rendered);
  expect(serviceName, label).toBeString();
  expect(serviceName.length, label).toBeLessThanOrEqual(63);
  expect(serviceName, label).toMatch(/^[a-z](?:[-a-z0-9]*[a-z0-9])?$/);
  expect(serviceName, label).toEndWith("-authorization-broker");

  const brokerIngress = rendered
    .split(/^---$/m)
    .find(
      (document) =>
        document.includes("kind: Ingress\n") &&
        document.includes("app.kubernetes.io/component: agentgateway") &&
        document.includes("/.well-known/jwks.json"),
    );
  expect(brokerIngress, label).toBeDefined();
  expect(brokerIngress, label).toContain(`name: ${serviceName}`);

  const gatewayConfig = rendered
    .split(/^---$/m)
    .find(
      (document) =>
        document.includes("kind: ConfigMap\n") && document.includes("mcpAuthentication:"),
    );
  expect(gatewayConfig, label).toBeDefined();
  expect(gatewayConfig, label).toContain(`url: http://${serviceName}:8080/`);

  const githubDeployment = rendered
    .split(/^---$/m)
    .find(
      (document) =>
        document.includes("kind: Deployment\n") &&
        document.includes("app.kubernetes.io/component: github-wrapper"),
    );
  expect(githubDeployment, label).toBeDefined();
  const profiles = JSON.parse(deploymentEnvValue(githubDeployment!, "HOP1_ISSUERS_JSON")) as Array<
    Record<string, unknown>
  >;
  const broker = profiles.find((profile) => profile.name === "mcp-oauth-broker");
  expect(broker?.jwksUrl, label).toBe(`http://${serviceName}:8080/oauth/.well-known/jwks.json`);
}

function brokerServiceName(rendered: string): string {
  const service = rendered
    .split(/^---$/m)
    .find(
      (document) =>
        document.includes("kind: Service\n") &&
        document.includes("app.kubernetes.io/component: authorization-broker"),
    );
  expect(service).toBeDefined();
  const serviceName = /^\s{2}name: ([a-z0-9-]+)$/mu.exec(service!)?.[1];
  expect(serviceName).toBeString();
  return serviceName!;
}

// The broker with only the GitHub backend: the Google Workspace wrapper hosts the broker, no MCP tools.
function brokerWithoutWorkspaceBackendArgs(): string[] {
  return [
    ...brokerWithGithubArgs(),
    "--set-json",
    `agentgateway.backends=${JSON.stringify([
      {
        name: "github-mcp",
        enabled: true,
        serviceName: "github-wrapper",
        port: 8080,
        path: "/mcp",
      },
    ])}`,
  ];
}

type RenderedDocument = {
  kind?: string;
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: {
    template?: { spec?: { containers?: Array<{ env?: Array<{ name: string; value?: string }> }> } };
    ingress?: Array<{
      from?: Array<{
        podSelector?: { matchLabels?: Record<string, string> };
        namespaceSelector?: unknown;
        ipBlock?: unknown;
      }>;
      ports?: Array<{ port?: number }>;
    }>;
  };
};

function renderedDocuments(rendered: string): RenderedDocument[] {
  return parseAllDocuments(rendered)
    .map((doc) => doc.toJS() as RenderedDocument | null)
    .filter((doc): doc is RenderedDocument => doc !== null);
}

function containerEnv(doc: RenderedDocument): Array<{ name: string; value?: string }> {
  return (doc.spec?.template?.spec?.containers ?? []).flatMap((container) => container.env ?? []);
}

function componentLabel(doc: RenderedDocument): string {
  return doc.metadata?.labels?.["app.kubernetes.io/component"] ?? "";
}

function brokerWithEveryVerifierArgs(): string[] {
  return [...brokerWithGithubArgs(), ...everyBrokerVerifierArgs()];
}

// Every component besides Google Workspace and the GitHub wrapper that the chart hands the broker profile to.
function everyBrokerVerifierArgs(): string[] {
  return [
    "--set-json",
    `wrappers=${JSON.stringify(genericWrappers())}`,
    "--set",
    "dbMcp.enabled=true",
    "--set-string",
    "dbMcp.image.repository=registry.example.com/mcp/db-mcp",
    "--set-string",
    `dbMcp.image.digest=sha256:${"d".repeat(64)}`,
    "--set-json",
    `dbMcp.wrapper=${JSON.stringify(dbMcpWrapper())}`,
    "--set",
    "governedCli.enabled=true",
    "--set-string",
    `governedCli.image.digest=sha256:${"d".repeat(64)}`,
    "--set-string",
    "governedCli.kubeconfigSecretRef.name=runner-kubeconfig",
    "--set-string",
    "governedCli.kubeconfigSecretRef.key=kubeconfig",
    "--set-json",
    'governedCli.networkPolicy.ingressPeers=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}},"podSelector":{"matchLabels":{"app.kubernetes.io/component":"controller"}}}]',
    "--set",
    "remoteShell.enabled=true",
    "--set-string",
    `remoteShell.image.digest=sha256:${"e".repeat(64)}`,
    "--set-string",
    "remoteShell.aws.region=us-east-1",
    "--set",
    "remoteShell.serviceAccount.podIdentity=true",
    "--set-json",
    'remoteShell.networkPolicy.ingressPeers=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"task-runners"}}}]',
  ];
}

function brokerWithGithubArgs(): string[] {
  return [
    "--values",
    "deploy/k8s/examples/values-oauth-broker.example.yaml",
    "--set",
    "githubWrapper.enabled=true",
    "--set-string",
    "githubWrapper.secretRef.name=mcp-runtime",
    "--set-json",
    `agentgateway.backends=${JSON.stringify([
      {
        name: "google-workspace",
        enabled: true,
        serviceName: "google-workspace",
        port: 8080,
        path: "/mcp",
      },
      {
        name: "github-mcp",
        enabled: true,
        serviceName: "github-wrapper",
        port: 8080,
        path: "/mcp",
      },
    ])}`,
  ];
}

function providerCallbackRouteArgs(): string[] {
  return [
    "--values",
    "deploy/k8s/examples/values-k8s-smoke.yaml",
    "--set",
    "agentgateway.gatewayApi.httpRoute.enabled=true",
    "--set-string",
    "agentgateway.gatewayApi.httpRoute.hostname=mcp.example.com",
    "--set-json",
    'agentgateway.gatewayApi.httpRoute.parentRefs=[{"name":"shared-gateway","namespace":"gateway-system","sectionName":"https"}]',
    "--set-string",
    "agentgateway.gatewayApi.httpRoute.timeouts.request=0s",
  ];
}

function governedCliArgs(): string[] {
  return [
    "--set",
    "governedCli.enabled=true",
    "--set-string",
    `governedCli.image.digest=sha256:${"d".repeat(64)}`,
    "--set-string",
    "governedCli.kubeconfigSecretRef.name=runner-kubeconfig",
    "--set-string",
    "governedCli.kubeconfigSecretRef.key=kubeconfig",
    "--set-json",
    'hop1.issuers=[{"name":"test","issuer":"https://identity.example.com","audiences":["mcp-gateway"],"jwksUrl":"https://identity.example.com/jwks","allowedAlgorithms":["RS256"]}]',
    "--set-json",
    'governedCli.networkPolicy.ingressPeers=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}},"podSelector":{"matchLabels":{"app.kubernetes.io/component":"controller"}}}]',
  ];
}

function genericWrapperArgs(): string[] {
  return [
    ...genericWrapperBaseArgs(),
    "--set-json",
    `wrappers=${JSON.stringify(genericWrappers())}`,
  ];
}

function dbMcpArgs(): string[] {
  return [
    ...genericWrapperBaseArgs(),
    "--set",
    "dbMcp.enabled=true",
    "--set-string",
    "dbMcp.image.repository=registry.example.com/mcp/db-mcp",
    "--set-string",
    `dbMcp.image.digest=sha256:${"d".repeat(64)}`,
    "--set-json",
    'agentgateway.backends=[{"name":"db-mcp","enabled":true,"serviceName":"db-mcp","port":8080,"path":"/mcp"}]',
  ];
}

function dbMcpWrappedArgs(): string[] {
  return [...dbMcpArgs(), "--set-json", `dbMcp.wrapper=${JSON.stringify(dbMcpWrapper())}`];
}

function dbMcpWrapper(): Record<string, unknown> {
  return {
    enabled: true,
    image: {
      repository: "ghcr.io/apelogic-ai/mcp-gw-generic-wrapper",
      digest: `sha256:${"c".repeat(64)}`,
    },
    port: 8081,
    toolPrefix: "db",
    serverInfo: { name: "db-mcp-wrapper", version: "1.0.0" },
    sessions: { maxTotal: 64, maxPerPrincipal: 4, idleTtlMs: 1_800_000 },
    catalog: {
      catalogId: "db-mcp-query@1",
      tools: [
        {
          name: "protocol",
          description: "Read the db-mcp operating protocol.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true },
          grants: { actionClass: "read", operation: "db.protocol", scopes: [] },
        },
      ],
    },
  };
}

function genericWrapperBaseArgs(): string[] {
  return [
    "--set",
    "agentgateway.enabled=true",
    "--set-string",
    "agentgateway.mcpAuthentication.resourceMetadata.resource=https://mcp.example.com/mcp",
    "--set-json",
    "agentgateway.backends=[]",
    "--set-json",
    'hop1.issuers=[{"name":"fixture","issuer":"https://identity.example.com","audiences":["mcp-gateway"],"jwksUrl":"https://identity.example.com/.well-known/jwks.json","allowedAlgorithms":["EdDSA"]}]',
  ];
}

function genericWrappers(): Array<Record<string, unknown>> {
  const image = {
    repository: "ghcr.io/apelogic-ai/mcp-gw-generic-wrapper",
    digest: `sha256:${"a".repeat(64)}`,
  };
  const catalogTool = {
    name: "query",
    description: "Search public documents.",
    inputSchema: {
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    grants: { actionClass: "read", operation: "search.query", scopes: [] },
  };
  return [
    {
      name: "public-search",
      enabled: true,
      image,
      toolPrefix: "public_search",
      lifecycleRoutes: false,
      upstream: { transport: "http", url: "https://mcp.search-provider.example/mcp" },
      credential: { mode: "none" },
      serverInfo: { name: "public-search", version: "1.0.0" },
      catalog: {
        catalogId: "public-search@1",
        tools: [catalogTool],
      },
    },
    {
      name: "private-search",
      enabled: true,
      image,
      toolPrefix: "private_search",
      lifecycleRoutes: false,
      upstream: {
        transport: "http",
        url: "http://127.0.0.1:8090/mcp",
        sidecar: {
          image: {
            repository: "registry.example.com/reference/search",
            digest: `sha256:${"b".repeat(64)}`,
          },
          port: 8090,
        },
      },
      credential: {
        mode: "static_secret",
        env: "SEARCH_API_KEY",
        header: "x-api-key",
      },
      secretRef: { name: "hosted-search-credentials", envKeys: ["SEARCH_API_KEY"] },
      serverInfo: { name: "private-search", version: "1.0.0" },
      catalog: {
        catalogId: "private-search@1",
        tools: [catalogTool],
      },
    },
  ];
}

function genericOAuthWrapper(
  name: string,
  toolPrefix: string,
  providerId: string,
): Record<string, unknown> {
  const [base] = genericWrappers();
  return {
    ...base,
    name,
    toolPrefix,
    lifecycleRoutes: true,
    credential: {
      mode: "per_user_oauth",
      providerId,
      authorizationUrl: "https://identity.example.com/oauth/authorize",
      tokenUrl: "https://identity.example.com/oauth/token",
      userInfoUrl: "https://identity.example.com/oauth/userinfo",
      revocationUrl: "https://identity.example.com/oauth/revoke",
      redirectUri: `https://mcp.example.com/oauth/${providerId}/callback`,
      scopes: ["search.read"],
      clientIdEnv: "SEARCH_OAUTH_CLIENT_ID",
      clientSecretEnv: "SEARCH_OAUTH_CLIENT_SECRET",
      encryptionKeyEnv: "SEARCH_TOKEN_ENCRYPTION_KEY",
      tokenStoreDsnEnv: "TOKEN_STORE_DSN",
      identity: { idField: "sub", emailField: "email", emailVerifiedField: "email_verified" },
    },
    secretRef: {
      name: `${name}-oauth`,
      envKeys: [
        "SEARCH_OAUTH_CLIENT_ID",
        "SEARCH_OAUTH_CLIENT_SECRET",
        "SEARCH_TOKEN_ENCRYPTION_KEY",
        "TOKEN_STORE_DSN",
      ],
    },
  };
}

function lifecycleCallerArgs(includeMigrations = true): string[] {
  const args = [
    "--set",
    "connectionLifecycle.enabled=true",
    "--set-json",
    'connectionLifecycle.allowedCallers=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"gateway-system"}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":"public-gateway"}}}]',
  ];
  if (includeMigrations) {
    args.push(
      "--set",
      "oauthMigrations.enabled=true",
      "--set-string",
      "oauthMigrations.image.repository=ghcr.io/apelogic-ai/mcp-gw-generic-wrapper",
      "--set-string",
      `oauthMigrations.image.digest=sha256:${"e".repeat(64)}`,
      "--set-string",
      "oauthMigrations.secretKeyRef.name=generic-oauth",
      "--set-string",
      "oauthMigrations.secretKeyRef.key=TOKEN_STORE_DSN",
    );
  }
  return args;
}

async function readExample(fileName: string): Promise<string> {
  return Bun.file(`deploy/k8s/examples/${fileName}`).text();
}

async function readAllExampleFiles(): Promise<Map<string, string>> {
  const files = [
    "README.md",
    "argocd-application.yaml",
    "flux-helmrelease.yaml",
    "values-extra-backend.example.yaml",
    "values-external-platform-issuer.example.yaml",
    "values-enterprise-contract.example.yaml",
    "values-github-mcp.example.yaml",
    "values-generic-wrappers.example.yaml",
    "values-generic-oauth-existing-migrations.example.yaml",
    "values-jira.example.yaml",
    "values-db-mcp-wrapped.example.yaml",
    "values-google-policy.example.yaml",
    "values-customer-google-broker.example.yaml",
    "google-provider-callback.example.yaml",
    "jira-provider-callback.example.yaml",
    "values-oauth-broker.example.yaml",
    "values-private-overlay.example.yaml",
    "values-production-bundle.example.yaml",
  ];
  const contents = new Map<string, string>();

  for (const file of files) {
    contents.set(file, await readExample(file));
  }

  return contents;
}
