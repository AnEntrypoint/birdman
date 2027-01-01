export const BODILESS_STATUS = new Set([101, 103, 204, 205, 304]);
const BODILESS_METHOD = new Set(['GET', 'HEAD']);
const CHUNK = 0x8000;

export const toBase64 = (bytes) => {
  let binary = '';
  for (let at = 0; at < bytes.length; at += CHUNK) binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  return btoa(binary);
};

export const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export const createFetcher = ({ transport = (...args) => globalThis.fetch(...args) } = {}) => {
  const open = new Map();

  const drop = (requestId) => {
    const request = open.get(requestId);
    open.delete(requestId);
    return request;
  };

  return {
    size: () => open.size,

    async fetch({ requestId, url, method = 'GET', headers = [], body }) {
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error('Birdman fetches http and https addresses only');
      const controller = new AbortController();
      open.set(requestId, { controller, reader: null });
      try {
        const response = await transport(url, {
          method,
          headers,
          body: body === undefined || BODILESS_METHOD.has(method.toUpperCase()) ? undefined : fromBase64(body),
          signal: controller.signal,
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          redirect: 'follow',
        });
        const request = open.get(requestId);
        if (!request) throw new Error('The request was cancelled');
        request.reader = BODILESS_STATUS.has(response.status) ? null : (response.body?.getReader() ?? null);
        return {
          status: response.status,
          statusText: response.statusText,
          url: response.url,
          headers: [...response.headers].filter(([name]) => name !== 'content-encoding' && name !== 'content-length'),
        };
      } catch (error) {
        drop(requestId);
        throw error;
      }
    },

    async read({ requestId }) {
      const request = open.get(requestId);
      if (!request) throw new Error('The request was cancelled');
      if (!request.reader) {
        drop(requestId);
        return { done: true };
      }
      try {
        const { value, done } = await request.reader.read();
        if (request.controller.signal.aborted) throw new Error('The request was cancelled');
        if (done) drop(requestId);
        return done ? { done: true } : { done: false, data: toBase64(value) };
      } catch (error) {
        drop(requestId);
        throw error;
      }
    },

    async cancel({ requestId }) {
      const request = drop(requestId);
      request?.controller.abort();
      request?.reader?.cancel().catch(() => {});
      return {};
    },
  };
};
