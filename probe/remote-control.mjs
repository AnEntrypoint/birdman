import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { probe, root } from './kit.mjs';
import { waitFor } from './remote.mjs';

const CLI = path.join(root, 'cli', 'birdman.mjs');
const RUN_MS = 150000;
const RECONNECT_MS = 150000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await probe('remote-control', async ({ check, browser, serviceWorker, server, restart }) => {
  const home = await mkdtemp(path.join(tmpdir(), 'birdman-remote-home-'));
  const env = { ...process.env, BIRDMAN_HOME: home, BIRDMAN_TIMEOUT_MS: '30000' };
  const children = new Set();
  let invite = '';

  const cli = (args, input = '') =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env });
      children.add(child);
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      const late = setTimeout(() => child.kill('SIGKILL'), RUN_MS);
      child.on('close', (code) => {
        clearTimeout(late);
        children.delete(child);
        resolve({ code, out, err });
      });
      child.stdin.end(input);
    });

  const shell = () => {
    const child = spawn(process.execPath, [CLI, 'shell'], { env });
    children.add(child);
    const session = { child, out: '', err: '' };
    child.stdout.on('data', (chunk) => (session.out += chunk));
    child.stderr.on('data', (chunk) => (session.err += chunk));
    session.run = async (line, pattern, ms = 30000) => {
      const from = session.out.length;
      const errorsFrom = session.err.length;
      child.stdin.write(`${line}\n`);
      for (let waited = 0; waited < ms; waited += 200) {
        if (pattern.test(session.out.slice(from))) return session.out.slice(from);
        if (session.err.length > errorsFrom) return `error: ${session.err.slice(errorsFrom)}`;
        await pause(200);
      }
      return 'no answer';
    };
    return session;
  };

  const leaks = (result) => invite && `${result.out}${result.err}`.includes(invite.split('.')[0]);
  const badge = () => serviceWorker('chrome.action.getBadgeText({})');

  try {
    await serviceWorker("chrome.tabs.create({ url: chrome.runtime.getURL('options.html') }).then(() => true)");
    const optionsId = await waitFor('options target', async () =>
      (await browser.send('Target.getTargets')).targetInfos.find((target) => target.url.endsWith('/options.html'))?.targetId);
    const options = await browser.attach(optionsId);
    await waitFor('options page', () => browser.evaluate(options, "Boolean(document.getElementById('invite'))"));
    const clickElement = async (id) => {
      const box = await waitFor(id, () =>
        browser.evaluate(options, `(() => { const e = document.getElementById('${id}'); if (!e || e.disabled) return null; e.scrollIntoView(); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
      await browser.send('Page.bringToFront', {}, options);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await browser.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 }, options);
      }
    };
    const readInvite = () => browser.evaluate(options, "document.getElementById('invite').value");
    const share = async () => {
      await clickElement('share');
      return waitFor('invite', async () => (await readInvite()) || null);
    };

    check('nothing is shared before the click', (await badge()) === '' && (await readInvite()) === '', await badge());
    invite = await share();
    check('the click shares and the badge shows it', (await waitFor('SH badge', async () => (await badge()) === 'SH')) === true, await badge());

    const paired = await cli(['pair'], `${invite}\n`);
    check('the command line pairs with the invite', paired.code === 0 && /paired/.test(paired.out) && !leaks(paired), { code: paired.code, err: paired.err });
    const mode = (await stat(path.join(home, 'remote.json'))).mode & 0o777;
    check('the invite is stored readable by its owner only', mode === 0o600, mode.toString(8));

    const route = await cli(['status']);
    const status = route.code === 0 ? JSON.parse(route.out) : null;
    check('the selected route is direct', status !== null && status.path === 'direct' && status.relayed === false, { route: route.out, err: route.err });

    const formUrl = `${server.origin}/probe/form.html`;
    const opened = await cli(['open', formUrl]);
    const id = opened.out.trim();
    check('open returns a tab id', opened.code === 0 && id.length > 0, { code: opened.code, err: opened.err });
    const listed = await cli(['tabs']);
    check('tabs lists the opened tab', listed.out.includes(id) && listed.out.includes(formUrl), listed.out);

    const title = await cli(['eval', id, 'document.title']);
    check('eval reads the tab', title.out.trim() === 'birdman form', { out: title.out, err: title.err });
    const typed = await cli(['type', id, '#name', 'from the command line']);
    const value = await cli(['eval', id, 'document.querySelector("#name").value']);
    check('type writes into the page', typed.code === 0 && value.out.trim() === 'from the command line', { typed: typed.err, value: value.out });
    const clicked = await cli(['click', id, '#count']);
    const count = await cli(['eval', id, 'document.querySelector("#count").textContent']);
    check('click reaches the page', clicked.code === 0 && count.out.trim() === '1', { clicked: clicked.err, count: count.out });
    const shot = path.join(home, 'shot.png');
    const shotRun = await cli(['screenshot', id, shot]);
    const png = shotRun.code === 0 ? await readFile(shot) : Buffer.alloc(0);
    check('screenshot saves a PNG', png.subarray(1, 4).toString() === 'PNG' && png.length > 1000, { bytes: png.length, err: shotRun.err });
    const raw = await cli(['cdp', 'Runtime.evaluate', '{"expression":"6*7","returnByValue":true}', '--tab', id]);
    check('raw CDP passes through', /"value": 42/.test(raw.out), { out: raw.out, err: raw.err });
    const version = await cli(['cdp', 'Browser.getVersion']);
    check('a browser-level CDP command passes through', /Chrome\//.test(version.out), version.out);
    const submitted = await cli(['submit', id, '#form']);
    const query = await cli(['eval', id, 'location.search']);
    check('submit is confirmed', submitted.code === 0 && query.out.includes('from+the+command+line'), { out: submitted.err, query: query.out });
    const attached = await cli(['attach', id], 'eval document.title\n');
    check('attach stays on one tab', /attached to/.test(attached.out) && /birdman form/.test(attached.out), { out: attached.out, err: attached.err });
    const closed = await cli(['close', id]);
    const after = await cli(['tabs']);
    check('close removes the tab', closed.code === 0 && !after.out.includes(id), { closed: closed.err, after: after.out });

    const held = shell();
    const first = await held.run('tabs', /https?:|chrome|about/, 60000);
    check('a shell stays connected', !/^error|no answer/.test(first), first);
    check('the badge shows the browser is being controlled', (await waitFor('RC badge', async () => (await badge()) === 'RC')) === true, await badge());

    const restarted = await restart();
    let again = 'no answer';
    const listing = (text) => /https?:|chrome|about/.test(text) && !text.startsWith('error');
    const restartedAt = Date.now();
    const badges = new Set();
    while (!listing(again) && Date.now() - restartedAt < RECONNECT_MS) {
      await pause(3000);
      badges.add(await restarted.serviceWorker('chrome.action.getBadgeText({})'));
      again = await held.run('tabs', /https?:|chrome|about/, 8000);
    }
    const seconds = Math.round((Date.now() - restartedAt) / 1000);
    check('the connection comes back by itself after the browser restarts', listing(again), { seconds, badges: [...badges], again: again.slice(0, 200) });
    const inWorker = restarted.serviceWorker;
    await waitFor('RC badge again', async () => (await inWorker('chrome.action.getBadgeText({})')) === 'RC');
    await inWorker('chrome.tabs.query({}).then((tabs) => chrome.action.onClicked.dispatch(tabs[0]))');
    const revokedBadge = await waitFor('badge cleared', async () => (await inWorker('chrome.action.getBadgeText({})')) === '');
    check('one toolbar click revokes while controlled', revokedBadge === true, revokedBadge);
    const cut = await held.run('tabs', /https?:\/\//, 10000);
    check('the revoked controller gets nothing', !/https?:\/\//.test(cut), cut.slice(0, 200));
    held.child.kill('SIGKILL');
    const reused = await cli(['tabs']);
    check('the revoked invite gets nothing', reused.code !== 0 && reused.out === '' && !leaks(reused), { code: reused.code, err: reused.err });

    await inWorker("chrome.tabs.create({ url: chrome.runtime.getURL('options.html') }).then(() => true)");
    check('the command line output never carries the invite', !leaks(paired) && !leaks(route) && !leaks(listed), true);

    const [seed, hostKey] = invite.split('.');
    const secondOptions = await waitFor('options target', async () =>
      (await restarted.browser.send('Target.getTargets')).targetInfos.find((target) => target.url.endsWith('/options.html'))?.targetId);
    const page = await restarted.browser.attach(secondOptions);
    await waitFor('options page ready', () => restarted.browser.evaluate(page, "Boolean(document.getElementById('remote-status')?.textContent)"));
    await restarted.browser.evaluate(page, "document.getElementById('share').click()");
    const fresh = await waitFor('new invite', async () => (await restarted.browser.evaluate(page, "document.getElementById('invite').value")) || null);
    const [freshSeed, freshHost] = fresh.split('.');
    check('sharing again makes a new invite', freshSeed !== seed && freshHost !== hostKey, true);
    const wrong = `${freshSeed.slice(0, -1)}${freshSeed.endsWith('0') ? '1' : '0'}.${freshHost}`;
    const refused = await cli(['pair'], `${wrong}\n`);
    check('a wrong invite gets nothing', refused.code !== 0 && !/paired/.test(refused.out), { code: refused.code, err: refused.err });
    check('no controller reached the browser with it', (await inWorker('chrome.action.getBadgeText({})')) === 'SH', await inWorker('chrome.action.getBadgeText({})'));
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await rm(home, { recursive: true, force: true });
  }
});
