# Birdman

A browser extension for Chrome and Firefox that lets one tab orchestrate every other tab in the browser through Chrome DevTools Protocol (CDP) messages.

The orchestrator tab speaks plain CDP JSON. Browser-level `Target.*` methods are answered by the extension in both browsers. Session-level messages differ:

| | Chrome, Edge and other Chromium browsers | Firefox |
| --- | --- | --- |
| Backend | `chrome.debugger`: every CDP domain, forwarded untouched | no debugger API exists, so a fixed set of methods is emulated with WebExtension APIs |
| Session methods | all of CDP | `Runtime.evaluate`, `Page.enable`, `Page.disable`, `Page.navigate`, `Page.reload`, `Page.bringToFront`, `Page.close`, `Page.captureScreenshot`, `Page.getFrameTree` |
| Session events | all of CDP; attaching turns on `Page.enable` | `Page.frameNavigated`, `Page.domContentEventFired`, `Page.loadEventFired`, on from attaching until `Page.disable` |
| Anything else | answered by the browser | error `-32601` naming the emulated set |
| Target ids | the browser's CDP target ids | `tab-<tabId>` |
| Child sessions (iframes, workers) | yes, through a session-level `Target.setAutoAttach` | no |

Firefox `Runtime.evaluate` always returns by value and has no object handles. It runs in the page's own world; when the page's Content Security Policy blocks `eval`, it runs in the content script world instead, which sees the same DOM but not the page's JavaScript globals.

## Install

