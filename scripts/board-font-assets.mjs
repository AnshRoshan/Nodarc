// The exact, unmodified default drawing face from the locked Excalidraw
// distribution. Review font bytes and accompanying license on upgrades.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const boardFontPrefix = "board-assets/fonts/Excalifont/";
const subsets = [
  [
    "349fac6ca4700ffec595a7150a0d1e1d",
    "a0637cff365c7344d2f7a15905a1f74dceaf56b5ac2ff913d150358bed6921f0",
  ],
  [
    "3f2c5db56cc93c5a6873b1361d730c16",
    "18ea9be1dd6b5a67b057f44eba8e34cb290f88308c272bcf35c79c1a220d0d7b",
  ],
  [
    "41b173a47b57366892116a575a43e2b6",
    "c96649a5f96e2faa9143ee94e5b590b5afb08092f8d67c67f09cef332d66e4a7",
  ],
  [
    "623ccf21b21ef6b3a0d87738f77eb071",
    "b004007be100261e58188cf8a0f7e850e997702f35d57110915995cd880e49f1",
  ],
  [
    "a88b72a24fb54c9f94e3b5fdaa7481c9",
    "e4423b318e11432aff2e6e865e300b7ca270f92321a3f56632268fede01c1b48",
  ],
  [
    "b9dcf9d2e50a1eaf42fc664b50a3fd0d",
    "b424d16da4398be3e9852857a54ff70e043c8e2ec5c4444dbf7f88d7469b9859",
  ],
  [
    "be310b9bcd4f1a43f571c46df7809174",
    "4fb8ad69be9aeac5664d99e5aa3a68a27ea40c98943b80387f7cd55c034fcc93",
  ],
];
export function defaultBoardFonts(root) {
  const dir = join(
    root,
    "node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont",
  );
  const fonts = new Map();
  for (const [id, expected] of subsets) {
    const name = `Excalifont-Regular-${id}.woff2`;
    const bytes = readFileSync(join(dir, name));
    if (createHash("sha256").update(bytes).digest("hex") !== expected) {
      throw new Error(
        `Unexpected Excalifont subset: ${name}. Review the dependency and its notices.`,
      );
    }
    fonts.set(boardFontPrefix + name, bytes);
  }
  return fonts;
}
export function boardFontAssets() {
  let root;
  return {
    name: "self-host-default-board-font",
    configResolved(config) {
      root = config.root;
    },
    generateBundle() {
      for (const [fileName, source] of defaultBoardFonts(root)) {
        this.emitFile({ type: "asset", fileName, source });
      }
    },
    configureServer(server) {
      const assets = defaultBoardFonts(server.config.root);
      // Look up only pre-validated asset keys; never resolve request paths on disk.
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const path = req.url?.split("?", 1)[0];
        if (!path?.startsWith("/board-assets/")) return next();
        const bytes = assets.get(path.slice(1));
        if (!bytes) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "font/woff2");
        res.setHeader("Content-Length", bytes.length);
        res.end(req.method === "HEAD" ? undefined : bytes);
      });
    },
  };
}
