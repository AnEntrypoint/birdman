import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../tools/serve.mjs';
import { Cdp, createChecklist, waitFor } from './remote.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = process.env.EXTENSION_PATH ?? path.join(root, '.output', 'chrome-mv3');
const chromePath = process.env.CHROME_PATH ?? 'chromium';
const NOT_ACTIVE = -32010;

const listed = await startServer(root, 0);
const unlisted = await startServer(root, 0);
const profile = await mkdtemp(path.join(tmpdir(), 'birdman-activation-'));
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
  { stdio: 'ignore', detached: true },
);

const { check, report } = createChecklist();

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
  const serviceWorker = (expression) => browser.evaluate(workerSession, expression);

  const openPage = async (server, tag, timeoutMs) => {
    const { targetId } = await browser.send('Target.createTarget', {
      url: `${server.origin}/probe/auto.html?tag=${tag}&timeout=${timeoutMs}`,
    });
    return { targetId, session: await browser.attach(targetId) };
  };
  const outcomeOf = (page) =>
    waitFor('connect outcome', async () => {
      const title = await browser.evaluate(page.session, 'document.title');
      if (!/^(CONNECTED|FAILED) /.test(title)) return null;
      const space = title.indexOf(' ');
      return { kind: title.slice(0, space), ...JSON.parse(title.slice(space + 1)) };
    }).catch(() => null);
  const tabIdOf = (tag) =>
    serviceWorker(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url.includes(${JSON.stringify(`tag=${tag}&`)}))?.id ?? null)`);
  const orchestratorTabId = () =>
    serviceWorker("chrome.storage.session.get('state').then(({ state }) => state?.orchestratorTabId ?? null)");

  const idle = await openPage(unlisted, 'idle', 1500);
  const idleOutcome = await outcomeOf(idle);
  check(
    'an inactive page is told to activate Birdman on this tab',
    idleOutcome?.code === NOT_ACTIVE && /activate Birdman on this tab/.test(idleOutcome.message),
    idleOutcome,
  );

  await serviceWorker(`chrome.storage.local.set({ allowedOrigins: [${JSON.stringify(listed.origin)}] }).then(() => true)`);

  const first = await openPage(listed, 'first', 12000);
  const firstOutcome = await outcomeOf(first);
  check('a listed site activates by itself when its tab loads', firstOutcome?.kind === 'CONNECTED', firstOutcome);
  const firstTab = await tabIdOf('first');
  check('the first listed tab is the orchestrator', (await orchestratorTabId()) === firstTab, { firstTab });

  const second = await openPage(listed, 'second', 2500);
  const secondOutcome = await outcomeOf(second);
  check('one orchestrator at a time: a second listed tab stays inactive', secondOutcome?.code === NOT_ACTIVE, secondOutcome);
  const secondTab = await tabIdOf('second');

  await browser.send('Target.closeTarget', { targetId: first.targetId });
  const handedOver = await waitFor('hand over to the second listed tab', async () => {
    const active = await orchestratorTabId();
    return active !== null && active === secondTab ? active : null;
  }).catch(() => null);
  check('when the orchestrator tab closes, another listed tab takes over', handedOver === secondTab, { secondTab, handedOver });

  await serviceWorker("chrome.tabs.create({ url: chrome.runtime.getURL('options.html') }).then((tab) => tab.id)");
  const optionsId = await waitFor('options target', async () => {
    const { targetInfos } = await browser.send('Target.getTargets');
    return targetInfos.find((target) => target.url.endsWith('/options.html'))?.targetId ?? null;
  });
  const optionsSession = await browser.attach(optionsId);
  await waitFor('options page', () => browser.evaluate(optionsSession, 'Boolean(document.getElementById("save"))'));
  await browser.evaluate(
    optionsSession,
    'document.getElementById("origins").value = ["https://one.example/path", "not a site", "https://two.example"].join(String.fromCharCode(10)); document.getElementById("save").click(); true',
  );
  const saved = await waitFor('saved origins', async () => {
    const list = await serviceWorker("chrome.storage.local.get('allowedOrigins').then((stored) => JSON.stringify(stored.allowedOrigins ?? null))");
    return list === JSON.stringify(['https://one.example', 'https://two.example']) ? list : null;
  }).catch(() => null);
  check('the options page saves the valid origins only', saved !== null, saved);
  await browser.send('Target.closeTarget', { targetId: optionsId });
} catch (error) {
  check('probe ran to completion', false, error.message);
} finally {
  process.kill(-chrome.pid, 'SIGKILL');
  await listed.close();
  await unlisted.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

process.exit(report());
