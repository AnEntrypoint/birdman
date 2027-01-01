import { browser } from 'wxt/browser';
import { FETCH_PORT } from '../../lib/fetch-runner.js';
import { createFetcher } from '../../lib/fetcher.js';
import { createRuntime } from '../../lib/remote-runtime.js';
import { REMOTE_PORT } from '../../lib/remote-runner.js';

const KEEPALIVE_MS = 20000;
const RECONNECT_MS = 500;
let port = null;

const emit = (message) => port?.postMessage(message);
const runtime = createRuntime(emit);

const handle = (message) => {
  if (message.type === 'start') runtime.start(message.config);
  else if (message.type === 'stop') runtime.stop();
  else if (message.type === 'send') runtime.send(message.peer, message.message);
};

const open = () => {
  port = browser.runtime.connect({ name: REMOTE_PORT });
  port.onMessage.addListener(handle);
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(open, RECONNECT_MS);
  });
  emit({ type: 'synced', peers: runtime.peers() });
};

const fetcher = createFetcher();

const serveFetches = () => {
  const requests = browser.runtime.connect({ name: FETCH_PORT });
  requests.onMessage.addListener(({ id, op, params }) => {
    fetcher[op](params).then(
      (result) => requests.postMessage({ id, result }),
      (error) => requests.postMessage({ id, error: String(error.message ?? error) }),
    );
  });
  requests.onDisconnect.addListener(() => setTimeout(serveFetches, RECONNECT_MS));
};

open();
serveFetches();
setInterval(() => emit({ type: 'ping' }), KEEPALIVE_MS);
