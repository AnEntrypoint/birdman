import { browser } from 'wxt/browser';
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { CHANNEL } from '../lib/protocol.js';

export default defineUnlistedScript(() => {
  if (globalThis.birdmanBridge) {
    globalThis.birdmanBridge.wake();
    return;
  }

  const targetOrigin = window.location.origin === 'null' ? '*' : window.location.origin;
  let port = null;
  let ready = false;

  const post = (kind, message) => {
    window.postMessage({ channel: CHANNEL, direction: 'up', kind, message }, targetOrigin);
  };

  const open = () => {
    try {
      port = browser.runtime.connect({ name: CHANNEL });
    } catch {
      post('closed');
      return;
    }
    port.onMessage.addListener(({ kind, message }) => {
      if (kind === 'ready') ready = true;
      post(kind, message);
    });
    port.onDisconnect.addListener(() => {
      const wasReady = ready;
      port = null;
      ready = false;
      if (!wasReady) {
        post('closed');
        return;
      }
      post('reset');
      open();
    });
  };

  const wake = () => {
    if (ready) post('ready');
    else if (!port) open();
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (data?.channel !== CHANNEL || data.direction !== 'down') return;
    if (data.kind === 'hello') wake();
    if (data.kind === 'message' && ready) port.postMessage(data.message);
  });

  globalThis.birdmanBridge = { wake };
  open();
});
