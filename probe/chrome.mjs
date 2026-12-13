import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../tools/serve.mjs';
import { firstOrchestration, secondOrchestration, sharedChecks } from './orchestrations.mjs';
import { actionChecks, thirdOrchestration } from './actions.mjs';
import { eventChecks, eventOrchestration } from './events.mjs';
import { Cdp, createChecklist, waitFor } from './remote.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, '.output', 'chrome-mv3');
const chromePath = process.env.CHROME_PATH ?? 'chromium';

const server = await startServer(root, 0);
const profile = await mkdtemp(path.join(tmpdir(), 'birdman-chrome-'));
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
  const demoUrl = `${server.origin}/demo/`;
  const { targetId: orchestratorId } = await browser.send('Target.createTarget', { url: demoUrl });
  const orchestratorSession = await browser.attach(orchestratorId);
  const pageCount = async () => (await browser.send('Target.getTargets')).targetInfos.filter((target) => target.type === 'page').length;
  const baselinePages = await pageCount();
  const pageLoaded = () =>
    waitFor('orchestrator page', () =>
      browser.evaluate(orchestratorSession, 'document.readyState === "complete" && location.pathname === "/demo/"'),
    );
  const clickToolbarButton = () =>
    browser.evaluate(
      workerSession,
      `chrome.tabs.query({}).then((tabs) => chrome.action.onClicked.dispatch(tabs.find((tab) => tab.url === ${JSON.stringify(demoUrl)})))`,
    );
  const storedState = (accept) =>
    waitFor('extension state', async () => {
      const state = JSON.parse(
        await browser.evaluate(
          workerSession,
          'chrome.storage.session.get("state").then(({ state }) => JSON.stringify(state ?? null))',
        ),
      );
      return state && accept(state) && state;
    });

  await pageLoaded();
  await clickToolbarButton();
  const designated = await storedState((state) => state.orchestratorTabId !== null);
  check('designate records the orchestrator origin', designated.orchestratorOrigin === server.origin, designated);

  const first = JSON.parse(
    await browser.evaluate(orchestratorSession, `(${firstOrchestration})(${JSON.stringify(server.origin)})`),
  );
  await browser.send('Page.reload', {}, orchestratorSession);
  await pageLoaded();
  const second = JSON.parse(
    await browser.evaluate(orchestratorSession, `(${secondOrchestration})(${JSON.stringify(first)})`),
  );
  check('Browser.getVersion names Chrome', /^Chrome\//.test(first.product), first.product);
  check('raw CDP passes through the debugger', first.domDocumentCode === null, first.domDocumentCode);
  sharedChecks(check, server.origin, first, second);
  const third = JSON.parse(await browser.evaluate(orchestratorSession, `(${thirdOrchestration})(${JSON.stringify(server.origin)}, ${JSON.stringify(first)})`));
  actionChecks(check, first, third);
  eventChecks(check, JSON.parse(await browser.evaluate(orchestratorSession, `(${eventOrchestration})(${JSON.stringify(server.origin)})`)));

  await clickToolbarButton();
  const released = await storedState((state) => state.orchestratorTabId === null);
  check('release detaches every tab', released.attachedTabIds.length === 0, released.attachedTabIds);
  const closedPages = await waitFor('opened tabs closed', async () => (await pageCount()) === baselinePages && baselinePages).catch(() => pageCount());
  check('release closes every tab the orchestrator opened', closedPages === baselinePages, { baselinePages, closedPages });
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

process.exit(report());
