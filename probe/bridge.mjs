import { spawn } from 'node:child_process';
import { connect as connectSocket } from 'node:net';
import path from 'node:path';
import { freePort, probe, root } from './kit.mjs';
import { waitFor } from './remote.mjs';

const kind = process.argv[2] ?? 'chrome';
const TOOLBAR_WIDGET_ID = 'birdman_lanmower-browser-action';
const bridgePort = Number(process.env.BIRDMAN_BRIDGE_PORT ?? (await freePort()));
let bridgeLog = [];
let bridge = null;
const startBridge = () => {
  const log = [];
  bridgeLog = log;
  bridge = spawn(process.execPath, [path.join(root, 'tools', 'birdman-bridge.mjs')], {
    env: { ...process.env, BIRDMAN_BRIDGE_PORT: String(bridgePort) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  bridge.stderr.on('data', (data) => log.push(String(data)));
};
const restartBridge = async () => {
  const exited = new Promise((resolve) => bridge.once('exit', resolve));
  bridge.kill('SIGKILL');
  await exited;
  startBridge();
};
startBridge();
process.on('exit', () => bridge.kill('SIGKILL'));

class BridgeClient {
  static async open() {
    const socket = new WebSocket(`ws://127.0.0.1:${bridgePort}/devtools/browser/birdman`);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Cannot connect to the bridge')), { once: true });
    });
    return new BridgeClient(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.replies = new Map();
    this.messages = [];
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      this.messages.push(message);
      this.replies.get(message.id)?.(message);
    });
  }

  raw(method, params = {}, sessionId) {
    const id = (this.sequence += 1);
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve) => this.replies.set(id, resolve));
  }

  async send(method, params, sessionId) {
    const reply = await this.raw(method, params, sessionId);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }

  next(predicate) {
    return waitFor('bridge message', async () => this.messages.find(predicate)).catch(() => null);
  }
}

const statusOf = (request) =>
  new Promise((resolve) => {
    const socket = connectSocket(bridgePort, '127.0.0.1', () => socket.write(request));
    let response = '';
    socket.on('data', (data) => {
      response += data;
      if (response.includes('\r\n')) {
        resolve(response.slice(0, response.indexOf('\r\n')));
        socket.destroy();
      }
    });
    socket.on('error', () => resolve('error'));
  });

const pageDriver = {
  chrome: ({ browser, serviceWorker, designate, open }) => ({
    open: async (url) => (await open(url)).session,
    evaluate: (page, expression) => browser.evaluate(page, expression),
    designate: (page, url) => designate(url),
    openExtensionPage: () => serviceWorker("chrome.tabs.create({ url: chrome.runtime.getURL('options.html'), active: false }).then(() => true)"),
  }),
  firefox: ({ browser, toolbarWindow }) => ({
    open: async (url) => {
      const { context } = await browser.send('browsingContext.create', { type: 'tab' });
      await browser.send('browsingContext.navigate', { context, url, wait: 'complete' });
      return context;
    },
    evaluate: (page, expression) => browser.evaluate(page, expression),
    designate: async (page) => {
      await browser.send('browsingContext.activate', { context: page });
      await browser.evaluate(
        await toolbarWindow(),
        `CustomizableUI.getWidget(${JSON.stringify(TOOLBAR_WIDGET_ID)}).forWindow(window).node.querySelector('.unified-extensions-item-action-button').dispatchEvent(new CustomEvent('command', { bubbles: true }))`,
      );
    },
    openExtensionPage: async () => {
      const host = await browser.evaluate(await toolbarWindow(), `WebExtensionPolicy.getByID('birdman@lanmower').mozExtensionHostname`);
      const { context } = await browser.send('browsingContext.create', { type: 'tab', background: true });
      await browser.send('browsingContext.navigate', { context, url: `moz-extension://${host}/options.html`, wait: 'complete' });
    },
  }),
};

