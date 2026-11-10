# Birdman notes

- The probe needs a Chromium build, not branded Chrome: `CHROME_PATH=/data/cache/bin/chromium npm run probe` (17 checks, Chrome 155, 2026-11-10). Branded Chrome ignores `--load-extension`.
- The playwriter browser cannot load an unpacked extension: `Extensions.loadUnpacked` answers "Method not available" there, and its launch flags are not ours to set. That is why the probe starts its own headless Chromium.
- The probe cannot click the toolbar button. It calls `designate(tab)` in the service worker over CDP, which is the `chrome.action.onClicked` listener itself. This works only while `background.js` is a classic script whose top-level declarations are reachable from `Runtime.evaluate`; do not turn it into an ES module.
- `host_permissions: <all_urls>` is there so the bridge can be injected again after the orchestrator tab reloads.- The client uses string request ids (`birdman-<n>`) so that numeric ids sent through `transport()` by a CDP library never collide with its own.
