import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// These checks need checkout-only CI/IAM files, so run separately from app tests inside Docker.
const root = fileURLToPath(new URL("../../", import.meta.url));
const dockerfile = await readFile(join(root, "backend/Dockerfile"), "utf8");
const buildspec = await readFile(join(root, "backend/buildspec.yml"), "utf8");
function phase(name) {
  const section = buildspec.split(`\n  ${name}:\n`)[1]?.split(/\n  \S/)[0];
  const block = section?.split("      - |\n")[1];
  assert.ok(block, `Expected a literal shell block for ${name}`);
  return block
    .split("\n")
    .map((line) => line.slice(8))
    .join("\n");
}
function stageImage(stage, overrides = {}) {
  const defaults = Object.fromEntries(
    [...dockerfile.matchAll(/^ARG (\w+)=(.+)$/gm)].map((m) => [m[1], m[2]]),
  );
  const image = dockerfile.match(
    new RegExp(`^FROM (\\S+) AS ${stage}$`, "m"),
  )?.[1];
  assert.ok(image, `Missing ${stage} stage`);
  return image.replace(
    /\$\{(\w+)\}/g,
    (_, name) => overrides[name] ?? defaults[name],
  );
}
async function runBuild({ failPublic = false, smokeOnly = false } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "gizu-container-config-"));
  const trace = join(scratch, "calls.jsonl");
  const prefix = `#!/usr/bin/env node\nconst fs=require('node:fs');const args=process.argv.slice(2);const record=(event)=>fs.appendFileSync(process.env.GIZU_BUILD_TRACE,JSON.stringify(event)+'\\n');\n`;
  try {
    for (const [name, code] of Object.entries({
      aws: `record({tool:'aws',args});if(args[0]==='ecr-public'&&process.env.GIZU_FAIL_PUBLIC==='1')process.exit(1);process.stdout.write(args[0]==='ecr-public'?'public-test-password\\n':'private-test-password\\n');`,
      docker: `if(args[0]==='login'){const password=fs.readFileSync(0,'utf8').trim();const valid=password===(args.at(-1)==='public.ecr.aws'?'public-test-password':'private-test-password');record({tool:'docker',args,valid});process.exit(valid?0:1);}record({tool:'docker',args});if(args[0]==='inspect')process.stdout.write(args.some(v=>v.includes('ExitCode'))?'0\\n':'true\\n');`,
    })) {
      const file = join(scratch, name);
      await writeFile(file, prefix + code);
      await chmod(file, 0o755);
    }
    const result = spawnSync(
      "bash",
      [
        "-c",
        smokeOnly
          ? "bash backend/scripts/smoke-container.sh local-api:test"
          : `${phase("pre_build")}\n${phase("build")}`,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          PATH: `${scratch}${delimiter}${process.env.PATH}`,
          GIZU_BUILD_TRACE: trace,
          GIZU_FAIL_PUBLIC: failPublic ? "1" : "0",
          CODEBUILD_RESOLVED_SOURCE_VERSION: "a".repeat(40),
          CODEBUILD_BUILD_ID: "gizu:test-build",
          ECR_REPOSITORY_URI:
            "123456789012.dkr.ecr.eu-central-1.amazonaws.com/test-backend",
          ECR_REGION: "eu-central-1",
          POSTGRES_IMAGE: "",
        },
      },
    );
    const events = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    return { ...result, events };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("GitHub's default build and smoke use public Docker Hub images without AWS credentials", async () => {
  assert.equal(stageImage("build"), "node:24.19.0-bookworm");
  assert.equal(stageImage("runtime"), "node:24.19.0-bookworm-slim");
  const result = await runBuild({ smokeOnly: true });
  assert.equal(result.status, 0, result.stderr);
  const database = result.events.find(
    (e) =>
      e.tool === "docker" &&
      e.args[0] === "run" &&
      e.args.includes("--network-alias"),
  );
  assert.equal(database.args.at(-1), "postgres:18-bookworm");
  assert.equal(
    result.events.some((e) => e.tool === "aws"),
    false,
  );
});

test("CodeBuild authenticates public ECR in us-east-1 before building and smoke pulls use that registry", async () => {
  const result = await runBuild();
  assert.equal(result.status, 0, result.stderr);
  const publicLogin = result.events.findIndex(
    (e) =>
      e.tool === "docker" &&
      e.args[0] === "login" &&
      e.args.at(-1) === "public.ecr.aws" &&
      e.valid,
  );
  assert.ok(publicLogin >= 0, "Public ECR must be authenticated");
  assert.deepEqual(
    result.events.find((e) => e.tool === "aws" && e.args[0] === "ecr-public")
      .args,
    ["ecr-public", "get-login-password", "--region", "us-east-1"],
  );
  const buildIndex = result.events.findIndex(
    (e) => e.tool === "docker" && e.args[0] === "build",
  );
  assert.ok(buildIndex > publicLogin);
  const args = result.events[buildIndex].args;
  const overrides = Object.fromEntries(
    args.flatMap((value, index) =>
      value === "--build-arg" ? [args[index + 1].split("=")] : [],
    ),
  );
  assert.equal(
    stageImage("build", overrides),
    "public.ecr.aws/docker/library/node:24.19.0-bookworm",
  );
  assert.equal(
    stageImage("runtime", overrides),
    "public.ecr.aws/docker/library/node:24.19.0-bookworm-slim",
  );
  const database = result.events.find(
    (e) =>
      e.tool === "docker" &&
      e.args[0] === "run" &&
      e.args.includes("--network-alias"),
  );
  assert.equal(
    database.args.at(-1),
    "public.ecr.aws/docker/library/postgres:18-bookworm",
  );
  assert.ok(
    !result.stdout.includes("test-password") &&
      !result.stderr.includes("test-password"),
  );
});

test("a failed public ECR login stops CodeBuild before any build or push", async () => {
  const result = await runBuild({ failPublic: true });
  assert.notEqual(result.status, 0);
  assert.equal(
    result.events.some(
      (e) =>
        e.tool === "docker" && ["build", "push", "run"].includes(e.args[0]),
    ),
    false,
  );
});

test("the CodeBuild role permits public-token retrieval without public repository writes", async () => {
  const policy = JSON.parse(
    await readFile(join(root, "backend/codebuild-ecr-policy.json"), "utf8"),
  );
  const actions = policy.Statement.filter((s) => s.Effect === "Allow").flatMap(
    (s) => [].concat(s.Action),
  );
  assert.ok(actions.includes("ecr-public:GetAuthorizationToken"));
  assert.ok(actions.includes("sts:GetServiceBearerToken"));
  assert.deepEqual(
    actions.filter((a) => a.startsWith("ecr-public:")),
    ["ecr-public:GetAuthorizationToken"],
  );
});
