#!/usr/bin/env node
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseInvite } from 'sharesies/src/invite.js';
import { directFirst } from '../lib/connect-policy.js';

const CONNECT_TIMEOUT_MS = Number(process.env.BIRDMAN_TIMEOUT_MS ?? 45000);
const REQUEST_TIMEOUT_MS = 60000;
const RELAY_RETRY_MS = 60000;
const PAIR_SETTLE_MS = 1500;
const USAGE = `usage: birdman <command>
  pair                                read an invite from standard input and remember it
  unpair                              forget the invite
  status                              how this connection is routed
  tabs                                list tabs
  open <url> [--new-window]           open a tab
  close <tab>                         close a tab
  activate <tab>                      bring a tab to the front
  eval <tab> <expression>             evaluate JavaScript in a tab
  click <tab> <selector>              click an element
  type <tab> <selector> <text>        type into an element
  submit <tab> <selector>             submit the element's form
  screenshot <tab> [file.png]         save a screenshot
  cdp <method> [json] [--tab <tab>]   send a raw CDP command
  attach <tab>                        stay connected to one tab and read commands
  shell                               stay connected and read commands

<tab> is a target id, or a part of the tab's URL or title.`;

class UsageError extends Error {}

const home = () => process.env.BIRDMAN_HOME ?? path.join(homedir(), '.birdman');
const inviteFile = () => path.join(home(), 'remote.json');

async function savedInvite() {
  const text = await readFile(inviteFile(), 'utf8').catch(() => null);
  if (text === null) throw new UsageError("Not paired. Share the browser from Birdman's options page, then run: birdman pair");
  return parseInvite(JSON.parse(text).invite);
}

async function readSecret() {
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    return text.trim();
  }
  process.stdout.write('Invite (input is hidden): ');
  const muted = createInterface({ input: process.stdin, output: null, terminal: true });
  const line = await new Promise((resolve) => muted.question('', resolve));
  muted.close();
  process.stdout.write('\n');
  return line.trim();
}

function windowShim(link) {
  const listeners = new Set();
  const page = {
    origin: 'null',
    location: { origin: 'null' },
    addEventListener: (type, listener) => listeners.add(listener),
    removeEventListener: (type, listener) => listeners.delete(listener),
    postMessage: (envelope) => link.fromClient(envelope),
  };
  const up = (kind, message) => {
    for (const listener of [...listeners]) listener({ source: page, data: { channel: 'birdman', direction: 'up', kind, message } });
  };
  return { page, up };
}

