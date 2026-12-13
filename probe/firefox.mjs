import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../tools/serve.mjs';
import { firstOrchestration, secondOrchestration, sharedChecks } from './orchestrations.mjs';
import { actionChecks, thirdOrchestration } from './actions.mjs';
import { eventChecks, eventOrchestration } from './events.mjs';
import { Bidi, createChecklist, waitFor } from './remote.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, '.output', 'firefox-mv2');
const firefoxPath = process.env.FIREFOX_PATH ?? path.join(homedir(), '.cache', 'birdman-firefox', 'firefox', 'firefox');
const TOOLBAR_WIDGET_ID = 'birdman_lanmower-browser-action';

async function freePort() {
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

const server = await startServer(root, 0);
const profile = await mkdtemp(path.join(tmpdir(), 'birdman-firefox-'));
const debugPort = await freePort();
const firefox = spawn(
  firefoxPath,
  [
    '--headless',
    '--no-remote',
    '--profile',
    profile,
    '--remote-debugging-port',
    String(debugPort),
    'about:blank',
  ],
  { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } },
);

const { check, report } = createChecklist();

try {
  const browser = await waitFor('WebDriver BiDi', () => Bidi.open(`ws://127.0.0.1:${debugPort}/session`));
  await browser.send('session.new', { capabilities: {} });
  await browser.send('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
  const demoUrl = `${server.origin}/demo/`;
  const { context: orchestrator } = await browser.send('browsingContext.create', { type: 'tab' });
  await browser.send('browsingContext.navigate', { context: orchestrator, url: demoUrl, wait: 'complete' });
  const pageCount = async () => (await browser.send('browsingContext.getTree', {})).contexts.length;
  const baselinePages = await pageCount();
  const { contexts: windows } = await browser.send('browsingContext.getTree', { 'moz:scope': 'chrome' });
  const clickToolbarButton = () =>
    browser.evaluate(
      windows[0].context,
      `(() => {
        const item = CustomizableUI.getWidget(${JSON.stringify(TOOLBAR_WIDGET_ID)}).forWindow(window).node;
        const button = item.querySelector('.unified-extensions-item-action-button');
        button.dispatchEvent(new CustomEvent('command', { bubbles: true }));
        return item.id;
      })()`,
    );

  const clicked = await clickToolbarButton();
  check('toolbar button exists', clicked === TOOLBAR_WIDGET_ID, clicked);

  const first = JSON.parse(await browser.evaluate(orchestrator, `(${firstOrchestration})(${JSON.stringify(server.origin)})`));
  await browser.send('browsingContext.reload', { context: orchestrator, wait: 'complete' });
  const second = JSON.parse(await browser.evaluate(orchestrator, `(${secondOrchestration})(${JSON.stringify(first)})`));
  check('Browser.getVersion names Firefox', /^Firefox\//.test(first.product), first.product);
  check('methods outside the emulated set are -32601', first.domDocumentCode === -32601, first.domDocumentCode);
  check(
    'a page CSP that blocks eval moves evaluation to the content script',
    first.strictPageHasContentScriptGlobals === true,
    first.strictPageHasContentScriptGlobals,
  );
  sharedChecks(check, server.origin, first, second);
  const third = JSON.parse(await browser.evaluate(orchestrator, `(${thirdOrchestration})(${JSON.stringify(server.origin)}, ${JSON.stringify(first)})`));
  actionChecks(check, first, third);
  eventChecks(check, JSON.parse(await browser.evaluate(orchestrator, `(${eventOrchestration})(${JSON.stringify(server.origin)})`)));

  await clickToolbarButton();
  const states = await waitFor('closed state', () =>
    browser.evaluate(orchestrator, 'window.probeStates.includes("closed") && window.probeStates.join(",")'),
  );
  check('client observes the release', states.endsWith('closed'), states);
  const closedPages = await waitFor('opened tabs closed', async () => (await pageCount()) === baselinePages && baselinePages).catch(() => pageCount());
  check('release closes every tab the orchestrator opened', closedPages === baselinePages, { baselinePages, closedPages });
} catch (error) {
  check('probe ran to completion', false, error.message);
} finally {
  firefox.kill();
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

process.exit(report());
