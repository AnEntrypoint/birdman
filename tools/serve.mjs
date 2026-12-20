import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const DEFAULT_PORT = 8787;
export const DEMO_DIRECTORIES = ['demo', 'client'];

const loopbackHostsOf = (port) => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

const segmentsOf = (url) => {
  const pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname);
  const segments = path.posix.normalize(pathname).split('/').filter(Boolean);
  return pathname.endsWith('/') ? [...segments, 'index.html'] : segments;
};

export async function startServer({ root, port = DEFAULT_PORT, directories }) {
  const served = new Set(directories);
  let loopbackHosts = null;
  const server = createServer(async (request, response) => {
    const { host } = request.headers;
    if (host !== undefined && !loopbackHosts.has(host.toLowerCase())) {
      response.writeHead(403).end();
      return;
    }
    let segments;
    try {
      segments = segmentsOf(request.url);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (segments.length < 2 || !served.has(segments[0]) || segments.some((segment) => segment.startsWith('.'))) {
      response.writeHead(404).end();
      return;
    }
    const file = path.join(root, ...segments);
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  loopbackHosts = loopbackHostsOf(server.address().port);
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const requestedPort = process.env.PORT;
  const serve = (port) => startServer({ root, port, directories: DEMO_DIRECTORIES });
  const { origin } = await serve(Number(requestedPort ?? DEFAULT_PORT)).catch((error) => {
    if (error.code !== 'EADDRINUSE' || requestedPort !== undefined) throw error;
    return serve(0);
  });
  console.log(`${origin}/demo/`);
}
