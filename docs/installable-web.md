# Install Nodarc on your phone or computer

Your team hosts one Nodarc server. You do not need Docker or a separate database
on your device. Open the team's trusted HTTPS address in your browser. If you're
setting up the server yourself, start with [the host instructions](../README.md#run-it-self-hosted).
A `localhost` link on a phone points to the phone, not to the host computer.
Do not expose the host's plain HTTP port to make that link work.

1. Open the team instance on the device where you want to use it.
2. On a supported desktop or Android browser, select **Install** if Nodarc
   offers it, then confirm in the browser. If there is no offer, check the
   browser's install menu or continue in the tab. On iPhone or iPad, use
   **Share → Add to Home Screen** if available; turn on **Open as Web App**
   if Safari offers that switch, then tap **Add**.
3. Open Nodarc from the resulting icon and sign in to your team if prompted.
   Installing does not create an account or grant access to any project.

This is an installable website, not a native app-store build. Installation
depends on the browser and secure context. Nodarc does not offer installation
again in an installed standalone window or automatically retry a dismissed prompt.

## What works offline or in the background?

Chat and workspace content need a connection to your instance. Only the
built app shell and selected public wallpapers are cached; there is no
offline chat. Installing does not enable closed-app push.
On supported browsers you can opt into **Desktop notifications** for generic
unread alerts while the signed-in page is open but hidden or unfocused. No
names or message text appear in those alerts, and a suspended tab may not
deliver them. The in-app inbox does not require desktop notification permission.

The offline notice and update notice are separate. Dismissing one never
suppresses the other. Save any in-progress edits before selecting **Reload**
to apply an update. If applying an update fails, you can try again.

The runtime wallpaper rule only accepts same-origin image GETs of
the three bundled filenames, without queries; it never matches API paths or
third-party URLs. The worker attempts to retire its previous, dedicated wallpaper-only
cache when activating the stricter policy; the new rule never references that
old cache. Other application/browser caches
are not enumerated or deleted.
