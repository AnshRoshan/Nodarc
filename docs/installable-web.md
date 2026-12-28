# Install Nodarc as a web app

On a supported browser, Nodarc offers an Install button when a native install
prompt becomes available. Choosing Install explicitly invokes that prompt;
dismissing the browser prompt does not retry it automatically. On supported
Apple mobile browsers, use the browser's Share menu and Add to Home Screen.
An already installed standalone window does not offer installation again.
Browser installation support depends on the device, secure context, and browser;
this is an installable website, not a native app-store build.

The offline notice and update notice are separate. Dismissing one never
suppresses the other. Save any in-progress edits before pressing Reload to
apply an update. If applying an update fails, the control allows another
deliberate attempt.

Offline caching covers the built application shell and explicitly shipped
public wallpapers; opening or saving workspace content still requires the
server. The runtime wallpaper rule only accepts same-origin image GETs of
the three bundled filenames, without queries; it never matches API paths or
third-party URLs. The worker attempts to retire its previous, dedicated wallpaper-only
cache when activating the stricter policy; the new rule never references that
old cache. Other application/browser caches
are not enumerated or deleted.
