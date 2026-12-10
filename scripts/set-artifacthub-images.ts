#!/usr/bin/env bun
/**
 * Pin release chart image metadata after the component images are published.
 * Artifact Hub receives immutable image coordinates, opt-in execution
 * services receive their published runtime digests in the packaged values,
 * and the packaged values receive every first-party image digest keyed by
 * repository (releaseImageDigests), so an install that follows the chart's
 * version runs each image by digest.
 *
 * The first-party `mcp-gw-*` images and the reviewed upstream GitHub MCP
 * Server are repinned by digest. The committed Chart.yaml keeps tag-based
 * annotations as sane defaults for local `helm template`; only the released
 * package is rewritten.
 */
import { parseDocument, parse, Scalar } from "yaml";
import { readFileSync, writeFileSync } from "node:fs";

function arg(name: string): string | undefined {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  if (index !== -1 && index + 1 < process.argv.length) {
    return process.argv[index + 1];
  }
  return undefined;
}

const chartPath = arg("chart") ?? "deploy/k8s/chart/Chart.yaml";
const valuesPath = arg("values") ?? "deploy/k8s/chart/values.yaml";

// Map of image `name:` in the annotation -> digest (sha256:...) to pin it to.
const digestByName: Record<string, string | undefined> = {
  "mcp-gw-agentgateway": arg("agentgateway-digest"),
  "mcp-gw-google-workspace": arg("google-workspace-digest"),
  "mcp-gw-github-wrapper": arg("github-wrapper-digest"),
  "mcp-gw-generic-wrapper": arg("generic-wrapper-digest"),
  "mcp-gw-governed-cli": arg("governed-cli-digest"),
  "mcp-gw-remote-shell": arg("remote-shell-digest"),
  "github-mcp-server": arg("github-mcp-server-digest"),
};

for (const [name, digest] of Object.entries(digestByName)) {
  if (!digest) {
    throw new Error(`missing digest for ${name} (pass --${name}-digest)`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`invalid digest for ${name}: ${digest}`);
  }
}

const doc = parseDocument(readFileSync(chartPath, "utf8"));
const annotationKey = "artifacthub.io/images";
const raw = doc.getIn(["annotations", annotationKey]);
if (typeof raw !== "string") {
  throw new Error(`${chartPath} has no string ${annotationKey} annotation`);
}

const images = parse(raw) as Array<{ name: string; image: string }>;
if (!Array.isArray(images)) {
  throw new Error(`${annotationKey} annotation is not a list`);
}

for (const entry of images) {
  const digest = digestByName[entry.name];
  if (!digest) continue; // leave upstream / unknown images as-is
  // Strip any existing :tag or @digest suffix, then pin by digest.
  const repository = entry.image.replace(/(?::[^/@]+|@sha256:[0-9a-f]+)$/, "");
  entry.image = `${repository}@${digest}`;
}

const rebuilt = images.map((entry) => `- name: ${entry.name}\n  image: ${entry.image}`).join("\n");

const scalar = new Scalar(`${rebuilt}\n`);
scalar.type = Scalar.BLOCK_LITERAL;
doc.setIn(["annotations", annotationKey], scalar);

writeFileSync(chartPath, doc.toString());
const values = parseDocument(readFileSync(valuesPath, "utf8"));
values.setIn(["governedCli", "image", "digest"], digestByName["mcp-gw-governed-cli"]);
values.setIn(["remoteShell", "image", "digest"], digestByName["mcp-gw-remote-shell"]);

// Every first-party image, keyed by the repository the chart itself names for it. A repository the chart
// names for a first-party image must have a digest here, or a new component would ship unpinned.
const repositoryPrefix = "ghcr.io/apelogic-ai/";
const firstPartyDigests: Record<string, string> = {};
for (const [name, digest] of Object.entries(digestByName)) {
  if (name.startsWith("mcp-gw-")) firstPartyDigests[`${repositoryPrefix}${name}`] = digest!;
}
const namedRepositories = new Set<string>();
const collect = (node: unknown): void => {
  if (Array.isArray(node)) return node.forEach(collect);
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const image = record.image as { repository?: unknown } | undefined;
  if (image && typeof image === "object" && typeof image.repository === "string") {
    namedRepositories.add(image.repository);
  }
  Object.values(record).forEach(collect);
};
collect(values.toJS());
for (const repository of namedRepositories) {
  if (repository.startsWith(`${repositoryPrefix}mcp-gw-`) && !firstPartyDigests[repository]) {
    throw new Error(`the chart names ${repository}, and the release gave no digest for it`);
  }
}
values.setIn(["releaseImageDigests"], values.createNode(firstPartyDigests));
writeFileSync(valuesPath, values.toString());
console.log(`Pinned ${annotationKey} images by digest in ${chartPath}:`);
for (const entry of images) {
  console.log(`  ${entry.name} -> ${entry.image}`);
}
