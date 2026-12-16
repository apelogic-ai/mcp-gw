import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

// Docker Hub refuses hosted runners, so CI pulls Docker Hub images through Google's public mirror: the daemon for
// the buildx builder image, `docker run` and Compose, and buildkit for Dockerfile base images. References and
// digests stay as they are.

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

const MIRROR_STEP = "Pull Docker Hub images through mirror.gcr.io";
const BUILDKIT_MIRROR = '[registry."docker.io"]\n  mirrors = ["mirror.gcr.io"]\n';

const ci = (): Workflow =>
  parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")) as Workflow;

const usesDocker = (step: Step): boolean =>
  step.name !== MIRROR_STEP &&
  ((step.uses?.startsWith("docker/") ?? false) ||
    /\bdocker\b|\bintegration:/u.test(step.run ?? ""));

const mirrorMissing = (workflow: Workflow): string[] =>
  Object.entries(workflow.jobs).flatMap(([name, job]) => {
    const steps = job.steps ?? [];
    const firstDocker = steps.findIndex(usesDocker);
    if (firstDocker < 0) return [];
    const mirror = steps.findIndex((step) => step.name === MIRROR_STEP);
    const buildx = steps.filter((step) => step.uses?.startsWith("docker/setup-buildx-action@"));
    return mirror >= 0 &&
      mirror < firstDocker &&
      buildx.every((step) => step.with?.["buildkitd-config-inline"] === BUILDKIT_MIRROR)
      ? []
      : [name];
  });

function runMirrorStep(existing: string | undefined, reportedMirrors: string) {
  const directory = mkdtempSync(join(tmpdir(), "docker-mirror-"));
  try {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const config = join(directory, "daemon.json");
    if (existing !== undefined) writeFileSync(config, existing);
    const calls = join(directory, "calls");
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("sudo", 'exec "$@"');
    stub("systemctl", `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`);
    stub("docker", `printf '%s\\n' ${JSON.stringify(reportedMirrors)}`);
    const step = ci().jobs["local-integration"]?.steps?.find((entry) => entry.name === MIRROR_STEP);
    const script = step?.run ?? "";
    expect(script).toContain("/etc/docker/daemon.json");
    const result = spawnSync("bash", ["-c", script.replaceAll("/etc/docker/daemon.json", config)], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    return {
      status: result.status,
      config: existsSync(config)
        ? (JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>)
        : undefined,
      calls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("CI Docker Hub mirror", () => {
  test("every job that uses Docker sets the mirror first, and every buildx builder uses it", () => {
    const workflow = ci();
    expect(Object.keys(workflow.jobs)).toContain("local-integration");
    expect(mirrorMissing(workflow)).toEqual([]);
  });

  test("refuses a Docker job without the mirror step, with it too late, or with an unmirrored builder", () => {
    const mirror: Step = { name: MIRROR_STEP, run: "true" };
    const buildx = (config?: string): Step => ({
      uses: "docker/setup-buildx-action@pinned",
      with: config === undefined ? {} : { "buildkitd-config-inline": config },
    });
    const run: Step = { run: "bun run integration:local" };
    expect(mirrorMissing({ jobs: { one: { steps: [buildx(BUILDKIT_MIRROR), run] } } })).toEqual([
      "one",
    ]);
    expect(mirrorMissing({ jobs: { one: { steps: [run, mirror] } } })).toEqual(["one"]);
    expect(mirrorMissing({ jobs: { one: { steps: [mirror, buildx()] } } })).toEqual(["one"]);
    expect(
      mirrorMissing({ jobs: { one: { steps: [mirror, buildx(BUILDKIT_MIRROR), run] } } }),
    ).toEqual([]);
  });

  test("keeps the runner's daemon settings, adds the mirror and restarts Docker once", () => {
    const result = runMirrorStep(
      '{"exec-opts":["native.cgroupdriver=cgroupfs"]}',
      '["https://mirror.gcr.io/"]',
    );
    expect(result.status).toBe(0);
    expect(result.config).toEqual({
      "exec-opts": ["native.cgroupdriver=cgroupfs"],
      "registry-mirrors": ["https://mirror.gcr.io"],
    });
    expect(result.calls).toBe("restart docker\n");
    expect(runMirrorStep(undefined, '["https://mirror.gcr.io/"]').config).toEqual({
      "registry-mirrors": ["https://mirror.gcr.io"],
    });
  });

  test("fails CI when Docker does not report the mirror after the restart", () => {
    expect(runMirrorStep("{}", "[]").status).not.toBe(0);
    expect(runMirrorStep("{}", "null").status).not.toBe(0);
  });
});
