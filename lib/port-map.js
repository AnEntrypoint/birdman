import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const LIFETIME_S = 7200;
const PMP_PORT = 5351;
const ATTEMPT_MS = 700;
const SSDP_MS = 2000;
const SSDP_TARGET = { address: '239.255.255.250', port: 1900 };
const run = promisify(execFile);

export const isPrivateAddress = (address) => {
  if (isIP(address) === 6) return /^(::1$|f[cd]|fe[89ab])/i.test(address);
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128) || a === 0;
};

export async function defaultGateway() {
  try {
    if (process.platform === 'linux') {
      const route = (await readFile('/proc/net/route', 'utf8')).split('\n').map((line) => line.split(/\s+/)).find(([, destination]) => destination === '00000000');
      return route ? Buffer.from(route[2], 'hex').reverse().join('.') : null;
    }
    const [command, args] = process.platform === 'win32' ? ['route', ['print', '-4', '0.0.0.0']] : ['route', ['-n', 'get', 'default']];
    const { stdout } = await run(command, args, { timeout: 3000 });
    const found = process.platform === 'win32' ? stdout.match(/0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)/) : stdout.match(/gateway: (\d+\.\d+\.\d+\.\d+)/);
    return found?.[1] ?? null;
  } catch {
    return null;
  }
}

const connected = (address, port) =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.connect(port, address, () => {
      socket.on('error', () => {});
      resolve(socket);
    });
  });

const exchange = (socket, request, accept) =>
  new Promise((resolve, reject) => {
    const attempts = [0, 1].map((index) => setTimeout(() => socket.send(request), index * ATTEMPT_MS));
    const late = setTimeout(() => finish(reject, new Error('no answer')), ATTEMPT_MS * 2 + 200);
    const onMessage = (reply) => {
      if (accept(reply)) finish(resolve, reply);
    };
    const finish = (settle, value) => {
      attempts.forEach(clearTimeout);
      clearTimeout(late);
      socket.off('message', onMessage);
      settle(value);
    };
    socket.on('message', onMessage);
  });

const mappedV4 = (address) => Buffer.concat([Buffer.alloc(10), Buffer.from([255, 255]), Buffer.from(address.split('.').map(Number))]);

async function viaPcp(socket, internal, lifetime, nonce) {
  const request = Buffer.alloc(60);
  request.writeUInt8(2, 0);
  request.writeUInt8(1, 1);
  request.writeUInt32BE(lifetime, 4);
  mappedV4(socket.address().address).copy(request, 8);
  nonce.copy(request, 24);
  request.writeUInt8(17, 36);
  request.writeUInt16BE(internal, 40);
  request.writeUInt16BE(internal, 42);
  mappedV4('0.0.0.0').copy(request, 44);
  const reply = await exchange(socket, request, (r) => r.length >= 60 && r[0] === 2 && r[1] === 0x81 && r.subarray(24, 36).equals(nonce));
  if (reply[3] !== 0) throw new Error(`PCP result ${reply[3]}`);
  return { external: reply.readUInt16BE(42), ip: [...reply.subarray(56, 60)].join('.') };
}

async function viaNatPmp(socket, internal, lifetime) {
  const address = await exchange(socket, Buffer.from([0, 0]), (r) => r.length >= 12 && r[1] === 128);
  if (address.readUInt16BE(2) !== 0) throw new Error(`NAT-PMP result ${address.readUInt16BE(2)}`);
  const request = Buffer.alloc(12);
  request.writeUInt8(1, 1);
  request.writeUInt16BE(internal, 4);
  request.writeUInt16BE(internal, 6);
  request.writeUInt32BE(lifetime, 8);
  const reply = await exchange(socket, request, (r) => r.length >= 16 && r[1] === 129 && r.readUInt16BE(8) === internal);
  if (reply.readUInt16BE(2) !== 0) throw new Error(`NAT-PMP result ${reply.readUInt16BE(2)}`);
  return { external: reply.readUInt16BE(10), ip: [...address.subarray(8, 12)].join('.') };
}

