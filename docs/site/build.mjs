import { copyFile, mkdir, realpath, lstat } from "node:fs/promises";
import { resolve, dirname, join, basename, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

const folder = dirname(fileURLToPath(import.meta.url));
const root = await realpath(resolve(folder, "../.."));
const path = process.argv[2];
if (!path || process.argv.length !== 3) throw new Error("Usage: node docs/site/build.mjs <new-output-directory>");
// Only create a new directory. Never overwrite an app build or publish.
const target = resolve(path);
const output = join(await realpath(dirname(target)), basename(target));
const delta = relative(root, output);
if (!delta || (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + sep)))
  throw new Error("Use a new output directory outside the checkout.");
await mkdir(output);
const actual = await realpath(output);
const assets = join(actual, "assets");
await mkdir(assets);
async function stage(input, destination) {
  // Refuse symlinked files or parent directories. Only reviewed regular
  // source assets may enter the public artifact.
  if (!(await lstat(input)).isFile() || await realpath(input) !== resolve(input))
    throw new Error("Refusing non-regular public site input.");
  await copyFile(input, destination);
}
for (const file of ["index.html", "style.css", "demo.html", "demo.css", "demo.js", "demo-state.js"]) await stage(join(folder, file), join(actual, file));
for (const file of ["favicon.svg", "pwa-192.png"]) await stage(join(root, "public", file), join(assets, file));
for (const [source, target] of Object.entries({
  "README.md": "INSTALL.txt",
  "DEPLOY.md": "DEPLOY.txt",
  "SECURITY.md": "SECURITY.txt",
  "CONTRIBUTING.md": "CONTRIBUTING.txt",
  "LICENSE": "LICENSE.txt",
})) await stage(join(root, source), join(actual, target));
console.log("Built static Nodarc showcase in " + actual);
