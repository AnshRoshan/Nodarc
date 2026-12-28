// Verify the registry itself, not the logged-in Docker client or a local cache.
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export async function verifyPublicImage(repository, digest, request = fetch) {
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository ?? "") ||
      repository.split("/").some(part => /^\.+$/.test(part)) ||
      !/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) {
    throw new Error("Invalid image repository or digest");
  }
  const name = repository.toLowerCase();
  const tokenUrl = new URL("https://ghcr.io/token");
  tokenUrl.searchParams.set("service", "ghcr.io");
  tokenUrl.searchParams.set("scope", `repository:${name}:pull`);
  const options = () => ({ redirect: "error", signal: AbortSignal.timeout(20_000) });
  const auth = await request(tokenUrl, options());
  if (!auth.ok) throw new Error(`Anonymous registry token request returned ${auth.status}`);
  const { token } = await auth.json();
  if (typeof token !== "string" || !token) throw new Error("Missing anonymous registry token");
  const manifest = await request(`https://ghcr.io/v2/${name}/manifests/${digest}`, {
    ...options(),
    method: "HEAD",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].join(", "),
    },
  });
  if (!manifest.ok || manifest.headers.get("docker-content-digest") !== digest) {
    throw new Error(`Anonymous manifest verification failed (HTTP ${manifest.status}); check package publication and visibility`);
  }
  return `ghcr.io/${name}@${digest}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ref = await verifyPublicImage(process.env.IMAGE_REPOSITORY, process.env.IMAGE_DIGEST);
  const summary = ["Publicly readable Linux/amd64 image manifest for this revision:", "", "`" + ref + "`", ""].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  else console.log(ref);
}