await probe(
  `bridge-${kind}`,
  async ({ check, server, ...session }) => {
    const page = pageDriver[kind](session);
    await waitFor('extension on the bridge', async () => bridgeLog.join('').includes('extension connected'));
    const client = await BridgeClient.open();
    const { product } = await client.send('Browser.getVersion');
    check('the bridge reaches the extension', product.startsWith(kind === 'chrome' ? 'Chrome/' : 'Firefox/'), product);

    await client.send('Target.setDiscoverTargets', { discover: true });
    const { targetId } = await client.send('Target.createTarget', { url: `${server.origin}/probe/target.html?bridge` });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    const created = await client.next((message) => message.method === 'Target.targetCreated' && message.params.targetInfo.targetId === targetId);
    check('with no orchestrator tab the link receives Target.targetCreated', created, created);
    await waitFor('bridge tab loaded', async () => (await client.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId)).result.value === 'complete');
    await client.send('Runtime.evaluate', { expression: 'document.title = "renamed"' }, sessionId);
    const changed = await client.next((message) => message.method === 'Target.targetInfoChanged' && message.params.targetInfo.title === 'renamed');
    check('with no orchestrator tab the link receives Target.targetInfoChanged', changed, changed);
    const big = await client.raw('Runtime.evaluate', { expression: '"x".repeat(20000000)', returnByValue: true }, sessionId);
    check('a 20 MB reply crosses the bridge', big.result?.result?.value?.length === 20000000, big.error ?? big.result?.result?.value?.length);
    const shapeCodes = {};
    for (const [shape, params] of Object.entries({ null: null, array: [], string: 'x', number: 5 })) {
      const replies = await Promise.all([client.raw('Target.createTarget', params), client.raw('Page.navigate', params, sessionId), client.raw('Browser.setDownloadBehavior', params)]);
      shapeCodes[shape] = replies.map((reply) => reply.error?.code ?? reply.error ?? 'answered');
    }
    check('wrong-typed params answer -32602 on the link', Object.values(shapeCodes).flat().every((code) => code === -32602), shapeCodes);
    const badSession = await client.raw('Runtime.evaluate', { expression: '1' }, 5);
    check('a sessionId that is not a string answers -32600 on the link', badSession.error?.code === -32600, badSession);

    const other = await BridgeClient.open();
    const otherTarget = (await other.send('Target.createTarget', { url: `${server.origin}/probe/target.html?other` })).targetId;
    const otherSession = (await other.send('Target.attachToTarget', { targetId: otherTarget, flatten: true })).sessionId;
    const borrowed = await other.raw('Runtime.evaluate', { expression: '1' }, sessionId);
    check("a session one client attached answers -32001 to another client", borrowed.error?.code === -32001, borrowed);
    await waitFor('other tab loaded', async () => (await other.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, otherSession)).result.value === 'complete');
    await other.send('Runtime.evaluate', { expression: 'location.reload(); true' }, otherSession);
    const otherLoaded = await other.next((message) => message.method === 'Page.loadEventFired' && message.sessionId === otherSession);
    await client.send('Runtime.evaluate', { expression: 'document.title = "only mine"' }, sessionId);
    const ownChange = await client.next((message) => message.method === 'Target.targetInfoChanged' && message.params.targetInfo.title === 'only mine');
    const mentions = (message, session, target) =>
      message.id === undefined &&
      (message.sessionId === session || message.params?.sessionId === session || (target !== undefined && message.params?.targetInfo?.targetId === target));
    const leakedToFirst = client.messages.filter((message) => mentions(message, otherSession));
    const leakedToOther = other.messages.filter((message) => mentions(message, sessionId, targetId));
    check(
      "each client receives its own tabs' events and no other client's",
      otherLoaded && ownChange && leakedToFirst.length === 0 && leakedToOther.length === 0,
      { otherLoaded: Boolean(otherLoaded), ownChange: Boolean(ownChange), leakedToFirst, leakedToOther },
    );

    if (kind === 'chrome') {
      await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
      await client.send('Runtime.evaluate', { expression: "window.probeWorker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => {}, 1000)']))); true" }, sessionId);
      const worker = await client.next((message) => message.method === 'Target.attachedToTarget' && message.sessionId === sessionId && message.params.targetInfo.type === 'worker');
      const childSession = worker?.params.sessionId;
      const ownChild = childSession && (await client.raw('Runtime.evaluate', { expression: '1 + 1', returnByValue: true }, childSession));
      const foreignChild = childSession && (await other.raw('Runtime.evaluate', { expression: '1' }, childSession));
      const workerSeenByOther = other.messages.some((message) => message.method === 'Target.attachedToTarget' && message.params.sessionId === childSession);
      check(
        "a child session answers the client that holds its tab and -32001 to another",
        ownChild?.result?.result?.value === 2 && foreignChild?.error?.code === -32001 && !workerSeenByOther,
        { childSession, ownChild, foreignChild, workerSeenByOther },
      );
    }

    await other.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const third = (await client.send('Target.createTarget', { url: `${server.origin}/probe/target.html?third` })).targetId;
    const autoAttached = await other.next((message) => message.method === 'Target.attachedToTarget' && message.params.targetInfo.targetId === third);
    const firstAttachedThird = client.messages.some((message) => message.method === 'Target.attachedToTarget' && message.params.targetInfo.targetId === third);
    check("one client's Target.setAutoAttach attaches new tabs for that client only", autoAttached && !firstAttachedThird, { autoAttached: Boolean(autoAttached), firstAttachedThird });

    other.socket.close();
    const attachedFlags = async () => {
      const { targetInfos } = await client.send('Target.getTargets');
      return Object.fromEntries([['first', targetId], ['other', otherTarget], ['third', third]].map(([name, id]) => [name, targetInfos.find((target) => target.targetId === id)?.attached]));
    };
    const afterClose = await waitFor('the closed client lets go of its tabs', async () => {
      const flags = await attachedFlags();
      return flags.other === false && flags.third === false && flags;
    }).catch(() => attachedFlags());
    const { sessionId: adopted } = await client.send('Target.attachToTarget', { targetId: otherTarget, flatten: true });
    const adoptedSearch = await client.raw('Runtime.evaluate', { expression: 'location.search', returnByValue: true }, adopted);
    check(
      "a client's tabs detach when it disconnects, and another client keeps its own and can attach them",
      afterClose.first === true && afterClose.other === false && afterClose.third === false && adoptedSearch.result?.result?.value === '?other',
      { afterClose, adoptedSearch },
    );
    await client.send('Target.closeTarget', { targetId: otherTarget });
    await client.send('Target.closeTarget', { targetId: third });

    const demoUrl = `${server.origin}/demo/`;
    const demo = await page.open(demoUrl);
    await waitFor('demo loaded', () => page.evaluate(demo, 'document.readyState === "complete"'));
    await page.openExtensionPage();
    await page.designate(demo, demoUrl);
    const pageSession = await waitFor('page attaches a tab', async () =>
      page.evaluate(
        demo,
        `import('/client/birdman.js').then(async ({ connect }) => { const birdman = await connect({ timeoutMs: 1000 }); const id = await birdman.open(${JSON.stringify(`${server.origin}/probe/target.html?page`)}, { background: true }); return (await birdman.attach(id)).sessionId; })`,
      ),
    );
    const foreign = await client.raw('Runtime.evaluate', { expression: '1' }, pageSession);
    check('a session the orchestrator page attached answers -32001 on the link', foreign.error?.code === -32001, foreign);
    const { targetInfos } = await client.send('Target.getTargets');
    check('Birdman pages are not targets', !targetInfos.some((target) => /^(chrome|moz)-extension:/.test(target.url)), targetInfos.map((target) => target.url));
    await page.designate(demo, demoUrl);
    await waitFor('page tab closed by the release', async () => !(await client.send('Target.getTargets')).targetInfos.some((target) => target.url.endsWith('?page')));
    const survived = await client.raw('Runtime.evaluate', { expression: 'location.search', returnByValue: true }, sessionId);
    check('designating and releasing an orchestrator leaves the link session and its tab', survived.result?.result?.value === '?bridge', survived);

    await client.send('Target.closeTarget', { targetId });
    const destroyed = await client.next((message) => message.method === 'Target.targetDestroyed' && message.params.targetId === targetId);
    const detached = await client.next((message) => message.method === 'Target.detachedFromTarget' && message.params.sessionId === sessionId);
    check('closing an attached tab sends targetDestroyed and a detachedFromTarget that names it', destroyed && detached?.params.targetId === targetId, { destroyed, detached });
    const stale = await client.raw('Runtime.evaluate', { expression: '1' }, sessionId);
    check('the session of a closed tab answers -32001', stale.error?.code === -32001, stale);

    client.socket.send('not json');
    const malformed = await client.next((message) => message.id === undefined && message.error);
    check('a malformed request is answered with -32700', malformed?.error.code === -32700, malformed);
    const origin = await statusOf(`GET /devtools/browser/birdman HTTP/1.1\r\nHost: 127.0.0.1:${bridgePort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\nOrigin: ${server.origin}\r\n\r\n`);
    const host = await statusOf(`GET /json/version HTTP/1.1\r\nHost: rebound.example:${bridgePort}\r\n\r\n`);
    check('the bridge refuses a web Origin and a foreign Host', origin.includes('403') && host.includes('403'), { origin, host });

    const survivor = (await client.send('Target.createTarget', { url: `${server.origin}/probe/target.html?survivor` })).targetId;
    await client.send('Target.attachToTarget', { targetId: survivor, flatten: true });
    await restartBridge();
    await waitFor('extension on the restarted bridge', async () => bridgeLog.join('').includes('extension connected'));
    const fresh = await BridgeClient.open();
    const survivorAttached = async () => (await fresh.send('Target.getTargets')).targetInfos.find((target) => target.targetId === survivor)?.attached;
    const released = await waitFor('the lost clients let go of their tabs', async () => (await survivorAttached()) === false).catch(async () => ({ attachedAfterRestart: await survivorAttached() }));
    check("when the extension loses the bridge, its clients' tabs detach", released === true, released);
    await fresh.send('Target.closeTarget', { targetId: survivor });
  },
  { browser: kind, bridgePort },
);