const discoverIgd = (target) =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const late = setTimeout(() => done(reject, new Error('no UPnP gateway answered')), SSDP_MS);
    const done = (settle, value) => {
      clearTimeout(late);
      socket.close();
      settle(value);
    };
    socket.on('error', (error) => done(reject, error));
    socket.on('message', (reply, from) => {
      const location = reply.toString().match(/^location:\s*(\S+)/im)?.[1];
      if (!location || !URL.canParse(location)) return;
      const url = new URL(location);
      if (url.hostname !== from.address || !isPrivateAddress(from.address)) return;
      done(resolve, url);
    });
    const search = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n`;
    socket.send(search, target.port, target.address);
  });

async function upnpService(location) {
  const xml = await (await fetch(location, { signal: AbortSignal.timeout(3000) })).text();
  for (const block of xml.match(/<service>[\s\S]*?<\/service>/g) ?? []) {
    const type = block.match(/<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)<\/serviceType>/)?.[1];
    const control = block.match(/<controlURL>([^<]+)<\/controlURL>/)?.[1];
    if (type && control) {
      const url = new URL(control, location);
      if (url.hostname !== location.hostname) continue;
      return { type, url };
    }
  }
  throw new Error('the gateway offers no connection service');
}

async function soap({ type, url }, action, args) {
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${type}">${Object.entries(args).map(([name, value]) => `<${name}>${value}</${name}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${type}#${action}"` },
    body,
    signal: AbortSignal.timeout(3000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${action} failed: ${response.status}`);
  return text;
}

const localAddressFor = async (address, port) => {
  const socket = await connected(address, port);
  const local = socket.address().address;
  socket.close();
  return local;
};

async function viaUpnp(ports, ssdpTarget) {
  const location = await discoverIgd(ssdpTarget);
  const service = await upnpService(location);
  const ip = (await soap(service, 'GetExternalIPAddress', {})).match(/<NewExternalIPAddress>([^<]*)</)?.[1];
  const client = await localAddressFor(location.hostname, Number(location.port || 80));
  const mappings = [];
  for (const internal of ports) {
    await soap(service, 'AddPortMapping', {
      NewRemoteHost: '',
      NewExternalPort: internal,
      NewProtocol: 'UDP',
      NewInternalPort: internal,
      NewInternalClient: client,
      NewEnabled: 1,
      NewPortMappingDescription: 'birdman',
      NewLeaseDuration: LIFETIME_S,
    });
    mappings.push({ internal, external: internal, ip });
  }
  return {
    method: 'UPnP',
    mappings,
    release: async () => {
      for (const { external } of mappings) {
        await soap(service, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: external, NewProtocol: 'UDP' }).catch(() => {});
      }
    },
  };
}

async function viaGateway(method, ports, gateway, port) {
  const map = method === 'PCP' ? viaPcp : viaNatPmp;
  const socket = await connected(gateway, port);
  const nonces = ports.map(() => randomBytes(12));
  try {
    const mappings = [];
    for (const [index, internal] of ports.entries()) mappings.push({ internal, ...(await map(socket, internal, LIFETIME_S, nonces[index])) });
    return {
      method,
      mappings,
      release: async () => {
        const closing = await connected(gateway, port);
        for (const [index, internal] of ports.entries()) await map(closing, internal, 0, nonces[index]).catch(() => {});
        closing.close();
      },
    };
  } finally {
    socket.close();
  }
}

export async function mapPorts(ports, { gateway, gatewayPort = PMP_PORT, ssdpTarget = SSDP_TARGET } = {}) {
  const router = gateway ?? (await defaultGateway());
  const attempts = [];
  if (router) attempts.push(() => viaGateway('PCP', ports, router, gatewayPort), () => viaGateway('NAT-PMP', ports, router, gatewayPort));
  attempts.push(() => viaUpnp(ports, ssdpTarget));
  const reasons = [];
  for (const attempt of attempts) {
    try {
      const mapped = await attempt();
      if (mapped.mappings.every(({ ip }) => ip && !isPrivateAddress(ip))) return mapped;
      await mapped.release();
      reasons.push(`${mapped.method}: the router's outside address is private (another NAT sits above it)`);
    } catch (error) {
      reasons.push(error.message);
    }
  }
  return { method: null, mappings: [], release: async () => {}, reason: reasons.join('; ') };
}