Every release attaches two zips to the [latest release](https://github.com/AnEntrypoint/birdman/releases/latest). Download the one for your browser:

| Browser | Download | How to load it |
| --- | --- | --- |
| Chrome, Edge, Brave, Opera or any Chromium browser | [birdman-chrome.zip](https://github.com/AnEntrypoint/birdman/releases/latest/download/birdman-chrome.zip) | Load unpacked |
| Firefox 128 or later | [birdman-firefox.zip](https://github.com/AnEntrypoint/birdman/releases/latest/download/birdman-firefox.zip) | Load Temporary Add-on |

### Chrome and other Chromium browsers

1. Download `birdman-chrome.zip` and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the unzipped folder, the one that contains `manifest.json`.
4. Pin Birdman to the toolbar from the puzzle-piece menu.

Chrome shows an infobar saying Birdman started debugging the browser on each tab it controls. That is the `debugger` permission at work, not an error.

### Firefox

1. Download `birdman-firefox.zip` and unzip it.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and choose `manifest.json` inside the unzipped folder.

Firefox removes temporary add-ons when it quits, so repeat step 3 each time you start it. A permanent install needs an add-on signed by addons.mozilla.org, which this project does not do yet.

### Build from source

```sh
git clone https://github.com/AnEntrypoint/birdman
cd birdman
npm install
npm run build
```

This writes `.output/chrome-mv3` and `.output/firefox-mv2`, which you load as above. `npm run dev` and `npm run dev:firefox` start a browser with the extension loaded and reload it on change. `npm run zip` writes the two release zips into `.output/`.

### Use it

1. Open the page that should orchestrate the browser. `npm run demo` serves a small one.
2. Click the Birdman toolbar button on that tab. The badge shows `ON`.
3. Click the button again on the same tab to release it.

A page that Birdman is not active on answers `connect()` with error `-32010` ("activate Birdman on this tab"). A page with no Birdman at all gets `-32011`. To skip step 2 for a site you trust, list it under Birdman's options: a tab on a listed site becomes the orchestrator by itself when none is active, and when the orchestrator tab closes, an open listed tab takes over.

Only one tab is the orchestrator at a time. The grant follows the tab across reloads and same-origin navigations, and is dropped when the tab closes or navigates to another origin. A `file:` page, or any page whose origin is opaque, is same-origin only with itself: its grant follows reloads and fragment changes, and is dropped when the tab loads another document. Every script running in the top frame of the orchestrator page can drive the browser, so grant it only to a page you trust.

## Use from the orchestrator page

`client/birdman.js` is a dependency-free ES module, so it can be served from your own site or any CDN. The same client works against both browsers. Every release attaches it as `birdman-client.js`, so a site can vendor the latest client from `https://github.com/AnEntrypoint/birdman/releases/latest/download/birdman-client.js`.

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
| `connect({ timeoutMs, requestTimeoutMs })` | a connected `Birdman`; `timeoutMs` bounds the connection, `requestTimeoutMs` every request (none by default) |
| `birdman.send(method, params, sessionId, { timeoutMs })` | the CDP result, or a `BirdmanError` with the CDP `code` |
| `birdman.on(method, listener, sessionId)` / `onAny(listener)` | an unsubscribe function |
| `birdman.onStateChange(listener)` | `ready`, `reset` (the link dropped and is reopening) or `closed` (the grant was released) |
| `birdman.targets()` / `open(url, options)` / `close(targetId)` | shorthands over `Target.*` |
| `birdman.find({ title, url })` | the targets whose title or URL matches; a string matches as a substring, a `RegExp` by `test` |
| `birdman.attach(targetId or matcher)` | a session for a target id, or for the first tab that `find` matches; throws when none matches |
| `session.evaluate(expression or function, ...args)` | the page's value; an exception becomes a `BirdmanError` |
| `session.type(selector, text)`, `session.click(selector)`, `session.submit(selector, { confirm, timeoutMs })` | page actions, described below |
| `birdman.fetch(input, init)` | a `Response` for a site the page may not reach itself, described below |
| `birdman.transport()` | a raw string transport (`send`, `onmessage`, `onclose`, `close`) for a CDP library |

Requests have no time limit by default, because a CDP call takes as long as the page makes it: `Runtime.evaluate` with `awaitPromise` waits for the page's promise, however long it takes. `connect({ requestTimeoutMs })` sets a limit for every request of that client, and the last argument of `send` (`session.send(method, params, { timeoutMs })` on a session) sets one for a single request, or lifts the client's with `Infinity`. A request with no answer within its limit rejects with a `BirdmanError` whose `code` is `TIMED_OUT` (`-32012`). The limit ends only the wait: the browser still carries the request out, and its late reply is dropped. A limit that is not a number above 0 and at most 2147483647, or `Infinity`, throws a `RangeError`. Browsers throttle timers in a background tab, so an orchestrator tab that is not in front may reject up to about a second late. `session.evaluate` and the page actions use the client's limit.

`Browser.getVersion` reports `Chrome/<version>` or `Firefox/<version>` in `product`, which tells the page which backend it is talking to.

## Page actions

`type`, `click` and `submit` act on the first element that matches a CSS selector. In Chrome they send trusted input through `Input.*`. Where the browser has no `Input` domain (Firefox), they fall back to a call in the page and report it as `method: 'script'`. Each action checks its effect before it returns:

- `type` reads the field back and throws when its value differs from the text.
- `click` throws when no element matches. A headed browser drops mouse input aimed at a hidden tab, so `click` first brings a background tab to the front (`Page.bringToFront`), waits until the tab is visible and has drawn a frame, and throws if it does not; the result carries `activated: true` when it did. Where it sends trusted input (`method: 'input'`), `click` then waits up to one second for the page to receive a trusted `click` event and throws when none arrives, so a dropped input is an error, never a success. `submit` and single-line `type` reach a background tab without that; a text with line breaks brings the tab to the front first, because a hidden tab drops the key presses that make them.
- `submit` requests the form's submit and waits for the page to navigate, or for `confirm`, a JavaScript expression that must become truthy in the page. It throws when no submit event fires (validation may have stopped it) or when neither confirmation arrives within `timeoutMs` (10 seconds by default). Without `confirm`, a submit that stays on the same page is not confirmed.

## Tab lifecycle

A tab that the orchestrator opens with `Target.createTarget`, sent to the browser or to an attached tab's session, belongs to the grant. Releasing the grant (clicking the toolbar button again, navigating the orchestrator off its origin, or closing the orchestrator tab) closes every such tab that is still open. A tab closed with `Target.closeTarget` is not closed again. Tabs that the orchestrator only attaches to are detached and left open. Clicking the toolbar button on a tab that the grant opened keeps that tab: it becomes the orchestrator, and only the other tabs close.

## Events for attached tabs

Attaching to a tab turns on its page events for the orchestrator, so the client does not need `Page.enable`: `Page.frameNavigated`, `Page.domContentEventFired` and `Page.loadEventFired` arrive with that tab's session id. Each attached tab's title or URL changes arrive as `Target.targetInfoChanged`, and closing an attached tab sends `Target.targetDestroyed`. These two events reach the client whether or not `Target.setDiscoverTargets` is on, and a tab that was attached during a grant still sends `Target.targetDestroyed` after the client detached it. Page events stop when the client sends `Page.disable`. Chrome and Firefox send the same events; Firefox's page events come from `webNavigation`, its target events from `tabs.onUpdated` and `tabs.onRemoved`.

## Fetch sites that refuse web pages

A page may only read a site that allows it (CORS). `birdman.fetch` asks the extension to make the request instead, so the orchestrator page can reach the rest:

```js
const birdman = await connect();
const reply = await birdman.fetch('https://api.example.com/v1/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ stream: true }),
  signal,
});
for await (const chunk of reply.body) console.log(chunk);
```

It takes what `fetch` takes and answers with a `Response` whose body streams. Only `http` and `https` are fetched. No cookie of the browser's is sent or stored. There is no time limit: `signal` or cancelling the body ends the request, as does releasing the grant or reloading the page. The response's `url` is empty.

An extension older than 0.5.0 answers with error `-32601`.

## Remote control from the command line

A command line on another machine can drive this browser. The connection is peer to peer: no ports, no server, nothing to set up.

1. In the browser, open Birdman's options (right-click the toolbar button, **Options**) and click **Share this browser**. Copy the invite. Treat it like a password: whoever holds it can drive every tab.
2. On the other machine (Node 22 or later):

```sh
npx -p github:AnEntrypoint/birdman birdman pair   # paste the invite, it is not echoed
npx -p github:AnEntrypoint/birdman birdman tabs
```

The invite is stored in `~/.birdman/remote.json` (mode 0600; `BIRDMAN_HOME` moves it). `birdman unpair` forgets it.

| Command | What it does |
| --- | --- |
| `status` | the selected connection route, whether it is relayed, and the port mapping |
| `tabs` | list tabs: id, title, URL |
| `open <url> [--new-window]`, `close <tab>`, `activate <tab>` | open, close, bring to front |
| `eval <tab> <expression>` | print the value |
| `click <tab> <selector>`, `type <tab> <selector> <text>`, `submit <tab> <selector>` | the page actions above |
| `screenshot <tab> [file.png]` | save a screenshot |
| `cdp <method> [json] [--tab <tab>]` | raw CDP (Chromium: every method; Firefox: the emulated set) |
| `attach <tab>` | stay connected to one tab; the commands above then drop the `<tab>` argument |
| `shell` | stay connected and read commands from a prompt or a pipe |

`<tab>` is a target id, or part of the tab's title or URL. Tabs opened from the command line stay open when it disconnects.

The toolbar badge reads `SH` while the browser is shared and `RC` while a controller is connected. Clicking the toolbar button while `RC` (or `RLY`) is showing revokes the invite at once; **Stop sharing** in the options does the same at any time. A wrong or revoked invite gets no connection at all.

### Networking

The two ends find each other through public nostr relays, which carry only negotiation messages, each encrypted to its peer: no address is readable on a relay, and no command or page data ever goes through one. Commands and replies travel over WebRTC data channels, end-to-end encrypted. The networking is [wireweave](https://github.com/AnEntrypoint/wireweave), and tries in this order:

1. **Direct**, with every technique the platform allows: six STUN servers, host and server-reflexive candidates, router port mapping (PCP, NAT-PMP, UPnP) from the command line, port prediction for symmetric NAT, repeated ICE restarts, and a retry after a network change. Three rounds before anything else.
2. **Forwarding through another controller** that holds the same invite and reaches both ends (for example a `birdman shell` left open on a third machine). The traffic stays encrypted end to end, so the forwarder cannot read or change it.
3. **TURN**, only when both have failed and you have configured a server on both ends. Commands print `WARNING: RELAYED CONNECTION`, the browser badge reads `RLY` and its options page says so, and wireweave keeps retrying a direct connection and moves back to it without dropping the session.

A TURN server for the command line goes in `~/.birdman/turn.json` (mode 0600) or the file named by `BIRDMAN_TURN_FILE`:

```json
{ "url": "turn:turn.example.org:3478", "username": "name", "password": "secret" }
```

and for the browser in the options page. Birdman ships no TURN server: with none configured nothing is ever relayed, and a connection that cannot be made fails with the reason. Browsers cannot open router ports, and two browsers cannot use ICE over TCP, so those measures apply only where the platform allows them. `birdman status` prints the route in use: `direct`, `forwarded` or `turn`.

