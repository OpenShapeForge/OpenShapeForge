// SPDX-License-Identifier: BUSL-1.1
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function yaml(path: string) {
  return Bun.YAML.parse(readFileSync(path, "utf8"));
}

type Step = { uses?: string; if?: string; run?: string; with?: Record<string, string> };
function gated(steps: Step[], tag: string) {
  const scan = steps.findIndex(s => s.uses === "./.github/actions/scan-image" && !s.if && s.with?.image === tag);
  const publish = steps.findIndex(s => s.if?.includes("env.PUBLISH"));
  return scan >= 0 && scan < publish;
}

for (const [file, job, tag] of [
  ["api", "build", "openshapeforge-api:ci"],
  ["api", "script-sandbox", "openshapeforge-script-sandbox:verify"],
  ["keycloak", "build", "openshapeforge-keycloak:ci"],
]) {
  test(`${tag} must be scanned before registry access`, () => {
    const workflow = yaml(`.github/workflows/docker-${file}.yml`) as { jobs: Record<string, { steps: Step[] }> };
    const steps = workflow.jobs[job]!.steps;
    expect(gated(steps, tag)).toBe(true);
    const scan = steps.find(s => s.uses === "./.github/actions/scan-image")!;
    const without = steps.filter(s => s !== scan);
    expect(gated(without, tag)).toBe(false);
    expect(gated([...without, scan], tag)).toBe(false);
    if (job === "build") {
      const stage = steps.findIndex(s => s.with?.outputs?.includes("push-by-digest=true"));
      expect(stage).toBeGreaterThan(steps.indexOf(scan));
      expect(steps[stage]!.with?.tags).toBeUndefined();
      expect(steps.findIndex(s => s.run === "bash scripts/tag-scanned-image.sh")).toBeGreaterThan(stage);
    }
  });
}

type Exception = { id: string; paths: string[]; purls: string[]; statement: string; expired_at: string };
function daysLeft(entry: Exception, now: number) {
  const exact = (a: string[]) => Array.isArray(a) && a.length > 0 &&
    a.every(x => typeof x === "string" && x.trim() && !/[?*]/.test(x));
  const expiry = Date.parse(entry.expired_at);
  if (!entry.id?.trim() || !entry.statement?.trim() || !exact(entry.paths) || !exact(entry.purls) ||
      !Number.isFinite(expiry) || new Date(expiry).toISOString().slice(0, 10) !== entry.expired_at) {
    throw new Error("Image exceptions require exact paths, PURLs, a reason and a valid expiry date");
  }
  const days = Math.ceil((expiry - now) / 86_400_000);
  if (days < 1 || days > 90) throw new Error(`${entry.id}: expiry must be within the next 90 days`);
  return days;
}

test("image exceptions are scoped, reviewed and short-lived", () => {
  for (const file of ["api", "keycloak"]) {
    const workflow = yaml(`.github/workflows/docker-${file}.yml`) as { jobs: Record<string, { steps: Step[] }> };
    for (const step of Object.values(workflow.jobs).flatMap(job => job.steps)) {
      if (step.uses !== "./.github/actions/scan-image" || !step.with?.exceptions) continue;
      const policy = yaml(step.with.exceptions) as { vulnerabilities: Exception[] };
      for (const entry of policy.vulnerabilities) {
        if (daysLeft(entry, Date.now()) <= 14) console.warn(`::warning::${entry.id} image exception expires ${entry.expired_at}`);
      }
    }
  }
});

test("incomplete, expired or indefinite exemptions fail closed", () => {
  const entry = { id: "test", paths: ["lib/example.jar"], purls: ["pkg:maven/example/lib@1"], statement: "test only", expired_at: "2026-02-01" };
  const now = Date.parse("2026-01-01");
  expect(daysLeft(entry, now)).toBe(31);
  for (const field of Object.keys(entry)) {
    expect(() => daysLeft({ ...entry, [field]: undefined }, now)).toThrow();
  }
  for (const change of [{paths: ["*"]}, {purls: []}, {expired_at: "2025-12-31"}, {expired_at: "2027-01-01"}]) {
    expect(() => daysLeft({ ...entry, ...change }, now)).toThrow();
  }
});

test("OSV covers every tracked Bun lockfile", () => {
  const listed = (cmd: string[]) => {
    const result = Bun.spawnSync(cmd);
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim().split("\n").sort();
  };
  const tracked = listed(["git", "ls-files", "bun.lock", ":(glob)**/bun.lock"]);
  const scanned = listed(["bash", "scripts/scan-dependencies.sh", "--list-lockfiles"]);
  expect(scanned).toEqual(tracked);
});

test("release tags are applied only for matching local and staged layers", () => {
  const dir = mkdtempSync(join(tmpdir(), "osf-image-gate-"));
  try {
    writeFileSync(join(dir, "docker"), `#!/bin/bash
case "$1 $2" in
  'image inspect')
    if [[ "$5" == "$SCANNED_IMAGE" ]]; then echo '["sha256:local"]'; else echo "$STAGED"; fi ;;
  'pull --platform') exit 0 ;;
  'buildx imagetools') echo "$@" ;;
  *) exit 2 ;;
esac\n`, {mode: 0o755});
    const digest = `sha256:${"a".repeat(64)}`;
    const run = (staged: string) => Bun.spawnSync(["bash", "scripts/tag-scanned-image.sh"], {env: {
      PATH: `${dir}:/usr/bin:/bin`, IMAGE: "example/app", SCANNED_IMAGE: "local:ci", DIGEST: digest,
      STAGED: staged, TAGS: "example/app:main\nexample/app:sha-test",
    }});
    const match = run('["sha256:local"]');
    expect(match.exitCode).toBe(0);
    expect(match.stdout.toString().trim()).toBe(`buildx imagetools create --tag example/app:main --tag example/app:sha-test example/app@${digest}`);
    const mismatch = run('["sha256:other"]');
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stdout.toString()).toBe("");
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
