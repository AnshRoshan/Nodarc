// Pure and closure-free: Workbox serializes this callback into its generated
// service worker, so it must not rely on imports or the page's runtime.
export function publicWallpaperRequest({
  sameOrigin,
  url,
  request,
}: {
  sameOrigin: boolean;
  url: URL;
  request: Pick<Request, "method" | "destination">;
}): boolean {
  return sameOrigin &&
    request.method === "GET" &&
    request.destination === "image" &&
    url.search === "" &&
    /^\/wallpaper-(?:midnight|twilight|watercolor)\.jpg$/.test(url.pathname);
}

// The generated offline shell must not replace an API navigation, including
// the namespace root and any query on that root.
export const apiNavigation = /^\/api(?:[/?]|$)/;
