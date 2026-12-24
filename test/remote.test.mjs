import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { verifyEvent } from 'nostr-tools';
import { EphemeralRelay } from 'wireweave/ephemeral-relay';
import { createNodeTransport } from '../lib/node-transport.js';
import { startRemoteHost } from '../lib/remote-host.js';
import { startRemoteGuest } from '../lib/remote-guest.js';
import { lineChunks, lineReader } from '../lib/remote-link.js';

const QUIET_MS = 12000;
let relay;
let relays;
const running = [];

before(async () => {
  relay = new EphemeralRelay({ WebSocketServer, verifyEvent });
  await new Promise((resolve) => relay.wss.on('listening', resolve));
  relays = [relay.url];
});

after(async () => {
  for (const stop of running.reverse()) await stop();
  relay.wss.close();
});

const transport = (secretKey) => createNodeTransport({ relays, stun: [], portMapper: null, secretKey });

const hex = () => randomBytes(32).toString('hex');

const within = (ms, promise, label) => {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const silent = (promise) => Promise.race([promise.then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('silent'), QUIET_MS))]);

async function share(seed, onMessage) {
  const received = [];
  const host = await startRemoteHost({
    transport: await transport(hex()),
    seed,
    onOpen() {},
    onClose() {},
    onMessage(peer, message) {
      received.push(message);
      onMessage?.(host, peer, message);
    },
  });
  running.push(() => host.stop());
  return { host, received };
}

async function join(seed, hostKey) {
  const made = await transport();
  let ready;
  let refused;
  const messages = [];
  let next;
  const joined = {
    ready: new Promise((resolve) => (ready = resolve)),
    refused: new Promise((resolve) => (refused = resolve)),
    reply: () => new Promise((resolve) => (next = resolve)),
    messages,
  };
  const guest = await startRemoteGuest({
    transport: made,
    invite: { seed, hostKey },
    onReady: () => ready(),
    onLost() {},
    onRefused: (reason) => refused(reason),
    onMessage(message) {
      messages.push(message);
      next?.(message);
    },
  });
  running.push(() => guest.close());
  return { ...joined, guest, key: made.auth.pubkey, session: made.session };
}

test('line framing splits and joins large messages', () => {
  const values = [{ text: 'a'.repeat(200000), newline: 'x\ny' }, { n: 1 }];
  const out = [];
  const read = lineReader((value) => out.push(value));
  for (const value of values) for (const chunk of lineChunks(value)) read(chunk);
  assert.deepEqual(out, values);
});

test('the right invite gets messages both ways, including a reply over a megabyte', async () => {
  const seed = hex();
  const big = 'p'.repeat(3 * 1024 * 1024);
  const { host } = await share(seed, (h, peer, message) => h.send(peer, { id: message.id, big }));
  const guest = await join(seed, host.hostKey);
  await within(60000, guest.ready, 'ready');
  const reply = guest.reply();
  guest.guest.send({ id: 7 });
  const answer = await within(60000, reply, 'reply');
  assert.equal(answer.id, 7);
  assert.equal(answer.big.length, big.length);
});

test('a wrong invite gets nothing', async () => {
  const { host, received } = await share(hex());
  const guest = await join(hex(), host.hostKey);
  assert.equal(await silent(Promise.race([guest.ready, guest.refused])), 'silent');
  guest.guest.send({ id: 1 });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(received, []);
  assert.deepEqual(guest.messages, []);
  assert.deepEqual(host.peers(), []);
});

test('a revoked invite gets nothing', async () => {
  const seed = hex();
  const { host } = await share(seed);
  await host.stop();
  const guest = await join(seed, host.hostKey);
  assert.equal(await silent(Promise.race([guest.ready, guest.refused])), 'silent');
});

const linked = async (session, key, ms = 60000) => {
  for (let waited = 0; waited < ms; waited += 250) {
    if (session.peers.get(key)?.pc?.connectionState === 'connected') return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
};

test('controllers holding the invite link to each other so one can forward for another, strangers do not', async () => {
  const seed = hex();
  const { host } = await share(seed);
  const first = await join(seed, host.hostKey);
  const second = await join(seed, host.hostKey);
  await within(60000, Promise.all([first.ready, second.ready]), 'both ready');
  assert.equal(await linked(first.session, second.key), true);
  assert.equal(await linked(second.session, first.key), true);
  const stranger = await join(hex(), host.hostKey);
  assert.equal(await linked(first.session, stranger.key, QUIET_MS), false);
  assert.equal(host.peers().length, 2);
  assert.equal(first.guest.path().path, 'direct');
});

test('a TURN server is offered to no connection before direct has failed', async () => {
  const made = await createNodeTransport({ relays, portMapper: null, turn: { urls: ['turn:192.0.2.1:3478'], username: 'u', password: 'p' } });
  running.push(() => made.relayPool.disconnect());
  const offered = made.session.links.routes.iceServers('a'.repeat(64)).flatMap(({ urls }) => [].concat(urls));
  assert.ok(offered.length > 0);
  assert.ok(offered.every((url) => url.startsWith('stun:')));
});
