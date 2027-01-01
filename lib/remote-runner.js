import { browser } from 'wxt/browser';
import { holdDocument, OFFSCREEN_PAGE, releaseDocument } from './offscreen-document.js';
import { createRuntime } from './remote-runtime.js';

export const REMOTE_PORT = 'birdman-remote';
const HOLDER = 'remote';

export function offscreenRunner(emit) {
  let port = null;
  let config = null;

  browser.runtime.onConnect.addListener((candidate) => {
    if (candidate.name !== REMOTE_PORT || candidate.sender?.url !== browser.runtime.getURL(OFFSCREEN_PAGE)) return;
    port = candidate;
    candidate.onMessage.addListener((message) => message.type !== 'ping' && emit(message));
    candidate.onDisconnect.addListener(() => {
      if (port === candidate) port = null;
    });
    if (config) candidate.postMessage({ type: 'start', config });
  });

  return {
    async start(next) {
      config = next;
      if (!(await holdDocument(HOLDER))) port?.postMessage({ type: 'start', config });
    },
    async stop() {
      config = null;
      if (port) port.postMessage({ type: 'stop' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      if (!config) await releaseDocument(HOLDER);
    },
    send: (peer, message) => port?.postMessage({ type: 'send', peer, message }),
  };
}

export function directRunner(emit) {
  const runtime = createRuntime(emit);
  return { start: runtime.start, stop: runtime.stop, send: runtime.send };
}
