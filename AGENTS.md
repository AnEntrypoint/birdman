# Birdman notes

- Probes: `CHROME_PATH=/data/cache/bin/chromium npm run probe` (Chrome 155: 22 checks, Firefox 159.0.1: 22 checks, 2026-11-10). Firefox is not installed system-wide; the probe defaults to `~/.cache/birdman-firefox/firefox/firefox`, a tarball from download.mozilla.org.
- The Chrome probe needs a Chromium build: branded Chrome ignores `--load-extension`. The playwriter browser cannot load an unpacked extension either (`Extensions.loadUnpacked` answers "Method not available"), which is why both probes start their own headless browser.
- Chrome probe clicks the toolbar button with `chrome.action.onClicked.dispatch(tab)` evaluated in the service worker.
- Firefox probe drives WebDriver BiDi. `webExtension.install` and the `moz:scope: chrome` tree need the environment variable `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`; the `--remote-allow-system-access` flag alone is refused.
- Firefox toolbar button: `.click()`, `doCommand()` and a synthetic `click` MouseEvent on `.unified-extensions-item-action-button` do nothing. A `command` CustomEvent on that button fires `browserAction.onClicked`.
- Firefox stays on Manifest V2 because `Runtime.evaluate` relies on `tabs.executeScript({ code })`, which Manifest V3 removed.
- In a Firefox content script `window.eval` runs in the page world and throws `EvalError` when the page CSP blocks eval; indirect `eval` then runs in the content script world. The probe's strict page exercises that fallback.
- `host_permissions: <all_urls>` is there so the bridge can be injected again after the orchestrator tab reloads, and Firefox needs it for `tabs.captureTab` and `tabs.executeScript`.
- The client uses string request ids (`birdman-<n>`) so that numeric ids sent through `transport()` by a CDP library never collide with its own.
