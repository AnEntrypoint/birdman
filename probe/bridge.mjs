import { spawn } from 'node:child_process';
import { connect as connectSocket } from 'node:net';
import path from 'node:path';
import { freePort, probe, root } from './kit.mjs';
import { waitFor } from './remote.mjs';

const kind = process.argv[2] ?? 'chrome';
const TOOLBAR_WIDGET_ID = 'birdman_lanmower-browser-action';
const bridgePort = Number(process.env.BIRDMAN_BRIDGE_PORT ?? (await freePort()));
const bridgeLog = [];
const bridge = spawn(process.execPath, [path.join(root, 'tools', 'birdman-bridge.mjs')], {
  env: { ...process.env, BIRDMAN_BRIDGE_PORT: String(bridgePort) },
  stdio: ['ignore', 'ignore', 'pipe'],
});
bridge.stderr.on('data', (data) => bridgeLog.push(String(data)));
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
  },
  { browser: kind, bridgePort },
);
