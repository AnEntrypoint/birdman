import { browser } from 'wxt/browser';
import { createRuntime } from './remote-runtime.js';

export const REMOTE_PORT = 'birdman-remote';
const OFFSCREEN_PAGE = 'offscreen.html';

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

  const hasDocument = async () =>
    (await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;

  return {
    async start(next) {
      config = next;
      if (!(await hasDocument())) {
        await browser.offscreen.createDocument({
          url: OFFSCREEN_PAGE,
          reasons: ['WEB_RTC'],
          justification: 'Holds the peer connection that a paired command line uses to control this browser.',
        });
      } else port?.postMessage({ type: 'start', config });
    },
    async stop() {
      config = null;
      if (port) port.postMessage({ type: 'stop' });
      await new Promise((resolve) => setTimeout(resolve, 800));
      if (await hasDocument()) await browser.offscreen.closeDocument();
    },
    send: (peer, message) => port?.postMessage({ type: 'send', peer, message }),
  };
}

export function directRunner(emit) {
  const runtime = createRuntime(emit);
  return { start: runtime.start, stop: runtime.stop, send: runtime.send };
}
