import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../tools/serve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, 'extension');
const chromePath = process.env.CHROME_PATH ?? 'chromium';
const POLL_DELAY_MS = 100;
const POLL_ATTEMPTS = 150;

class Cdp {
  static async open(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    return new Cdp(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  send(method, params = {}, sessionId) {
    const id = (this.sequence += 1);
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async attach(targetId) {
    return (await this.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }

  async evaluate(sessionId, expression) {
    const { result, exceptionDetails } = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
}

async function waitFor(label, probe) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const value = await probe().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, POLL_DELAY_MS));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function firstOrchestration(origin) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const seen = [];
  birdman.onAny((message) => seen.push(message.method));
  const codeOf = (promise) => promise.then(() => null, (error) => error.code);
  const settle = async (label, probe) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const value = await probe().catch(() => null);
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  const { product } = await birdman.send('Browser.getVersion');
  await birdman.send('Target.setDiscoverTargets', { discover: true });
  const targetId = await birdman.open(`${origin}/probe/target.html`, { background: true });
  const session = await birdman.attach(targetId);
  const title = await settle('target title', async () => {
    const { result } = await session.send('Runtime.evaluate', {
      expression: 'document.readyState === "complete" && location.pathname === "/probe/target.html" && document.title',
    });
    return result.value;
  });
  await session.send('Page.enable');
  const loaded = new Promise((resolve) => session.on('Page.loadEventFired', (params, sessionId) => resolve(sessionId)));
  await session.send('Page.reload');
  const loadEventSessionId = await loaded;
  const screenshotLength = (await session.send('Page.captureScreenshot', { format: 'png' })).data.length;
  const targets = await birdman.targets();

  return {
    product,
    title,
    targetId,
    sessionId: session.sessionId,
    loadEventSessionId,
    screenshotLength,
    orchestratorListed: targets.some((target) => target.url.startsWith(`${origin}/demo/`)),
    targetAttached: targets.find((target) => target.targetId === targetId)?.attached,
    unknownMethodCode: await codeOf(birdman.send('Browser.close')),
    unknownSessionCode: await codeOf(birdman.send('Runtime.evaluate', { expression: '1' }, 'birdman-tab-999999')),
    sawTargetCreated: seen.includes('Target.targetCreated'),
    sawAttachedToTarget: seen.includes('Target.attachedToTarget'),
  };
}

async function secondOrchestration(first) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  window.probeStates = [];
  birdman.onStateChange((kind) => window.probeStates.push(kind));
  const destroyed = new Promise((resolve) => birdman.on('Target.targetDestroyed', (params) => resolve(params.targetId)));
  const survivingSession = birdman.session(first.sessionId);
  const { result } = await survivingSession.send('Runtime.evaluate', { expression: '6 * 7' });
  const reattached = await birdman.attach(first.targetId);
  await birdman.send('Target.setDiscoverTargets', { discover: true });
  const disposable = await birdman.open('about:blank', { background: true });
  await birdman.close(disposable);
  return {
    survivingSessionValue: result.value,
    reattachedSessionId: reattached.sessionId,
    destroyedMatches: (await destroyed) === disposable,
  };
}

const server = await startServer(root, 0);
const profile = await mkdtemp(path.join(tmpdir(), 'birdman-probe-'));
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    `--load-extension=${extensionPath}`,
    `--disable-extensions-except=${extensionPath}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const checks = [];
const check = (name, passed, observed) => checks.push({ name, passed: Boolean(passed), observed });

try {
  const [debugPort, browserPath] = await waitFor('DevToolsActivePort', async () => {
    const lines = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
    return lines.length === 2 && lines;
  });
  const browser = await Cdp.open(`ws://127.0.0.1:${debugPort}${browserPath}`);
  const worker = await waitFor('extension service worker', async () => {
    const { targetInfos } = await browser.send('Target.getTargets');
    return targetInfos.find((target) => target.type === 'service_worker' && target.url.endsWith('/background.js'));
  });
  const workerSession = await browser.attach(worker.targetId);
  const demoUrl = `${server.origin}/demo/`;
  const { targetId: orchestratorId } = await browser.send('Target.createTarget', { url: demoUrl });
  const orchestratorSession = await browser.attach(orchestratorId);
  const pageLoaded = () =>
    waitFor('orchestrator page', () =>
      browser.evaluate(orchestratorSession, 'document.readyState === "complete" && location.pathname === "/demo/"'),
    );
  const toggleOrchestrator = () =>
    browser.evaluate(
      workerSession,
      `chrome.tabs.query({}).then((tabs) => designate(tabs.find((tab) => tab.url === ${JSON.stringify(demoUrl)}))).then(() => stateLoaded).then(() => JSON.stringify(state))`,
    );

  await pageLoaded();
  const designated = JSON.parse(await toggleOrchestrator());
  check('designate records the orchestrator origin', designated.orchestratorOrigin === server.origin, designated);

  const first = await browser.evaluate(orchestratorSession, `(${firstOrchestration})(${JSON.stringify(server.origin)})`);
  check('Browser.getVersion answers', /^Chrome\//.test(first.product), first.product);
  check('Runtime.evaluate reads the controlled tab', first.title === 'birdman target', first.title);
  check('session events carry the tab session id', first.loadEventSessionId === first.sessionId, first.loadEventSessionId);
  check('Page.captureScreenshot returns data', first.screenshotLength > 1000, first.screenshotLength);
  check('orchestrator tab is not a target', first.orchestratorListed === false, first.orchestratorListed);
  check('attached flag is reported', first.targetAttached === true, first.targetAttached);
  check('unknown browser method is -32601', first.unknownMethodCode === -32601, first.unknownMethodCode);
  check('unknown session is -32001', first.unknownSessionCode === -32001, first.unknownSessionCode);
  check('Target.targetCreated emitted', first.sawTargetCreated, first.sawTargetCreated);
  check('Target.attachedToTarget emitted', first.sawAttachedToTarget, first.sawAttachedToTarget);

  await browser.send('Page.reload', {}, orchestratorSession);
  await pageLoaded();
  const second = await browser.evaluate(orchestratorSession, `(${secondOrchestration})(${JSON.stringify(first)})`);
  check('session survives an orchestrator reload', second.survivingSessionValue === 42, second.survivingSessionValue);
  check('reattach returns the same session', second.reattachedSessionId === first.sessionId, second.reattachedSessionId);
  check('Target.targetDestroyed names the closed tab', second.destroyedMatches, second.destroyedMatches);

  const released = JSON.parse(await toggleOrchestrator());
  check('release clears the orchestrator', released.orchestratorTabId === null, released.orchestratorTabId);
  check('release detaches every tab', released.attachedTabIds.length === 0, released.attachedTabIds);
  const states = await waitFor('closed state', () =>
    browser.evaluate(orchestratorSession, 'window.probeStates.includes("closed") && window.probeStates.join(",")'),
  );
  check('client observes the release', states.endsWith('closed'), states);
} catch (error) {
  check('probe ran to completion', false, error.message);
} finally {
  chrome.kill();
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = checks.filter(({ passed }) => !passed);
console.log(JSON.stringify({ total: checks.length, failed: failed.length, checks }, null, 2));
process.exit(failed.length === 0 ? 0 : 1);