async function connectBrowser(invite) {
  const [{ createNodeConnector }, { startRemoteGuest }, { turnSetting, turnNames }, { describeSelectedCandidatePair }] = await Promise.all([
    import('../lib/node-transport.js'),
    import('../lib/remote-guest.js'),
    import('sharesies/src/turn.js'),
    import('sharesies/src/rtc-node.js'),
  ]);
  const connector = await createNodeConnector();
  const pending = new Set();
  let active = null;
  let shim = null;
  let retry = null;

  const relayed = (entry) => Boolean(describeSelectedCandidatePair(entry.transport.session.peers.get(invite.hostKey)?.pc)?.relayed);

  const attempt = async (turn, timeoutMs) => {
    const transport = await connector.transport({ turn });
    const entry = { transport, ready: false, guest: null };
    let settle;
    const opened = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    entry.guest = await startRemoteGuest({
      transport,
      invite,
      onReady() {
        entry.ready = true;
        settle.resolve();
        if (active === entry) shim.up('ready');
      },
      onLost() {
        if (!entry.ready || active !== entry) return;
        entry.ready = false;
        pending.clear();
        shim.up('reset');
      },
      onRefused(reason) {
        const error = Object.assign(new Error(`The browser refused this invite: ${reason}`), { refused: true });
        settle.reject(error);
        if (active === entry) shim.up('closed');
      },
      onMessage(message) {
        if (active !== entry) return;
        pending.delete(message.id);
        shim.up('message', message);
      },
    });
    let timer;
    try {
      await Promise.race([
        opened,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(entry.guest.seenBrowser() ? 'direct' : 'absent')), timeoutMs);
        }),
      ]);
    } catch (error) {
      await entry.guest.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return entry;
  };

  const warnRelay = () => console.error('WARNING: RELAYED CONNECTION. No direct route worked, so this session passes through your TURN server. Traffic stays encrypted end to end, but the server sees its volume and timing. Birdman keeps trying to connect directly.');

  const retryDirect = () => {
    retry = setInterval(async () => {
      if (pending.size > 0) return;
      const entry = await attempt(null, CONNECT_TIMEOUT_MS).catch(() => null);
      if (!entry) return;
      if (pending.size > 0 || relayed(entry)) return void entry.guest.close();
      const old = active;
      active = entry;
      clearInterval(retry);
      console.error('Direct connection established; the relay is no longer used.');
      await old.guest.close();
    }, RELAY_RETRY_MS);
    retry.unref?.();
  };

  const link = {
    fromClient(envelope) {
      if (envelope.kind === 'hello') {
        if (active?.ready) shim.up('ready');
      } else if (active?.ready) {
        pending.add(envelope.message.id);
        active.guest.send(envelope.message);
      }
    },
  };
  shim = windowShim(link);
  globalThis.window = shim.page;

  const close = async () => {
    clearInterval(retry);
    await active?.guest.close();
    await connector.release();
  };

  try {
    active = await directFirst({
      attemptDirect: () => attempt(null, CONNECT_TIMEOUT_MS),
      attemptRelay: (turn) => attempt(turn, CONNECT_TIMEOUT_MS),
      relaySetting: () => turnSetting({ turnConfig: process.env.BIRDMAN_TURN_FILE, env: { ...process.env, SHARESIES_HOME: home() } }),
      onFallback: (turn) => console.error(`No direct connection was made. Falling back to your TURN relay ${turnNames(turn)} as a last resort.`),
    });
  } catch (error) {
    await close();
    throw explain(error, connector.mapping);
  }
  await new Promise((resolve) => setTimeout(resolve, PAIR_SETTLE_MS));
  if (relayed(active)) {
    warnRelay();
    retryDirect();
  }
  const { connect } = await import('../client/birdman.js');
  const birdman = await connect({ timeoutMs: CONNECT_TIMEOUT_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS });
  const status = () => ({ ...describeSelectedCandidatePair(active.transport.session.peers.get(invite.hostKey)?.pc), portMapping: connector.mapping.method ?? connector.mapping.reason });
  return { birdman, close, status };
}

function explain(error, mapping) {
  if (error.message === 'absent') {
    return new Error('No answer from the browser: it is not running, sharing was stopped, or the invite is from another share.');
  }
  if (error.message === 'direct') {
    const port = mapping.method ? `A router port was mapped with ${mapping.method}.` : `No router port could be mapped (${mapping.reason}).`;
    return new Error(`The browser was found but no connection could be made. Either the invite is wrong or revoked, or both networks block direct connections (symmetric NAT or a UDP firewall). ${port} Birdman relays only through a TURN server you configure in BIRDMAN_TURN_FILE or ${path.join(home(), 'turn.json')}.`);
  }
  return error;
}

async function resolveTab(birdman, wanted) {
  const tabs = await birdman.targets();
  const exact = tabs.find((tab) => tab.targetId === wanted);
  if (exact) return exact;
  const found = tabs.filter((tab) => tab.url.includes(wanted) || tab.title.includes(wanted));
  if (found.length === 0) throw new Error(`No tab matches ${JSON.stringify(wanted)}`);
  if (found.length > 1) {
    throw new Error(`${found.length} tabs match ${JSON.stringify(wanted)}; use a target id:\n${found.map((tab) => `${tab.targetId}  ${tab.url}`).join('\n')}`);
  }
  return found[0];
}

const print = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

function parse(words, flags) {
  const options = {};
  const positional = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (flags[word] === 'value') options[word] = words[++index];
    else if (flags[word] === 'switch') options[word] = true;
    else positional.push(word);
  }
  return { options, positional };
}

