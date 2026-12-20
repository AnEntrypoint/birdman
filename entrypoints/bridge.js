import { browser } from 'wxt/browser';
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { CHANNEL, ERROR_INVALID_PARAMS } from '../lib/protocol.js';

export default defineUnlistedScript(() => {
  if (globalThis.birdmanBridge) {
    globalThis.birdmanBridge.wake();
    return;
  }

  const targetOrigin = window.origin === 'null' ? '*' : window.origin;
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
    if (data.kind === 'message' && ready) relay(data.message);
  });

  const relay = (message) => {
    try {
      port.postMessage(message);
    } catch (error) {
      if (message?.id === undefined) return;
      const envelope = message.sessionId === undefined ? { id: message.id } : { id: message.id, sessionId: message.sessionId };
      post('message', { ...envelope, error: { code: ERROR_INVALID_PARAMS, message: `The request cannot reach the extension: ${error.message}` } });
    }
  };

  globalThis.birdmanBridge = { wake };
  open();
});
