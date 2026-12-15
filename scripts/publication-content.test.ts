import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".ts",
  ".js",
  ".json",
  ".yaml",
  ".yml",
  ".sh",
  ".example",
  ".tf",
  ".j2",
]);

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".terraform"]);
const INTERNAL_PRODUCT_NAMES = [
  `bur${"ble"}`,
  `ste${"ward"}`,
  `ape${"gpt"}`,
  `semantic-${"grid"}`,
  `ob${"server"}`,
];
const PUBLIC_CONTRACT_IDENTIFIERS = [
  "steward.capability-catalog/v2",
  "steward.remote_shell_targets",
  '"steward":',
  "`steward`",
  "`steward-apiserver`",
  // The shared security scan, a reusable workflow in a public repository: its exact path is a public contract.
  "apelogic-ai/steward-run/.github/workflows/security-scan.yml",
];
const PRIVATE_ENVIRONMENT_PATTERNS = [
  /apelogic\.io/i,
  new RegExp(["arn", "aws"].join(":"), "i"),
  new RegExp(["dkr", "ecr"].join("\\."), "i"),
  new RegExp(["nip", "io"].join("\\."), "i"),
  new RegExp(["project", "n"].join(""), "i"),
  /\b\d{12}\b/,
];

// The internal product names a text mentions, once the public contract identifiers are taken out.
function internalProductNames(text: string): string[] {
  const content = PUBLIC_CONTRACT_IDENTIFIERS.reduce(
    (value, identifier) => value.replaceAll(identifier, ""),
    text,
  ).toLowerCase();
  return INTERNAL_PRODUCT_NAMES.filter((name) => content.includes(name));
}

describe("public repository content", () => {
  test("does not mention internal control-plane product names", async () => {
    const violations: string[] = [];

    for (const path of await listTextFiles(".")) {
      if (internalProductNames(await readFile(path, "utf8")).length > 0) {
        violations.push(path);
      }
    }

    expect(violations).toEqual([]);
  });

  test("allows only the exact shared security scan path, not the product name around it", () => {
    const scan = "apelogic-ai/steward-run/.github/workflows/security-scan.yml";
    expect(internalProductNames(`uses: ${scan}@0123456789abcdef0123456789abcdef01234567`)).toEqual(
      [],
    );
    const runner = `apelogic-ai/${"ste"}${"ward"}-run`;
    for (const text of [
      `uses: ${runner}/.github/workflows/other.yml@main`,
      `# the shared workflow in ${runner}`,
      `${scan} from ${"ste"}${"ward"}`,
    ]) {
      expect(internalProductNames(text)).not.toEqual([]);
    }
  });

  test("does not publish private environment or cloud infrastructure identifiers", async () => {
    const violations: string[] = [];

    for (const path of await listTextFiles(".")) {
      const content = await readFile(path, "utf8");
      for (const pattern of PRIVATE_ENVIRONMENT_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${path}: ${pattern.source}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("keeps cloud provisioning and environment deployment automation outside the product repo", async () => {
    const publishedPaths = await listTextFiles(".");

    expect(publishedPaths.some((path) => path.startsWith("deploy/infra/"))).toBe(false);
    expect(publishedPaths).not.toContain("scripts/deploy-dev.sh");
    expect(publishedPaths).not.toContain("scripts/dev-session.sh");
    expect(publishedPaths).not.toContain("scripts/smoke-dev-remote.sh");
    expect(publishedPaths).not.toContain("scripts/check-infra.sh");
  });

  test("publishes actionable private reporting and contributor guidance", async () => {
    const [security, contributing, codeOfConduct] = await Promise.all([
      readFile("SECURITY.md", "utf8"),
      readFile("CONTRIBUTING.md", "utf8"),
      readFile("CODE_OF_CONDUCT.md", "utf8"),
    ]);

    const privateReportingUrl = "https://github.com/apelogic-ai/mcp-gw/security/advisories/new";
    const emailAddress = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

    expect(security).toContain(privateReportingUrl);
    expect(security).not.toMatch(emailAddress);
    expect(security).toContain("Do not open a public issue");
    expect(contributing).toContain("bun run ci");
    expect(contributing).toContain("SECURITY.md");
    expect(codeOfConduct).toContain("Contributor Covenant");
    expect(codeOfConduct).toContain(privateReportingUrl);
    expect(codeOfConduct).not.toMatch(emailAddress);
  });
});

async function listTextFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".github") {
      continue;
    }

    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        files.push(...(await listTextFiles(path)));
      }
      continue;
    }

    if (isTextFile(entry.name)) {
      files.push(path);
    }
  }

  return files;
}

function isTextFile(fileName: string): boolean {
  if (fileName.includes(".")) {
    const extension = fileName.slice(fileName.lastIndexOf("."));
    return TEXT_EXTENSIONS.has(extension);
  }

  return false;
}
