import { browser } from 'wxt/browser';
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

open();
setInterval(() => emit({ type: 'ping' }), KEEPALIVE_MS);
