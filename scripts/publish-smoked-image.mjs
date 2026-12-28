import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { verifyPublicImage } from "./verify-public-image.mjs";
import { releaseRepository, releaseImage, isReleaseRepository } from "./release-identity.mjs";

const dockerCli = args => execFileSync("docker", args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024,
});

// Docker prints the registry manifest digest on the successful tag result line.
// It is NOT the local image ID. Never infer it from a tag or previous build.
function pushedDigest(stdout, tag) {
  const prefix = tag + ": digest: ";
  const matches = stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith(prefix));
  const digest = matches[0]?.slice(prefix.length).match(/^(sha256:[0-9a-f]{64}) size: [0-9]+$/)?.[1];
  if (matches.length !== 1 || !digest) throw new Error("No unambiguous manifest digest in the registry push result");
  return digest;
}

function pushSmokedRevision(env, docker, prepare) {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REPOSITORY: repo,
    GITHUB_SHA: sha, TESTED_IMAGE_ID: id, GITHUB_RUN_ATTEMPT: attempt,
    NODARC_PUBLISH: publish, NODARC_PREPARE_PACKAGE: setup } = env;
  if (event !== "workflow_dispatch" || ref !== "refs/heads/main" ||
      !isReleaseRepository(repo) || attempt !== "1" ||
      publish !== (prepare ? "false" : "true") ||
      setup !== (prepare ? "true" : "false") ||
      !/^[0-9a-f]{40}$/.test(sha ?? "") || !/^sha256:[0-9a-f]{64}$/.test(id ?? "")) {
    throw new Error("Expected a fresh, exclusive Nodarc main package setup or release with a tested image ID and full revision");
  }
  const name = releaseImage;
  const tag = "sha-" + sha;
  // Tag the ID from the passing smoke step, not a mutable local image name.
  docker(["image", "tag", id, name + ":" + tag]);
  const digest = pushedDigest(docker(["image", "push", name + ":" + tag]), tag);
  return { name, id, digest };
}

export function prepareSmokedPackage(env, docker = dockerCli) {
  // Package creation is intentionally separate from public release. Keep the
  // observed digest, but never verify/promote/advertise an unverified image.
  const { name, digest } = pushSmokedRevision(env, docker, true);
  return name + "@" + digest;
}

export function preparedPackageSummary(ref) {
  return "GHCR package setup: revision image pushed; public access has NOT been verified.\n\n" +
    "Observed package-setup digest (not a verified install reference):\n\n`" + ref + "`\n\n" +
    "No latest tag was updated. The repository owner must open the nodarc package settings " +
    "and confirm package visibility is Public (set it to Public if necessary). " +
    "Then start a fresh main build-image workflow with publish enabled and prepare_package disabled. " +
    "That release builds and tests its own image, may have a different digest, and still requires anonymous verification before latest.\n";
}

export async function publishSmokedImage(env, docker = dockerCli, verify = verifyPublicImage) {
  const { name, id, digest } = pushSmokedRevision(env, docker, false);
  const publicRef = await verify(releaseRepository, digest);
  // Do not promote latest unless the revision's exact digest is publicly readable.
  docker(["image", "tag", id, name + ":latest"]);
  if (pushedDigest(docker(["image", "push", name + ":latest"]), "latest") !== digest) {
    throw new Error("The latest tag push reported a different manifest digest");
  }
  return publicRef;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const prepare = args.length === 1 && args[0] === "--prepare-package";
  if (args.length !== 0 && !prepare) throw new Error("Unknown package operation");
  const ref = prepare ? prepareSmokedPackage(process.env) : await publishSmokedImage(process.env);
  const summary = prepare ? preparedPackageSummary(ref) :
    "Publicly readable Linux/amd64 image manifest for this smoke-tested revision:\n\n`" + ref + "`\n";
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  else console.log(prepare ? summary.trimEnd() : ref);
}
