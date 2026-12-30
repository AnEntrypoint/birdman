import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEMO_DIRECTORIES, startServer } from '../tools/serve.mjs';
import { Bidi, Cdp, createChecklist, waitFor } from './remote.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const freePort = async () => {
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
};

const BUILT = { chrome: 'chrome-mv3', firefox: 'firefox-mv2' };
const DEFAULT_BRIDGE = 'ws://127.0.0.1:19999/';

const extensionWithBridgePort = async (built, copy, bridgePort) => {
  await cp(built, copy, { recursive: true });
  let patched = 0;
  for (const entry of await readdir(copy, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = await readFile(file, 'utf8');
    if (!text.includes(DEFAULT_BRIDGE)) continue;
    await writeFile(file, text.replaceAll(DEFAULT_BRIDGE, `ws://127.0.0.1:${bridgePort}/`));
    patched += 1;
  }
  if (patched === 0) throw new Error(`No ${DEFAULT_BRIDGE} in ${built}`);
  return copy;
};

const drivers = {
  chrome: {
    spawnArgs: (profile, { extensionPath }) => [
      process.env.CHROME_PATH ?? 'chromium',
      [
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
      process.env,
    ],
    async connect({ profile }) {
      const [debugPort, browserPath] = await waitFor('DevToolsActivePort', async () => {
        const lines = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
        return lines.length === 2 && lines;
      });
      const browser = await Cdp.open(`ws://127.0.0.1:${debugPort}${browserPath}`);
      const workerSession = await waitFor('Birdman service worker', () => browser.extensionWorker('Birdman'));
      const serviceWorker = (expression) => browser.evaluate(workerSession, expression);
      const pageUrl = (server, pathname) => `${server.origin}${pathname}`;
      return {
        browser,
        workerSession,
        serviceWorker,
        pageUrl,
        pageCount: async () => (await browser.send('Target.getTargets')).targetInfos.filter((target) => target.type === 'page').length,
        designate: (url) =>
          serviceWorker(`chrome.tabs.query({}).then((tabs) => chrome.action.onClicked.dispatch(tabs.find((tab) => tab.url === ${JSON.stringify(url)})))`),
        loaded: (session, pathname) =>
          waitFor(`${pathname} loaded`, () =>
            browser.evaluate(session, `document.readyState === "complete" && location.pathname === ${JSON.stringify(pathname)}`),
          ),
        open: async (url) => {
          const { targetId } = await browser.send('Target.createTarget', { url });
          return { targetId, session: await browser.attach(targetId) };
        },
      };
    },
  },
  firefox: {
    spawnArgs: async (profile) => [
      process.env.FIREFOX_PATH ?? path.join(homedir(), '.cache', 'birdman-firefox', 'firefox', 'firefox'),
      ['--no-remote', '--profile', profile, '--remote-debugging-port', String(await freePort()), 'about:blank'],
      { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    ],
    async connect({ debugPort, extensionPath }) {
      const browser = await waitFor('WebDriver BiDi', () => Bidi.open(`ws://127.0.0.1:${debugPort}/session`));
      await browser.send('session.new', { capabilities: {} });
      await browser.send('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
      return {
        browser,
        pageCount: async () => (await browser.send('browsingContext.getTree', {})).contexts.length,
        toolbarWindow: async () => (await browser.send('browsingContext.getTree', { 'moz:scope': 'chrome' })).contexts[0].context,
      };
    },
  },
};

export async function probe(tag, body, { browser: kind = 'chrome', servers = 1, bridgePort } = {}) {
  const driver = drivers[kind];
  const started = await Promise.all(
    Array.from({ length: servers }, () => startServer({ root, port: 0, directories: [...DEMO_DIRECTORIES, 'probe'] })),
  );
  const profile = await mkdtemp(path.join(tmpdir(), `birdman-${tag}-`));
  const built = (kind === 'chrome' && process.env.EXTENSION_PATH) || path.join(root, '.output', BUILT[kind]);
  const extensionPath = bridgePort === undefined ? built : await extensionWithBridgePort(built, `${profile}-extension`, bridgePort);
  const [command, args, env] = await driver.spawnArgs(profile, { extensionPath });
  const debugPort = args.includes('--remote-debugging-port') ? args[args.indexOf('--remote-debugging-port') + 1] : null;
  let child = spawn(command, args, { stdio: 'ignore', detached: true, env });
  const spawned = new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const { check, report } = createChecklist();
  try {
    await spawned;
    const session = await driver.connect({ profile, debugPort, extensionPath });
    let current = session;
    const restart = async () => {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      current.browser.send('Browser.close').catch(() => {});
      const late = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 15000);
      await exited;
      clearTimeout(late);
      await rm(path.join(profile, 'DevToolsActivePort'), { force: true });
      child = spawn(command, args, { stdio: 'ignore', detached: true, env });
      current = await driver.connect({ profile, debugPort, extensionPath });
      return current;
    };
    await body({ check, servers: started, server: started[0], restart, ...session });
  } catch (error) {
    check('probe ran to completion', false, error.message);
  } finally {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    await Promise.all(started.map((server) => server.close()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (extensionPath !== built) await rm(extensionPath, { recursive: true, force: true });
  }
  process.exit(report());
}

export const runner = (evaluate) => async (orchestration, ...args) =>
  JSON.parse(await evaluate(`(${orchestration})(${args.map((arg) => JSON.stringify(arg)).join(', ')})`));

export async function releaseChecks(check, { evaluate, pageCount, baselinePages, observedFirst = false }) {
  const observes = async () => {
    const states = await waitFor('closed state', () => evaluate('window.probeStates.includes("closed") && window.probeStates.join(",")'));
    check('client observes the release', states.endsWith('closed'), states);
  };
  const closes = async () => {
    const closedPages = await waitFor('opened tabs closed', async () => (await pageCount()) === baselinePages && baselinePages).catch(() => pageCount());
    check('release closes every tab the orchestrator opened', closedPages === baselinePages, { baselinePages, closedPages });
  };
  for (const step of observedFirst ? [observes, closes] : [closes, observes]) await step();
}
