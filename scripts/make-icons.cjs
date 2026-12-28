// Run npm run icons after editing public/favicon.svg. There is one canonical
// mark for the app and every platform. A full-bleed surround is needed when
// the launcher cuts a square into a circle, especially for maskable icons.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const sharp = require("sharp");
const out = join(__dirname, "..", "public");
const mark = readFileSync(join(out, "favicon.svg"));
async function render(file, px, scale) {
  const glyph = await sharp(mark, { density: 576 }).resize(Math.round(px * scale)).png().toBuffer();
  await sharp({ create: { width: px, height: px, channels: 4, background: "#5246b6" } })
    .composite([{ input: glyph, gravity: "center" }]).png().toFile(join(out, file));
}
Promise.all([
  render("pwa-192.png", 192, 1),
  render("pwa-512.png", 512, 1),
  render("pwa-maskable-512.png", 512, 0.88),
  render("apple-touch-icon.png", 180, 1),
]).catch((error) => { console.error(error); process.exitCode = 1; });
