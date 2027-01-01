import { createServer } from 'node:http';
import { probe, runner } from './kit.mjs';
import { waitFor } from './remote.mjs';

const kind = process.argv[2] ?? 'chrome';
const SLOW_MS = 45000;
const log = { cancelled: 0, cookies: [] };

const elsewhere = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://elsewhere');
  log.cookies.push(request.headers.cookie ?? '');
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (pathname === '/empty') {
      response.writeHead(204, { 'x-answer': 'empty' });
      return response.end();
    }
    if (pathname === '/endless') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: first\n\n');
      return response.on('close', () => (log.cancelled += 1));
    }
    if (pathname === '/slow') return setTimeout(() => response.end('late answer'), SLOW_MS);
    response.writeHead(201, { 'content-type': 'text/event-stream', 'x-method': request.method, 'x-key': request.headers.authorization ?? '', 'x-custom': request.headers['x-opencode-client'] ?? '' });
    response.write(`data: ${body}\n\n`);
    setTimeout(() => response.end('data: done \u00e9\u{1f600}\n\n'), 400);
  });
});
await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
const target = `http://127.0.0.1:${elsewhere.address().port}`;

const orchestration = async (target) => {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const out = {};
  out.native = await fetch(`${target}/echo`, { method: 'POST', body: 'x' }).then(() => 'answered', () => 'refused');
  const reply = await birdman.fetch(`${target}/echo`, { method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json', 'x-opencode-client': 'cli' }, body: JSON.stringify({ q: 'h\u00e9' }) });
  out.head = [reply.status, reply.headers.get('x-method'), reply.headers.get('x-key'), reply.headers.get('x-custom')];
  const reader = reply.body.getReader();
  const parts = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(new TextDecoder().decode(value));
  }
  out.parts = parts;
  const empty = await birdman.fetch(`${target}/empty`);
  out.empty = [empty.status, empty.headers.get('x-answer'), empty.body === null];
  const stopper = new AbortController();
  const endless = await birdman.fetch(`${target}/endless`, { signal: stopper.signal });
  const stream = endless.body.getReader();
  await stream.read();
  const pending = stream.read().then(() => 'read', (error) => error.name);
  stopper.abort();
  out.aborted = await pending;
  const dropped = await birdman.fetch(`${target}/endless`);
  await dropped.body.cancel();
  out.refusal = await birdman.fetch('chrome://version').then(() => 'answered', (error) => error.message);
  out.unknown = await birdman.send('Birdman.fetchRead', { requestId: 'nobody' }).then(() => 'answered', (error) => error.message);
  const slow = await birdman.fetch(`${target}/slow`);
  out.slow = await slow.text();
  return JSON.stringify(out);
};

await probe(
  'fetch',
  async (session) => {
    const { check, server } = session;
    let evaluate;
    if (kind === 'chrome') {
      const { browser, pageUrl, designate, loaded, open, serviceWorker } = session;
      const url = pageUrl(server, '/demo/');
      const { session: page } = await open(url);
      await loaded(page, '/demo/');
      await designate(url);
      await waitFor('the grant', async () => JSON.parse(await serviceWorker('chrome.storage.session.get("state").then(({ state }) => JSON.stringify(state?.orchestratorTabId ?? null))')) !== null);
      evaluate = (expression) => browser.evaluate(page, expression);
    } else {
      const { browser, toolbarWindow } = session;
      const url = `${server.origin}/demo/`;
      const { context } = await browser.send('browsingContext.create', { type: 'tab' });
      await browser.send('browsingContext.navigate', { context, url, wait: 'complete' });
      await browser.send('browsingContext.activate', { context });
      await browser.send('script.evaluate', {
        expression: 'document.querySelector("#unified-extensions-button").click(); new Promise((done) => setTimeout(done, 500)).then(() => document.querySelector("#birdman_lanmower-browser-action .unified-extensions-item-action-button").dispatchEvent(new CustomEvent("command", { bubbles: true })))',
        target: { context: await toolbarWindow() },
        awaitPromise: true,
      });
      evaluate = async (expression) => (await browser.send('script.evaluate', { expression, target: { context }, awaitPromise: true })).result.value;
    }
    const out = await runner(evaluate)(orchestration, target);
    check('the page itself is refused', out.native === 'refused', out.native);
    check('status, method and headers pass', out.head.join() === '201,POST,Bearer test,cli', out.head);
    check('the reply streams in parts', out.parts.length >= 2 && out.parts.join('') === 'data: {"q":"h\u00e9"}\n\ndata: done \u00e9\u{1f600}\n\n', out.parts);
    check('a bodiless reply is answered', out.empty.join() === '204,empty,true', out.empty);
    check('abort ends a waiting read', out.aborted === 'AbortError', out.aborted);
    check('abort and cancel close both requests', await waitFor('closed requests', async () => log.cancelled === 2).then(() => true, () => false), log.cancelled);
    check('only http and https are fetched', /http and https/.test(out.refusal), out.refusal);
    check('a request id nobody holds is refused', /No request/.test(out.unknown), out.unknown);
    check(`headers after ${SLOW_MS / 1000} s still arrive`, out.slow === 'late answer', out.slow);
    check('no cookie is sent', log.cookies.every((cookie) => cookie === ''), log.cookies);
    elsewhere.closeAllConnections();
    elsewhere.close();
  },
  { browser: kind },
);
