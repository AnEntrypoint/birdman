import { defineContentScript } from 'wxt/utils/define-content-script';
import { CHANNEL } from '../lib/protocol.js';

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_start',
  main() {
    const targetOrigin = window.location.origin === 'null' ? '*' : window.location.origin;
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (data?.channel !== CHANNEL || data.direction !== 'down' || data.kind !== 'hello') return;
      window.postMessage({ channel: CHANNEL, direction: 'up', kind: 'idle' }, targetOrigin);
    });
  },
});
