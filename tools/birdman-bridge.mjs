import crypto from 'node:crypto';
import http from 'node:http';
import { requestError } from '../lib/protocol.js';

const host = '127.0.0.1';
const port = Number(process.env.BIRDMAN_BRIDGE_PORT || 19999);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const notConnected = { code: -32001, message: 'birdman extension not connected' };

const clients = new Map();
const pending = new Map();
let extension = null;
let nextId = 1;

const frame = (opcode, payload) => {
  const len = payload.length;
  const head = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65536) {
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
};

const send = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));

const upgrade = (req, socket, onText, onClose) => {
  const accept = crypto
    .createHash('sha1')
    .update(req.headers['sec-websocket-key'] + GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let chunks = [];
  let buffered = 0;
  let needed = 2;
  let parts = [];
  let msgOp = 1;
  socket.on('data', (chunk) => {
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered < needed) return;
    let buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
    const wait = (bytes) => {
      chunks = [buf];
      buffered = buf.length;
      needed = bytes;
    };
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return wait(4);
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return wait(10);
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return wait(off + maskLen + len);
      const mask = buf.subarray(off, off + maskLen);
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      buf = buf.subarray(off + maskLen + len);
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= mask[i % 4];
      if (op === 0x8) {
        chunks = [];
        needed = Infinity;
        socket.end(frame(8, Buffer.alloc(0)));
        return;
      }
      if (op === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (op === 0xa) continue;
      if (op !== 0) msgOp = op;
      parts.push(payload);
      if (!fin) continue;
      const message = Buffer.concat(parts);
      parts = [];
      if (msgOp === 1) onText(message.toString('utf8'));
    }
    wait(2);
  });
  socket.on('close', onClose);
  socket.on('error', () => {});
};

const KEEPALIVE_ID = 'birdman-keepalive';
const LOCAL_METHODS = new Set(['Browser.setDownloadBehavior']);
const KEEPALIVE_MS = 20000;
let keepalive = null;

const failPending = () => {
  for (const [, entry] of pending) {
    if (clients.has(entry.client)) send(entry.client, { id: entry.id, error: notConnected });
  }
  pending.clear();
};

const announceClients = () => {
  if (extension) send(extension, { bridge: 'clients', clients: [...clients.values()] });
};

const dropExtension = (socket) => {
  if (extension !== socket) return;
  extension = null;
  clearInterval(keepalive);
  failPending();
  console.error('birdman-bridge: extension disconnected');
};

const onExtensionText = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  if (typeof parsed !== 'object' || parsed === null || parsed.id === KEEPALIVE_ID) return;
  const { client: target, ...msg } = parsed;
  if (msg.id === undefined) {
    if (msg.method === undefined) return;
    for (const [socket, client] of clients) {
      if (target === undefined || target === client) send(socket, msg);
    }
    return;
  }
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (clients.has(entry.client)) send(entry.client, { ...msg, id: entry.id });
};

const onClientText = (client, text) => {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    send(client, { error: { code: -32700, message: 'Message must be a valid JSON' } });
    return;
  }
  if (msg?.id === undefined) {
    send(client, { error: { code: -32600, message: "Message must have an 'id' property" } });
    return;
  }
  const invalid = requestError(msg);
  if (invalid) {
    send(client, { id: msg.id, error: invalid });
    return;
  }
  if (LOCAL_METHODS.has(msg.method)) {
    send(client, { id: msg.id, result: {} });
    return;
  }
  if (!extension) {
    send(client, { id: msg.id, error: notConnected });
    return;
  }
  const bridgeId = nextId++;
  pending.set(bridgeId, { client, id: msg.id });
  send(extension, { id: bridgeId, method: msg.method, params: msg.params, sessionId: msg.sessionId, client: clients.get(client) });
};

const json = (res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const LOOPBACK_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
const loopbackHost = (req) => req.headers.host === undefined || LOOPBACK_HOSTS.has(req.headers.host.toLowerCase());

const pathOf = (req) => (URL.canParse(req.url, 'http://bridge') ? new URL(req.url, 'http://bridge').pathname : null);

const server = http.createServer((req, res) => {
  const path = pathOf(req)?.replace(/\/$/, '');
  if (path === undefined) {
    res.writeHead(400).end();
  } else if (!loopbackHost(req)) {
    res.writeHead(403).end();
  } else if (req.method === 'GET' && path === '/json/version') {
    json(res, { Browser: 'birdman', webSocketDebuggerUrl: `ws://${host}:${port}/devtools/browser/birdman` });
  } else if (req.method === 'GET' && path === '/json/list') {
    json(res, []);
  } else {
    res.writeHead(404).end();
  }
});

const EXTENSION_ORIGIN = /^(chrome|moz)-extension:\/\//;

server.on('upgrade', (req, socket) => {
  const path = pathOf(req);
  if (path === null) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  const { origin } = req.headers;
  const allowed = loopbackHost(req) && (origin === undefined || (path === '/extension' && EXTENSION_ORIGIN.test(origin)));
  if (!allowed) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (path === '/extension') {
    if (extension) {
      failPending();
      extension.destroy();
    }
    clearInterval(keepalive);
    extension = socket;
    keepalive = setInterval(() => send(socket, { id: KEEPALIVE_ID, method: 'Browser.getVersion' }), KEEPALIVE_MS);
    upgrade(req, socket, onExtensionText, () => dropExtension(socket));
    announceClients();
    console.error('birdman-bridge: extension connected');
  } else if (path.startsWith('/devtools/browser/')) {
    clients.set(socket, crypto.randomUUID());
    upgrade(
      req,
      socket,
      (text) => onClientText(socket, text),
      () => {
        clients.delete(socket);
        announceClients();
        console.error('birdman-bridge: client disconnected');
      },
    );
    announceClients();
    console.error('birdman-bridge: client connected');
  } else {
    socket.destroy();
  }
});

server.listen(port, host, () => {
  console.error(`birdman-bridge listening on ws://${host}:${port}`);
});
