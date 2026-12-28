import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import wasm from "vite-plugin-wasm";

import { boardFontAssets } from "./scripts/board-font-assets.mjs";
import { BRAND } from "./src/brand";
import { canvasColor } from "./src/canvasPalette.ts";
import { apiNavigation, publicWallpaperRequest } from "./src/pwaCachePolicy.ts";

// In Docker dev, the backend is another service ("backend"); locally it's
// 127.0.0.1. Overridable via VITE_PROXY_TARGET.
const proxyTarget = process.env.VITE_PROXY_TARGET || "http://127.0.0.1:3030";

export default defineConfig({
  base: "",
  build: {
    // esnext supports top-level await natively (needed by the wasm import), so
    // we don't need vite-plugin-top-level-await.
    target: "esnext",
    // Leave the previous showcase model in the source archive, not in the app.
    copyPublicDir: false,
    chunkSizeWarningLimit: 1000,
  },
  plugins: [
    boardFontAssets(),
    {
      name: "workspace-public-assets",
      apply: "build",
      generateBundle() {
        const dir = fileURLToPath(new URL("./public/", import.meta.url));
        const emit = (prefix = "") => {
          for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
            const fileName = prefix + entry.name;
            // Historical artwork and its adjacent licenses remain in source.
            if (fileName === "cortex-hero") continue;
            if (entry.isDirectory()) emit(fileName + "/");
            else if (entry.isFile()) this.emitFile({
              type: "asset", fileName, source: readFileSync(join(dir, fileName)),
            });
          }
        };
        emit();
      },
    },
    wasm(),
    react(),
    VitePWA({
      registerType: "prompt",
      includeAssets: ["favicon.svg", "chat-bg.svg"],
      manifest: {
        id: "/",
        name: BRAND.name,
        short_name: BRAND.name,
        description: BRAND.description,
        // Matches surface.bg in src/theme.ts, which is what the first paint
        // actually shows. A splash in a colour the app never renders reads as a
        // different product for the half-second it is up.
        theme_color: canvasColor.dark,
        background_color: canvasColor.dark,
        display: "standalone",
        orientation: "any",
        scope: "/",
        start_url: "/",
        lang: "en",
        categories: ["productivity", "business"],
        prefer_related_applications: false,
        icons: [
          { src: "pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "pwa-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
          { src: "apple-touch-icon.png", sizes: "180x180", type: "image/png" },
        ],
      },
      workbox: {
        // The app talks to the backend over /api (REST + WebSocket); never
        // cache those — only precache the built assets.
        navigateFallback: "index.html",
        navigateFallbackDenylist: [apiNavigation],
        importScripts: ["retire-legacy-wallpaper-cache.js"],
        // The chat wallpapers are 2.3 MB of JPEG the average user never opens.
        // Precaching them charges every install for them; instead they are
        // cached on first use, so picking one offline still works afterwards.
        // The legacy 3D artwork is not shipped or installed with the workspace.
        // Drawing fonts, unlike wallpapers, use the ordinary HTTP cache.
        globIgnores: [
          "**/board-assets/**",
          "**/wallpaper-*.jpg",
          "**/cortex-hero/**",
          "**/retire-legacy-wallpaper-cache.js",
        ],
        runtimeCaching: [
          {
            urlPattern: publicWallpaperRequest,
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "cortex-wallpapers-v2",
              expiration: { maxEntries: 6, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
        ],
        // Monaco's ts.worker and the main/editor bundles exceed the default
        // 2 MiB precache limit; allow them so offline mode actually works.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/api": {
        target: proxyTarget,
        changeOrigin: true,
        secure: false,
        ws: true,
      },
    },
  },
});
