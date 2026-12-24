import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { directFirst } from '../lib/connect-policy.js';
import { DIRECT_ICE_SERVERS, mappedCandidates, stunOnly } from '../lib/direct.js';
import { mapPorts } from '../lib/port-map.js';

const OUTSIDE = '203.0.113.7';

const udp = (onMessage) =>
  new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.on('message', (message, from) => onMessage(message, (reply) => socket.send(reply, from.port, from.address)));
    socket.bind(0, '127.0.0.1', () => resolve(socket));
  });

const outsideV4 = () => Buffer.concat([Buffer.alloc(10), Buffer.from([255, 255]), Buffer.from(OUTSIDE.split('.').map(Number))]);

const silentSsdp = () => udp(() => {});

test('PCP maps every port and releases them', async () => {
  const lifetimes = [];
  const router = await udp((request, reply) => {
    if (request[0] !== 2) return;
    lifetimes.push(request.readUInt32BE(4));
    const answer = Buffer.alloc(60);
    answer[0] = 2;
    answer[1] = 0x81;
    request.copy(answer, 24, 24, 36);
    answer.writeUInt16BE(request.readUInt16BE(40), 40);
    answer.writeUInt16BE(request.readUInt16BE(40) + 1, 42);
    outsideV4().copy(answer, 44);
    reply(answer);
  });
  const mapped = await mapPorts([50000, 50001], { gateway: '127.0.0.1', gatewayPort: router.address().port });
  assert.equal(mapped.method, 'PCP');
  assert.deepEqual(mapped.mappings.map(({ internal, external, ip }) => [internal, external, ip]), [[50000, 50001, OUTSIDE], [50001, 50002, OUTSIDE]]);
  await mapped.release();
  assert.equal(lifetimes.filter((lifetime) => lifetime === 0).length, 2);
  router.close();
});

test('NAT-PMP is used when PCP gets no answer', async () => {
  const router = await udp((request, reply) => {
    if (request[0] !== 0) return;
    if (request[1] === 0) return reply(Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, ...OUTSIDE.split('.').map(Number)]));
    const answer = Buffer.alloc(16);
    answer[1] = 129;
    answer.writeUInt16BE(request.readUInt16BE(4), 8);
    answer.writeUInt16BE(request.readUInt16BE(4), 10);
    reply(answer);
  });
  const mapped = await mapPorts([50010], { gateway: '127.0.0.1', gatewayPort: router.address().port });
  assert.equal(mapped.method, 'NAT-PMP');
  assert.equal(mapped.mappings[0].ip, OUTSIDE);
  await mapped.release();
  router.close();
});

test('UPnP is used when the router speaks neither', async () => {
  const actions = [];
  const web = createServer((request, response) => {
    if (request.method === 'GET') {
      response.end('<root><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/control</controlURL></service></root>');
      return;
    }
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      actions.push(request.headers.soapaction);
      response.end(`<r><NewExternalIPAddress>${OUTSIDE}</NewExternalIPAddress></r>`);
    });
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  const ssdp = await udp((message, reply) => reply(Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:${web.address().port}/desc.xml\r\n\r\n`)));
  const mapped = await mapPorts([50020], { gateway: '127.0.0.1', gatewayPort: 9, ssdpTarget: { address: '127.0.0.1', port: ssdp.address().port } });
  assert.equal(mapped.method, 'UPnP');
  await mapped.release();
  assert.ok(actions.some((action) => action.includes('AddPortMapping')));
  assert.ok(actions.some((action) => action.includes('DeletePortMapping')));
  ssdp.close();
  web.close();
});

test('no router support reports why instead of failing', async () => {
  const ssdp = await silentSsdp();
  const mapped = await mapPorts([50030], { gateway: '127.0.0.1', gatewayPort: 9, ssdpTarget: { address: '127.0.0.1', port: ssdp.address().port } });
  assert.equal(mapped.method, null);
  assert.match(mapped.reason, /UPnP/);
  ssdp.close();
});

test('ICE servers that relay are refused', () => {
  assert.equal(stunOnly(DIRECT_ICE_SERVERS), DIRECT_ICE_SERVERS);
  assert.throws(() => stunOnly([{ urls: 'turn:relay.example:3478' }]), /never relays/);
  assert.throws(() => stunOnly([{ urls: ['stun:a:1', 'turns:b:2'] }]), /never relays/);
});

test('a mapped port adds a server-reflexive candidate for its host candidate only', () => {
  const added = mappedCandidates(
    [
      { candidate: 'candidate:1 1 UDP 2122252543 192.168.1.5 50040 typ host', sdpMid: '0' },
      { candidate: 'candidate:2 1 UDP 2122252543 192.168.1.5 50041 typ host', sdpMid: '0' },
    ],
    [{ internal: 50040, external: 61000, ip: OUTSIDE }],
  );
  assert.deepEqual(added, [{ candidate: `candidate:4242 1 UDP 1686052607 ${OUTSIDE} 61000 typ srflx raddr 192.168.1.5 rport 50040`, sdpMid: '0' }]);
});

const failing = (message, extra) => async () => {
  throw Object.assign(new Error(message), extra);
};

test('a relay is used only after direct attempts have failed', async () => {
  const calls = [];
  const result = await directFirst({
    attemptDirect: async () => {
      calls.push('direct');
      throw new Error('direct');
    },
    attemptRelay: async (setting) => {
      calls.push(`relay ${setting}`);
      return 'relayed';
    },
    relaySetting: () => 'configured',
    onFallback: () => calls.push('warned'),
  });
  assert.equal(result, 'relayed');
  assert.deepEqual(calls, ['direct', 'direct', 'warned', 'relay configured']);
});

test('a working direct connection never reads the relay setting', async () => {
  const result = await directFirst({
    attemptDirect: async () => 'direct',
    attemptRelay: () => assert.fail('relayed'),
    relaySetting: () => assert.fail('read the setting'),
  });
  assert.equal(result, 'direct');
});

test('no relay without a setting, for a refused invite, or when the browser is absent', async () => {
  const never = () => assert.fail('relayed');
  await assert.rejects(directFirst({ attemptDirect: failing('direct'), attemptRelay: never, relaySetting: () => null }), /direct/);
  await assert.rejects(directFirst({ attemptDirect: failing('no', { refused: true }), attemptRelay: never, relaySetting: () => 'x' }), /no/);
  await assert.rejects(directFirst({ attemptDirect: failing('absent'), attemptRelay: never, relaySetting: () => 'x' }), /absent/);
});
