/* Imported only by the generated Nodarc worker. The previous dedicated
 * wallpaper route accepted a broader URL pattern. Retire that one old
 * application cache on activation; never enumerate or erase unrelated caches.
 * New static wallpaper requests use the explicitly scoped v2 cache name. */
self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.caches.delete("wallpapers").catch(() => { /* strict new rule still applies */ })
  );
});