function commands(birdman, current, status) {
  const need = (value, what) => {
    if (value === undefined) throw new UsageError(`Missing ${what}. Run: birdman help`);
    return value;
  };
  const sessionOf = async (words) => {
    const tab = current ?? (await resolveTab(birdman, need(words.shift(), '<tab>')));
    return birdman.attach(tab.targetId);
  };
  return {
    async status() {
      print(status());
    },
    async tabs() {
      const tabs = await birdman.targets();
      print(tabs.map((tab) => `${tab.targetId}  ${tab.title}  ${tab.url}`).join('\n'));
    },
    async open(words) {
      const { options, positional } = parse(words, { '--new-window': 'switch' });
      print(await birdman.open(need(positional[0], '<url>'), { newWindow: Boolean(options['--new-window']) }));
    },
    async close(words) {
      const tab = current ?? (await resolveTab(birdman, need(words[0], '<tab>')));
      await birdman.close(tab.targetId);
      print('closed');
    },
    async activate(words) {
      const tab = current ?? (await resolveTab(birdman, need(words[0], '<tab>')));
      await birdman.send('Target.activateTarget', { targetId: tab.targetId });
      print('activated');
    },
    async eval(words) {
      const session = await sessionOf(words);
      print((await session.evaluate(need(words.join(' ') || undefined, '<expression>'))) ?? 'undefined');
    },
    async click(words) {
      const session = await sessionOf(words);
      print(await session.click(need(words[0], '<selector>')));
    },
    async type(words) {
      const session = await sessionOf(words);
      print(await session.type(need(words[0], '<selector>'), need(words[1], '<text>')));
    },
    async submit(words) {
      const session = await sessionOf(words);
      print(await session.submit(need(words[0], '<selector>')));
    },
    async screenshot(words) {
      const session = await sessionOf(words);
      if ((await session.evaluate('document.visibilityState')) !== 'visible') await session.send('Page.bringToFront');
      const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
      const file = words[0] ?? 'screenshot.png';
      await writeFile(file, Buffer.from(data, 'base64'));
      print(file);
    },
    async cdp(words) {
      const { options, positional } = parse(words, { '--tab': 'value' });
      const method = need(positional[0], '<method>');
      const params = positional[1] === undefined ? {} : JSON.parse(positional[1]);
      const tab = current ?? (options['--tab'] === undefined ? null : await resolveTab(birdman, options['--tab']));
      if (!tab) return print((await birdman.send(method, params)) ?? {});
      const session = await birdman.attach(tab.targetId);
      print((await session.send(method, params)) ?? {});
    },
  };
}

const tokenize = (line) => [...line.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)].map(([, quoted, literal, bare]) =>
  quoted !== undefined ? JSON.parse(`"${quoted}"`) : (literal ?? bare));

async function interactive(birdman, current, status) {
  const table = commands(birdman, current, status);
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const prompt = current ? 'birdman(tab)> ' : 'birdman> ';
  if (process.stdin.isTTY) {
    lines.setPrompt(prompt);
    lines.prompt();
  }
  for await (const line of lines) {
    let parts = [];
    try {
      parts = tokenize(line);
    } catch (error) {
      console.error(error.message);
    }
    const [name, ...words] = parts;
    if (name === 'exit' || name === 'quit') break;
    if (name !== undefined) {
      if (!Object.hasOwn(table, name)) console.error(`unknown command: ${name}`);
      else await table[name](words).catch((error) => console.error(error.message));
    }
    if (process.stdin.isTTY) lines.prompt();
  }
  lines.close();
}

async function withBrowser(invite, task) {
  const connection = await connectBrowser(invite);
  try {
    await task(connection.birdman, connection.status);
  } finally {
    await connection.close();
  }
}

async function main([command = 'help', ...words]) {
  if (command === 'help' || command === '--help') return print(USAGE);
  if (command === 'unpair') {
    await rm(inviteFile(), { force: true });
    return print('forgotten');
  }
  if (command === 'pair') {
    const text = await readSecret();
    const invite = parseInvite(text);
    if (!invite) throw new UsageError('That is not a Birdman invite.');
    await withBrowser(invite, async () => {});
    await mkdir(home(), { recursive: true, mode: 0o700 });
    await writeFile(inviteFile(), `${JSON.stringify({ invite: text })}\n`, { mode: 0o600 });
    await chmod(inviteFile(), 0o600);
    return print('paired');
  }
  const invite = await savedInvite();
  if (command === 'shell') return withBrowser(invite, (birdman, status) => interactive(birdman, null, status));
  if (command === 'attach') {
    if (words[0] === undefined) throw new UsageError('Missing <tab>. Run: birdman help');
    return withBrowser(invite, async (birdman, status) => {
      const tab = await resolveTab(birdman, words[0]);
      await birdman.attach(tab.targetId);
      print(`attached to ${tab.title} ${tab.url}`);
      await interactive(birdman, tab, status);
    });
  }
  if (!Object.hasOwn(commands(null, null), command)) throw new UsageError(USAGE);
  await withBrowser(invite, (birdman, status) => commands(birdman, null, status)[command]([...words]));
}

main(process.argv.slice(2)).then(
  () => process.exit(0),
  (error) => {
    console.error(error.message);
    process.exit(error instanceof UsageError ? 2 : 1);
  },
);
