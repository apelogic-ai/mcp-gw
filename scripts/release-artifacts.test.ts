import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { generatePrivateReleaseHandoff } from "./generate-private-release-handoff";
import { generateReleaseHandoff } from "./generate-release-handoff";

describe("release artifacts", () => {
  test("gates publication on candidate local, Kubernetes, and full-bundle integration", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const kubernetesSmoke = workflow.slice(
      workflow.indexOf("  kubernetes-smoke:"),
      workflow.indexOf("  publish-images:"),
    );

    expect(kubernetesSmoke).toContain("Build pinned agentgateway candidate");
    expect(kubernetesSmoke).toContain("Build generic wrapper candidate");
    expect(kubernetesSmoke).toContain("bun run integration:generic");
    expect(kubernetesSmoke).toContain("GENERIC_WRAPPER_IMAGE: mcp-gw-generic-wrapper:smoke");
    expect(kubernetesSmoke).toContain("bun run integration:local");
    expect(kubernetesSmoke).toContain('LOCAL_INCLUDE_GITHUB: "1"');
    expect(kubernetesSmoke).toContain(
      "Run broker-disabled external issuer integration smoke against candidate",
    );
    expect(kubernetesSmoke).toContain("bun run integration:external");
    expect(kubernetesSmoke).toContain("bun run integration:k8s");
    expect(kubernetesSmoke).toContain("bun run integration:k8s:broker");
    expect(kubernetesSmoke).toContain(
      "K8S_BROKER_SMOKE_AGENTGATEWAY_REPOSITORY: mcp-gw-agentgateway",
    );
    expect(kubernetesSmoke).toContain("K8S_BROKER_SMOKE_IMAGE_TAG: smoke");
    expect(kubernetesSmoke).toContain("kind load docker-image postgres:16-alpine");
    expect(kubernetesSmoke).toContain("bun run integration:bundle");
    expect(
      kubernetesSmoke.match(/LOCAL_AGENTGATEWAY_IMAGE: mcp-gw-agentgateway:smoke/g),
    ).toHaveLength(3);
    expect(kubernetesSmoke.indexOf("Build pinned agentgateway candidate")).toBeLessThan(
      kubernetesSmoke.indexOf("bun run integration:local"),
    );
    expect(workflow).not.toMatch(
      /  validate:[\s\S]*?bun run integration:local[\s\S]*?  kubernetes-smoke:/,
    );
    // Image publication stays gated on validate + the candidate smoke. Chart
    // publication additionally waits for the published-image broker fanout and
    // cached-catalog OAuth journey, so a broken immutable image set cannot be
    // packaged into a chart.
    expect(workflow).toContain("needs: [validate, kubernetes-smoke]");
    expect(workflow).toContain("released-full-bundle-smoke:");
    expect(workflow).toContain('FULL_BUNDLE_USE_PREBUILT_IMAGES: "1"');
    expect(workflow).toContain("released-kubernetes-broker-smoke,");
    expect(workflow).toContain("released-full-bundle-smoke,");
  });

  test("publishes immutable images and an OCI Helm chart with supply-chain evidence", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");

    expect(workflow).toContain("packages: write");
    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain("attestations: write");
    expect(workflow).toContain("mcp-gw-agentgateway");
    expect(workflow).toContain("mcp-gw-google-workspace");
    expect(workflow).toContain("mcp-gw-github-wrapper");
    expect(workflow).toContain("mcp-gw-generic-wrapper");
    expect(workflow).toContain("mcp-gw-governed-cli");
    expect(workflow).toContain("mcp-gw-remote-shell");
    expect(workflow).toContain("docker/build-push-action@");
    expect(workflow).toContain("actions/attest-build-provenance@");
    expect(workflow).toContain("anchore/sbom-action@");
    expect(workflow).toContain("aquasecurity/trivy-action@");
    expect(workflow).toContain("helm push");
    expect(workflow).toContain("oci://ghcr.io/${{ github.repository_owner }}/charts");
    expect(workflow).toContain("generate-release-handoff.ts");
    expect(workflow).toContain("--governed-cli-digest");
    expect(workflow).toContain("--remote-shell-digest");
    expect(workflow).toContain("--values deploy/k8s/chart/values.yaml");
    expect(workflow).toContain('VERSION="${GITHUB_REF_NAME#v}"');
    expect(workflow).toContain('VERSION="${GITHUB_REF_NAME#v}"');
    expect(workflow).not.toContain("matrix.repository }}:${{ github.ref_name }}");
    expect(workflow).toContain("Verify public artifact access");
    expect(workflow).toContain("docker buildx imagetools inspect");
    expect(workflow).toContain("helm pull");
    expect(workflow).not.toContain(":latest");
  });

  test("pins the governed CLI digest into release chart metadata and values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-gw-chart-images-"));
    const chart = join(directory, "Chart.yaml");
    const values = join(directory, "values.yaml");
    const digest = `sha256:${"a".repeat(64)}`;
    await Promise.all([
      writeFile(chart, await readFile("deploy/k8s/chart/Chart.yaml", "utf8")),
      writeFile(values, await readFile("deploy/k8s/chart/values.yaml", "utf8")),
    ]);
    const process = Bun.spawn([
      "bun",
      "scripts/set-artifacthub-images.ts",
      "--chart",
      chart,
      "--values",
      values,
      ...[
        "agentgateway",
        "google-workspace",
        "github-wrapper",
        "generic-wrapper",
        "governed-cli",
        "remote-shell",
        "github-mcp-server",
      ].flatMap((component) => [`--${component}-digest`, digest]),
    ]);

    expect(await process.exited).toBe(0);
    expect(await readFile(chart, "utf8")).toContain(`mcp-gw-governed-cli@${digest}`);
    expect(await readFile(chart, "utf8")).toContain(`mcp-gw-remote-shell@${digest}`);
    const pinnedValues = await readFile(values, "utf8");
    const governedCliValues = pinnedValues.slice(
      pinnedValues.indexOf("governedCli:"),
      pinnedValues.indexOf("googleWorkspace:"),
    );
    expect(governedCliValues).toContain(`digest: "${digest}"`);
    const remoteShellValues = pinnedValues.slice(
      pinnedValues.indexOf("remoteShell:"),
      pinnedValues.indexOf("googleWorkspace:"),
    );
    expect(remoteShellValues).toContain(`digest: "${digest}"`);
  });

  // What the release does to the chart before it packages it, on a copy: every first-party image an
  // install runs from the released registry must come out of the packaged chart pinned by digest.
  test("writes every first-party image digest into the chart, and the chart then renders them by digest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-gw-chart-digests-"));
    const chartDirectory = join(directory, "chart");
    await cp("deploy/k8s/chart", chartDirectory, { recursive: true });
    const components = [
      "agentgateway",
      "google-workspace",
      "github-wrapper",
      "generic-wrapper",
      "governed-cli",
      "remote-shell",
    ];
    // A different digest for each image, so a mix-up shows.
    const digestOf = (component: string) =>
      `sha256:${String(components.indexOf(component) + 1).repeat(64)}`;
    const pin = Bun.spawn([
      "bun",
      "scripts/set-artifacthub-images.ts",
      "--chart",
      join(chartDirectory, "Chart.yaml"),
      "--values",
      join(chartDirectory, "values.yaml"),
      ...components.flatMap((component) => [`--${component}-digest`, digestOf(component)]),
      "--github-mcp-server-digest",
      `sha256:${"f".repeat(64)}`,
    ]);
    expect(await pin.exited).toBe(0);

    const { parse } = await import("yaml");
    const values = parse(await readFile(join(chartDirectory, "values.yaml"), "utf8")) as {
      releaseImageDigests: Record<string, string>;
    };
    expect(values.releaseImageDigests).toEqual(
      Object.fromEntries(
        components.map((component) => [
          `ghcr.io/apelogic-ai/mcp-gw-${component}`,
          digestOf(component),
        ]),
      ),
    );

    const render = (extra: string[]) => {
      const result = Bun.spawnSync(["helm", "template", "mcp-gateway", chartDirectory, ...extra]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout
        .toString()
        .split("\n")
        .filter((line) => /^\s*image: .*mcp-gw-/.test(line))
        .map((line) => line.trim().replace(/^image: /, ""));
    };
    // The production bundle sets no image values: the gateway, the Google Workspace wrapper (and the
    // migrations job that uses its image) and the GitHub wrapper.
    const bundle = render([
      "--values",
      "deploy/k8s/examples/values-production-bundle.example.yaml",
    ]);
    expect(bundle.length).toBeGreaterThan(0);
    for (const image of bundle) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(new Set(bundle)).toEqual(
      new Set(
        ["agentgateway", "google-workspace", "github-wrapper"].map(
          (component) => `ghcr.io/apelogic-ai/mcp-gw-${component}@${digestOf(component)}`,
        ),
      ),
    );
    // The two execution services also keep the digest written into their own values, as before.
    const written = parse(await readFile(join(chartDirectory, "values.yaml"), "utf8")) as Record<
      string,
      { image: { digest: string } }
    >;
    expect(written.governedCli!.image.digest).toBe(digestOf("governed-cli"));
    expect(written.remoteShell!.image.digest).toBe(digestOf("remote-shell"));
  });

  test("publishes and attests the generated GitHub governance catalog", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const catalogJob = workflow.slice(
      workflow.indexOf("  publish-github-governance-catalog:"),
      workflow.indexOf("  build-platform-images:"),
    );
    const release = workflow.slice(workflow.indexOf("  release:"));

    expect(catalogJob).toContain("bun scripts/generate-github-governance-catalog.ts");
    expect(catalogJob).toContain("github-governance-catalog.json");
    expect(catalogJob).toContain("github-governance-catalog.digest");
    expect(catalogJob).toContain("actions/attest-build-provenance@");
    expect(catalogJob).toContain("subject-name: github-governance-catalog.json");
    expect(catalogJob).toContain("release-github-governance-catalog");
    expect(release).toContain("publish-github-governance-catalog");
    expect(release).toContain("dist/github-governance-catalog.json");
    expect(release).toContain('--subject "github-governance-catalog.json"');
    expect(release).toContain("cat dist/github-governance-catalog.digest");
    expect(release).toContain("sha256sum dist/github-governance-catalog.json");
  });

  test("mirrors the pinned third-party GitHub MCP Server without claiming build provenance", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const mirror = workflow.slice(
      workflow.indexOf("  mirror-github-mcp-server:"),
      workflow.indexOf("  publish-github-governance-catalog:"),
    );

    expect(mirror).toContain("bun scripts/resolve-github-mcp-source.ts");
    expect(mirror).toContain("oras cp --recursive");
    expect(mirror).toContain("cosign verify");
    expect(mirror).toContain("github/github-mcp-server/.github/workflows/docker-publish.yml");
    expect(mirror).toContain(
      'test "$(oras resolve "$SOURCE_REPOSITORY:$SOURCE_TAG")" = "$SOURCE_DIGEST"',
    );
    expect(mirror).toContain('test "$MIRROR_DIGEST" = "$SOURCE_DIGEST"');
    expect(mirror).toContain("MIRROR_REPOSITORY");
    expect(mirror).toContain("github-mcp-server.digest");
    expect(mirror).not.toContain("attest-build-provenance");
    expect(mirror).not.toContain("gh api --method PATCH");
  });

  test("pins every hosted runner to a fixed Ubuntu release", async () => {
    for (const path of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
      const workflow = await readFile(path, "utf8");
      expect({ path, floating: workflow.match(/ubuntu-latest/g) ?? [] }).toEqual({
        path,
        floating: [],
      });
      expect(workflow).toContain("ubuntu-24.04");
    }
  });

  test("builds each release architecture natively before assembling the multi-platform manifest", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");

    expect(workflow).toContain("build-platform-images:");
    expect(workflow).toContain("runner: ubuntu-24.04\n");
    expect(workflow).toContain("runner: ubuntu-24.04-arm");
    expect(workflow).toContain("platform: linux/amd64");
    expect(workflow).toContain("platform: linux/arm64");
    expect(workflow).toContain("push-by-digest=true");
    expect(workflow).toContain(
      "platform-digest-${{ matrix.component }}-${{ matrix.architecture }}",
    );
    expect(workflow).toContain(
      "${{ matrix.component }}-${{ matrix.architecture }}-arch-index.digest",
    );
    expect(workflow.match(/component: governed-cli/g)).toHaveLength(3);
    expect(workflow).toContain("dockerfile: servers/governed-cli/Dockerfile");
    expect(workflow).not.toContain(
      "dist/${{ matrix.component }}-${{ matrix.architecture }}.digest",
    );
    expect(workflow).toContain("docker buildx imagetools create");
    expect(workflow).toContain('docker buildx imagetools inspect "$IMAGE:$VERSION" --raw');
    expect(workflow).not.toContain("docker/setup-qemu-action@");
  });

  test("authenticates OCI chart provenance pushes through Docker credentials", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const publishChart = workflow.slice(
      workflow.indexOf("  publish-chart:"),
      workflow.indexOf("  release:"),
    );

    expect(publishChart).toContain("docker/login-action@");
    expect(publishChart.indexOf("docker/login-action@")).toBeLessThan(
      publishChart.indexOf("Attest chart provenance"),
    );
  });

  test("keeps private registry promotion outside the public release workflow", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");

    expect(workflow).not.toContain("promote-ecr:");
    expect(workflow).not.toContain("ECR_REGISTRY");
    expect(workflow).not.toContain("AWS_RELEASE_ROLE_ARN");
    expect(workflow).not.toContain("MCP_GW_ECR_");
    expect(workflow).not.toContain("ecr-release-handoff");
    expect(workflow).not.toContain("aws-actions/configure-aws-credentials@");
  });

  test("rejects non-public registry subjects and identifiers before creating a release", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const release = workflow.slice(workflow.indexOf("  release:"));

    expect(release).toContain("Verify public release evidence");
    expect(release).toContain("check-public-release-evidence.ts");
    expect(release).toContain("gh attestation verify");
    expect(release).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(release).toContain("--cert-identity");
    expect(release).toContain("ghcr.io/$OWNER/mcp-gw-agentgateway");
    expect(release).toContain("ghcr.io/$OWNER/mcp-gw-google-workspace");
    expect(release).toContain("ghcr.io/$OWNER/mcp-gw-github-wrapper");
    expect(release).toContain("ghcr.io/$OWNER/mcp-gw-generic-wrapper");
    expect(release).toContain("ghcr.io/$OWNER/mcp-gw-governed-cli");
    expect(release).toContain("ghcr.io/$OWNER/charts/mcp-gateway");
  });

  test("blocks releases with critical first-party vulnerabilities", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");

    expect(workflow.match(/name: Enforce zero critical vulnerabilities/g)).toHaveLength(2);
    expect(workflow.match(/exit-code: "1"/g)).toHaveLength(2);
    expect(workflow.match(/severity: CRITICAL/g)).toHaveLength(2);
  });

  test("publishes only from completed public image and chart jobs", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const release = workflow.slice(workflow.indexOf("  release:"));

    expect(release).toContain(
      "[publish-images, publish-chart, publish-github-governance-catalog, publish-sandbox-helper]",
    );
    expect(release).not.toContain("promote-ecr");
  });

  test("publishes checksummed and attested sandbox helper archives", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const build = workflow.slice(
      workflow.indexOf("  build-sandbox-helper:"),
      workflow.indexOf("  publish-sandbox-helper:"),
    );
    const publish = workflow.slice(
      workflow.indexOf("  publish-sandbox-helper:"),
      workflow.indexOf("  release:"),
    );
    const release = workflow.slice(workflow.indexOf("  release:"));

    expect(build).toContain("runner: ubuntu-24.04\n");
    expect(build).toContain("runner: ubuntu-24.04-arm");
    expect(build).toContain("target: bun-linux-x64");
    expect(build).toContain("target: bun-linux-arm64");
    expect(build).toContain("servers/governed-cli/src/sandbox-helper.ts");
    expect(build).toContain("mcp-gw-sandbox-helper-linux-${{ matrix.architecture }}.tar.gz");
    expect(build).toContain("gzip -n");
    expect(publish).toContain("mcp-gw-sandbox-helper-checksums.txt");
    expect(publish).toContain("actions/attest-build-provenance@");
    expect(publish).toContain("subject-path: dist/*.tar.gz");
    expect(publish).toContain("release-sandbox-helper");
    expect(release).toContain("publish-sandbox-helper");
    expect(release).toContain("sha256sum --check mcp-gw-sandbox-helper-checksums.txt");
    expect(release).toContain("mcp-gw-sandbox-helper-linux-amd64.tar.gz");
    expect(release).toContain("mcp-gw-sandbox-helper-linux-arm64.tar.gz");
    expect(release).toContain('--subject "mcp-gw-sandbox-helper-linux-amd64.tar.gz"');
    expect(release).toContain('--subject "mcp-gw-sandbox-helper-linux-arm64.tar.gz"');
  });

  test("publishes chart SBOM and vulnerability evidence", async () => {
    const workflow = await readFile(".github/workflows/release.yml", "utf8");
    const publishChart = workflow.slice(
      workflow.indexOf("  publish-chart:"),
      workflow.indexOf("  release:"),
    );

    expect(publishChart).toContain("helm-chart.spdx.json");
    expect(publishChart).toContain("helm-chart.vulnerabilities.json");
    expect(publishChart).toContain("anchore/sbom-action@");
    expect(publishChart).toContain("aquasecurity/trivy-action@");
  });

  test("generates a complete private registry handoff", async () => {
    const artifactsDirectory = await mkdtemp(join(tmpdir(), "mcp-gw-ecr-release-"));
    const outputPath = join(artifactsDirectory, "ecr-release-handoff.md");
    const agentgatewayDigest = `sha256:${"a".repeat(64)}`;
    const googleWorkspaceDigest = `sha256:${"b".repeat(64)}`;
    const githubWrapperDigest = `sha256:${"c".repeat(64)}`;
    const chartDigest = `sha256:${"d".repeat(64)}`;
    await Promise.all([
      writeFile(join(artifactsDirectory, "ecr-agentgateway.digest"), `${agentgatewayDigest}\n`),
      writeFile(
        join(artifactsDirectory, "ecr-google-workspace.digest"),
        `${googleWorkspaceDigest}\n`,
      ),
      writeFile(join(artifactsDirectory, "ecr-github-wrapper.digest"), `${githubWrapperDigest}\n`),
      writeFile(join(artifactsDirectory, "ecr-helm-chart.digest"), `${chartDigest}\n`),
    ]);

    await generatePrivateReleaseHandoff({
      agentgatewayRepository: "registry.example.com/mcp-gw-agentgateway",
      artifactsDirectory,
      chartRepository: "registry.example.com/charts/mcp-gw",
      githubWrapperRepository: "registry.example.com/mcp-gw-github-wrapper",
      googleWorkspaceRepository: "registry.example.com/mcp-gw-google-workspace",
      outputPath,
      releaseCommit: "0123456789abcdef",
      version: "1.2.3",
    });

    const handoff = await readFile(outputPath, "utf8");
    expect(handoff).toContain("registry.example.com/mcp-gw-agentgateway@" + agentgatewayDigest);
    expect(handoff).toContain(
      "registry.example.com/mcp-gw-google-workspace@" + googleWorkspaceDigest,
    );
    expect(handoff).toContain("registry.example.com/mcp-gw-github-wrapper@" + githubWrapperDigest);
    expect(handoff).toContain("registry.example.com/charts/mcp-gw@" + chartDigest);
    expect(handoff).toContain("0123456789abcdef");
    expect(handoff).not.toMatch(/ecr-.*\.(?:sig|pem|provenance\.json)/);
    expect(handoff).toMatch(/private\s+copies are not separately attested or signed/);
    expect(handoff).toContain("agentgateway.spdx.json");
    expect(handoff).toContain("agentgateway.vulnerabilities.json");
    expect(handoff).toContain("google-workspace.spdx.json");
    expect(handoff).toContain("google-workspace.vulnerabilities.json");
    expect(handoff).toContain("github-wrapper.spdx.json");
    expect(handoff).toContain("github-wrapper.vulnerabilities.json");
    expect(handoff).toContain("helm-chart.spdx.json");
    expect(handoff).toContain("helm-chart.vulnerabilities.json");
    expect(handoff).toContain("--repo <owner>/mcp-gw");
    expect(handoff).toContain("--cert-identity");
    expect(handoff).toContain("release.yml@refs/tags/v1.2.3");
  });

  test("defaults the chart to release-owned images without mutable tags", async () => {
    const values = await readFile("deploy/k8s/chart/values.yaml", "utf8");

    expect(values).toContain("repository: ghcr.io/apelogic-ai/mcp-gw-agentgateway");
    expect(values).not.toContain("repository: ghcr.io/apelogic-ai/agentgateway");
    expect(values).not.toContain("v2026.07.17-apelogic.1");
  });

  test("generates an operator handoff from release digests", async () => {
    const artifactsDirectory = await mkdtemp(join(tmpdir(), "mcp-gw-release-"));
    const outputPath = join(artifactsDirectory, "release-handoff.md");
    const digest = `sha256:${"a".repeat(64)}`;

    await Promise.all(
      [
        "agentgateway",
        "google-workspace",
        "github-wrapper",
        "generic-wrapper",
        "governed-cli",
        "remote-shell",
        "github-mcp-server",
        "helm-chart",
        "github-governance-catalog",
      ].map((name) => writeFile(join(artifactsDirectory, `${name}.digest`), `${digest}\n`)),
    );
    await writeFile(
      join(artifactsDirectory, "mcp-gw-sandbox-helper-checksums.txt"),
      `${"b".repeat(64)}  mcp-gw-sandbox-helper-linux-amd64.tar.gz\n${"c".repeat(
        64,
      )}  mcp-gw-sandbox-helper-linux-arm64.tar.gz\n`,
    );

    await generateReleaseHandoff({
      artifactsDirectory,
      outputPath,
      owner: "example",
      version: "1.2.3",
    });

    const handoff = await readFile(outputPath, "utf8");
    expect(handoff).toContain("oci://ghcr.io/example/charts/mcp-gateway");
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-agentgateway@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-google-workspace@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-github-wrapper@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-generic-wrapper@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-governed-cli@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-remote-shell@${digest}`);
    expect(handoff).toContain(`ghcr.io/example/mcp-gw-github-mcp-server@${digest}`);
    expect(handoff).toContain("ghcr.io/github/github-mcp-server@");
    expect(handoff).toContain("digest equality");
    expect(handoff).toContain("cosign verify");
    expect(handoff).toContain("github/github-mcp-server/.github/workflows/docker-publish.yml");
    expect(handoff).toContain("github-governance-catalog.json");
    expect(handoff).toContain("mcp-gw-sandbox-helper-linux-amd64.tar.gz");
    expect(handoff).toContain("mcp-gw-sandbox-helper-linux-arm64.tar.gz");
    expect(handoff).toContain("MCP_GW_CLI_URL");
    expect(handoff).toContain("MCP_GW_SHELL_URL");
    expect(handoff).toContain("MCP_GW_RUN_TOKEN");
    expect(handoff).toContain(
      'exec mcp-gw-sandbox-helper ${HTTPS_PROXY:+--proxy "$HTTPS_PROXY"} ${SSL_CERT_FILE:+--ca-file "$SSL_CERT_FILE"} \\\n  --run-token <placeholder> --cli-url "$MCP_GW_CLI_URL" --operation kubectl "$@"',
    );
    expect(handoff).toContain("non-secret placeholder");
    expect(handoff).toContain("must never be placed in the sandbox");
    expect(handoff).toContain("one shell command line");
    expect(handoff).toContain("not an authorization control");
    expect(handoff).toContain("server-side grants and role bindings");
    expect(handoff).toContain("exit code `125`");
    expect(handoff).toContain(`Catalog digest: \`${digest}\``);
    expect(handoff).toContain("mcp-gw.github-governance-catalog/v1");
    expect(handoff).toContain("gh attestation verify");
    expect(handoff).toContain("TOKEN_STORE_DSN");
    expect(handoff).toContain("GOOGLE_OAUTH_CLIENT_SECRET");
    expect(handoff).toContain("GITHUB_OAUTH_CLIENT_SECRET");
    expect(handoff).toContain("readiness");
    expect(handoff).toContain("8080");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.enabled");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.issuer");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.resource");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.googleCallbackUri");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.dcr.enabled");
    expect(handoff).toContain("dcr.clientTtlMs=0");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.staticClients");
    expect(handoff).toContain(
      "googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.name",
    );
    expect(handoff).toContain(
      "googleWorkspace.authorizationBroker.signingKeyring.secretKeyRef.key",
    );
    expect(handoff).toContain("googleWorkspace.authorizationBroker.activeSigningKid");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.ingressControllerPeer");
    expect(handoff).toContain("googleWorkspace.authorizationBroker.ingressSourceCidrs");
    expect(handoff).toContain("/var/run/secrets/mcp-gateway/broker/signing-jwks.json");
    expect(handoff).toContain('"keys"');
    expect(handoff).toContain("RFC 8414");
    expect(handoff).toContain("DCR-enabled mode");
    expect(handoff).toContain("static-only mode");
    expect(handoff).toContain("deployment-owned");
    expect(handoff).not.toContain("GitOps");
    expect(handoff).toContain("tested-client evidence");
    expect(handoff).toContain("does not establish compatibility");
    expect(handoff).toContain("rotating client refresh tokens");
    expect(handoff).toContain("only its digest is persisted");
    expect(handoff).toContain("exact client, principal, resource, and non-widening scope");
    expect(handoff).toMatch(/Replay\s+is serialized per family/i);
    expect(handoff).toContain("sole configured HOP-1 issuer");
    expect(handoff).toContain("resourceMetadata.authorizationServers");
    expect(handoff).toContain("public discovery authority");
  });

  test("documents the static release handoff contract", async () => {
    const handoff = await readFile("docs/release-handoff.md", "utf8");

    expect(handoff).toContain("OCI chart");
    expect(handoff).toContain("SBOM");
    expect(handoff).toContain("provenance");
    expect(handoff).toContain("vulnerability");
    expect(handoff).toContain("existing Kubernetes Secret");
    expect(handoff).toContain("TOKEN_STORE_DSN");
    expect(handoff).toContain("private values overlay");
    expect(handoff).toContain("Every successful refresh rotates that credential");
    expect(handoff).toContain("persists only its SHA-256");
    expect(handoff).toContain("Dynamic registrations persist by default");
    expect(handoff).toContain("github-governance-catalog.json");
    expect(handoff).toContain("GitHub Governance Catalog");
    expect(handoff).toContain("one shell command line");
    expect(handoff).toContain("not an authorization control");
    expect(handoff).toContain("server-side grants and role bindings");
    expect(handoff).toContain(
      'exec mcp-gw-sandbox-helper ${HTTPS_PROXY:+--proxy "$HTTPS_PROXY"} ${SSL_CERT_FILE:+--ca-file "$SSL_CERT_FILE"} \\\n  --run-token <placeholder> --cli-url "$MCP_GW_CLI_URL" --operation kubectl "$@"',
    );
    expect(handoff).toContain("exit code `125`");
  });
});
