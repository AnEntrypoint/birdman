# Birdman

A Chrome extension that lets one tab orchestrate every other tab in the browser through the Chrome DevTools Protocol (CDP).

The orchestrator tab speaks plain CDP JSON messages. Browser-level `Target.*` methods are answered by the extension, and session-level messages are forwarded to the attached tab through `chrome.debugger`.

## Install

1. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked** and pick the `extension/` directory.
2. Open the page that should orchestrate, and click the Birdman toolbar button on it. The badge shows `ON`.
3. Click the button again on the same tab to release it; every controlled tab is detached.

Only one tab is the orchestrator at a time. The grant follows the tab across reloads and same-origin navigations, and is dropped when the tab closes or navigates to another origin. Every script running in the top frame of the orchestrator page can drive the browser, so grant it only to a page you trust.

## Use from the orchestrator page

`client/birdman.js` is a dependency-free ES module, so it can be served from your own site or any CDN.

```js
import { connect } from './client/birdman.js';

const birdman = await connect();
const targetId = await birdman.open('https://example.com', { background: true });
const session = await birdman.attach(targetId);
await session.send('Page.enable');
session.on('Page.loadEventFired', () => console.log('loaded'));
const { result } = await session.send('Runtime.evaluate', { expression: 'document.title' });
await session.detach();
await birdman.close(targetId);
```

| Call | Result |
| --- | --- |
| `connect({ timeoutMs })` | a connected `Birdman` |
| `birdman.send(method, params, sessionId)` | the CDP result, or a `BirdmanError` with the CDP `code` |
| `birdman.on(method, listener, sessionId)` / `onAny(listener)` | an unsubscribe function |
| `birdman.onStateChange(listener)` | `ready`, `reset` (the link dropped and is reopening) or `closed` (the grant was released) |
| `birdman.targets()` / `open(url, options)` / `attach(targetId)` / `close(targetId)` | shorthands over `Target.*` |
| `birdman.transport()` | a raw string transport (`send`, `onmessage`, `onclose`, `close`) for a CDP library |

## Browser-level methods

`Browser.getVersion`, `Target.getTargets`, `Target.getTargetInfo`, `Target.setDiscoverTargets`, `Target.setAutoAttach`, `Target.createTarget` (`url`, `newWindow`, `background`), `Target.closeTarget`, `Target.activateTarget`, `Target.attachToTarget`, `Target.detachFromTarget`, `Target.getBrowserContexts`.

Targets are the browser's tabs, minus the orchestrator tab. A tab's session id is `birdman-tab-<tabId>`, so it stays valid when the orchestrator page reloads. Sessions for iframes and workers, opened with a session-level `Target.setAutoAttach`, keep their CDP session ids.

## Without the client

The page and the extension exchange `window.postMessage` envelopes:

```js
window.postMessage({ channel: 'birdman', direction: 'down', kind: 'hello' }, location.origin);
window.postMessage({ channel: 'birdman', direction: 'down', kind: 'message', message: { id: 1, method: 'Target.getTargets' } }, location.origin);
```

Replies and events arrive as `{ channel: 'birdman', direction: 'up', kind, message }`, where `kind` is `ready`, `message`, `reset` or `closed`.

## Develop

- `npm run demo` serves the repository and prints the URL of a small orchestrator page: `http://127.0.0.1:8787/demo/`, or a free port when 8787 is taken. `PORT` pins the port.
- `npm run probe` starts a headless Chromium with the extension loaded and drives the whole path end to end. Set `CHROME_PATH` to a Chromium binary.
