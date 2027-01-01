import { browser } from 'wxt/browser';
import { createFetcher } from './fetcher.js';
import { holdDocument, OFFSCREEN_PAGE, releaseDocument } from './offscreen-document.js';

export const FETCH_PORT = 'birdman-fetch';
const HOLDER = 'fetch';
const IDLE_MS = 30000;
const LOST = 'The extension dropped the request; send it again';

export const directFetcher = () => createFetcher();

export function offscreenFetcher() {
  const calls = new Map();
  let port = null;
  let next = 0;
  let waiting = [];
  let idle = null;
  const open = new Set();

  const settled = (requestId) => {
    if (!open.delete(requestId) || open.size > 0) return;
    idle = setTimeout(() => releaseDocument(HOLDER), IDLE_MS);
  };

  const held = (requestId) => {
    clearTimeout(idle);
    open.add(requestId);
  };

  browser.runtime.onConnect.addListener((candidate) => {
    if (candidate.name !== FETCH_PORT || candidate.sender?.url !== browser.runtime.getURL(OFFSCREEN_PAGE)) return;
    port = candidate;
    candidate.onMessage.addListener((message) => {
      const call = calls.get(message.id);
      if (!call) return;
      calls.delete(message.id);
      if (message.error === undefined) call.resolve(message.result);
      else call.reject(new Error(message.error));
    });
    candidate.onDisconnect.addListener(() => {
      if (port !== candidate) return;
      port = null;
      for (const call of calls.values()) call.reject(new Error(LOST));
      calls.clear();
      open.clear();
    });
    for (const ready of waiting) ready();
    waiting = [];
  });

  const connected = async () => {
    if (port) return;
    const arrival = new Promise((resolve) => waiting.push(resolve));
    await holdDocument(HOLDER);
    await arrival;
  };

  const ask = async (op, params) => {
    await connected();
    const id = (next += 1);
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      port.postMessage({ id, op, params });
    });
  };

  const orSettle = (requestId, work) =>
    work.catch((error) => {
      settled(requestId);
      throw error;
    });

  return {
    fetch(params) {
      held(params.requestId);
      return orSettle(params.requestId, ask('fetch', params));
    },
    async read(params) {
      const chunk = await orSettle(params.requestId, ask('read', params));
      if (chunk.done) settled(params.requestId);
      return chunk;
    },
    async cancel(params) {
      const done = await ask('cancel', params);
      settled(params.requestId);
      return done;
    },
  };
}
