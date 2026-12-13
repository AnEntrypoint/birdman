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

const server = await startServer(root, 0);
const profile = await mkdtemp(path.join(tmpdir(), 'birdman-regressions-'));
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
const pageUrl = (pathname) => `${server.origin}${pathname}`;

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

  const loaded = (session, pathname) =>
    waitFor(`${pathname} loaded`, () =>
      browser.evaluate(session, `document.readyState === "complete" && location.pathname === ${JSON.stringify(pathname)}`),
    );
  const openPage = async (pathname) => {
    const { targetId } = await browser.send('Target.createTarget', { url: pageUrl(pathname) });
    const session = await browser.attach(targetId);
    await loaded(session, pathname);
    return session;
  };
  const designate = (pathname) =>
    browser.evaluate(
      workerSession,
      `chrome.tabs.query({}).then((tabs) => chrome.action.onClicked.dispatch(tabs.find((tab) => tab.url === ${JSON.stringify(pageUrl(pathname))})))`,
    );
  const titleAfter = (session, prefix) =>
    waitFor(`${prefix} title`, async () => {
      const title = await browser.evaluate(session, 'document.title');
      return title.startsWith(prefix) ? title.slice(prefix.length) : null;
    }).catch(() => null);

  const opener = await openPage('/probe/opener.html');
  await designate('/probe/opener.html');
  const childId = await titleAfter(opener, 'OPENER ');
  check('the orchestrator opens a child tab', Boolean(childId), childId);

  await designate('/probe/orchestrator.html');
  const child = childId ? await browser.attach(childId).catch(() => null) : null;
  if (child) await loaded(child, '/probe/orchestrator.html').catch(() => null);
  const childReport = child ? await titleAfter(child, 'ORCH ') : null;
  check(
    'a tab the orchestrator opened stays reachable once it is designated',
    childReport !== null && /^Chrome\//.test(JSON.parse(childReport).product),
    childReport,
  );

  const previous = await openPage('/probe/previous.html');
  await designate('/probe/previous.html');
  const previousReport = await titleAfter(previous, 'PREV ');
  const previousResult = previousReport === null ? null : JSON.parse(previousReport);
  check(
    'the previous client still connects',
    previousResult !== null && /^Chrome\//.test(previousResult.product),
    previousResult,
  );
  check('the previous client opens and closes a tab', previousResult?.closed === true, previousResult);
} catch (error) {
  check('probe ran to completion', false, error.message);
} finally {
  process.kill(-chrome.pid, 'SIGKILL');
  await server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

process.exit(report());
