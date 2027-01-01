const pageWindow = globalThis.window ?? globalThis;
const CHANNEL = 'birdman';
const HELLO_INTERVAL_MS = 200;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_ACTION_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 100;
const ACTIVATE_TIMEOUT_MS = 3000;
const FRAME_TIMEOUT_MS = 1000;
const DELIVERY_TIMEOUT_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const ERROR_SERVER = -32000;
const ERROR_METHOD_NOT_FOUND = -32601;
export const NOT_ACTIVE = -32010;
export const NOT_INSTALLED = -32011;
export const TIMED_OUT = -32012;

export class BirdmanError extends Error {
  constructor({ code, message }) {
    super(message);
    this.name = 'BirdmanError';
    this.code = code;
  }
}

let sequence = 0;
const failure = (message) => new BirdmanError({ code: ERROR_SERVER, message });
const noElement = (selector) => failure(`No element matches ${selector}`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isMissingMethod = (error) => error.code === ERROR_METHOD_NOT_FOUND;
const BODILESS_STATUS = new Set([101, 103, 204, 205, 304]);
const CHUNK = 0x8000;
const toBase64 = (bytes) => {
  let binary = '';
  for (let at = 0; at < bytes.length; at += CHUNK) binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  return btoa(binary);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const unlessAborted = (signal, promise) =>
  new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
const requestTimeoutOf = (timeoutMs) => {
  if (timeoutMs === undefined || timeoutMs === Infinity || (typeof timeoutMs === 'number' && timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS)) return timeoutMs;
  throw new RangeError(`A request timeout must be a number of milliseconds above 0 and at most ${MAX_TIMER_MS}, or Infinity; got ${String(timeoutMs)}`);
};
const matches = (value, pattern) => (pattern instanceof RegExp ? String(value).search(pattern) !== -1 : String(value).includes(pattern));

export const matchesTarget = (target, { title, url } = {}) =>
  (title === undefined || matches(target.title, title)) && (url === undefined || matches(target.url, url));

function pageLocate(selector) {
  const element = document.querySelector(selector);
  if (!element) return null;
  element.scrollIntoView({ block: 'center', inline: 'center' });
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function pageSelectText(selector) {
  const element = document.querySelector(selector);
  if (!element) return false;
  element.focus();
  if (element.isContentEditable) getSelection().selectAllChildren(element);
  else if (typeof element.select === 'function') element.select();
  return true;
}

function pageSetText(selector, text) {
  const element = document.querySelector(selector);
  if (!element) return false;
  element.focus();
  if (element.isContentEditable) {
    const lines = text.split('\n');
    element.replaceChildren(...lines.flatMap((line, index) => (index === 0 ? [line] : [document.createElement('br'), line])));
  } else {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, text);
  }
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function pageReadText(selector) {
  const element = document.querySelector(selector);
  if (!element) return null;
  return element.isContentEditable ? { rich: true, text: element.innerText } : { rich: false, text: element.value };
}

const flatten = (text) => text.replace(/\s+/g, ' ').trim();

function pageClick(selector) {
  const element = document.querySelector(selector);
  if (!element) return false;
  element.click();
  return true;
}

function pageNextFrame(timeoutMs) {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve(true));
    setTimeout(() => resolve(false), timeoutMs);
  });
}

function pageArmClickCount() {
  if (!globalThis.birdmanClicks) {
    const state = { count: 0 };
    globalThis.birdmanClicks = state;
    addEventListener('click', (event) => {
      if (event.isTrusted) state.count += 1;
    }, true);
  }
  return globalThis.birdmanClicks.count;
}

function pageClickDelivered(baseline) {
  const state = globalThis.birdmanClicks;
  return !state || state.count > baseline;
}

function pageStartSubmit(selector) {
  const element = document.querySelector(selector);
  if (!element) return null;
  const form = element.closest('form');
  if (!form) return { form: false };
  const token = `${Date.now()}-${Math.random()}`;
  form.addEventListener('submit', () => {
    globalThis.birdmanSubmitToken = token;
  }, { once: true });
  form.requestSubmit();
  return { form: true, token, href: location.href };
}

function pageSubmitState(token, href) {
  return { submitted: globalThis.birdmanSubmitToken === token, navigated: location.href !== href };
}

export class BirdmanSession {
  constructor(client, sessionId) {
    this.client = client;
    this.sessionId = sessionId;
  }

  send(method, params, options) {
    return this.client.send(method, params, this.sessionId, options);
  }

  on(method, listener) {
    return this.client.on(method, listener, this.sessionId);
  }

  detach() {
    return this.client.send('Target.detachFromTarget', { sessionId: this.sessionId });
  }

  evaluate(expression, ...args) {
    const source = typeof expression === 'function' ? `(${expression})(${args.map((arg) => JSON.stringify(arg) ?? 'undefined').join(', ')})` : expression;
    return this.send('Runtime.evaluate', { expression: source, returnByValue: true, awaitPromise: true }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails) throw failure(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    });
  }

  async #attempt(method, params) {
    try {
      await this.send(method, params);
      return true;
    } catch (error) {
      if (isMissingMethod(error)) return false;
      throw error;
    }
  }

  async #insertLines(lines) {
    for (let index = 0; index < lines.length; index += 1) {
      if (index > 0) {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 };
        if (!(await this.#attempt('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }))) return false;
        await this.#attempt('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      }
      if (lines[index] !== '' && !(await this.#attempt('Input.insertText', { text: lines[index] }))) return false;
    }
    return true;
  }

  async type(selector, text) {
    if (text.includes('\n')) await this.#foreground();
    if (!(await this.evaluate(pageSelectText, selector))) throw noElement(selector);
    const inserted = await this.#insertLines(text.split('\n'));
    if (!inserted) await this.evaluate(pageSetText, selector, text);
    const read = await this.evaluate(pageReadText, selector);
    const same = read.rich ? flatten(read.text) === flatten(text) : read.text === text;
    if (!same) throw failure(`${selector} reads back ${JSON.stringify(read.text)} after typing ${JSON.stringify(text)}`);
    return { method: inserted ? 'input' : 'script' };
  }

  async #foreground() {
    if ((await this.evaluate('document.visibilityState')) === 'visible') return false;
    await this.send('Page.bringToFront');
    const deadline = Date.now() + ACTIVATE_TIMEOUT_MS;
    while ((await this.evaluate('document.visibilityState')) !== 'visible') {
      if (Date.now() >= deadline) throw failure('The tab is in the background and could not be brought to the front, so input would not reach it');
      await delay(POLL_INTERVAL_MS);
    }
    if (!(await this.evaluate(pageNextFrame, FRAME_TIMEOUT_MS))) {
      throw failure('The tab was brought to the front but drew no frame, so input would not reach it');
    }
    return true;
  }

  async #confirmClick(baseline) {
    const deadline = Date.now() + DELIVERY_TIMEOUT_MS;
    while (!(await this.evaluate(pageClickDelivered, baseline).catch(() => true))) {
      if (Date.now() >= deadline) throw failure('The click was sent to the tab but the page received no click event');
      await delay(POLL_INTERVAL_MS);
    }
  }

  async click(selector) {
    const activated = await this.#foreground();
    const point = await this.evaluate(pageLocate, selector);
    if (!point) throw noElement(selector);
    const pointer = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    if (!(await this.#attempt('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointer }))) {
      if (!(await this.evaluate(pageClick, selector))) throw noElement(selector);
      return { method: 'script', activated };
    }
    const baseline = await this.evaluate(pageArmClickCount);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pointer });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pointer });
    await this.#confirmClick(baseline);
    return { method: 'input', activated };
  }

  async submit(selector, { confirm, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS } = {}) {
    const started = await this.evaluate(pageStartSubmit, selector);
    if (!started) throw noElement(selector);
    if (!started.form) throw failure(`${selector} is not inside a form`);
    const deadline = Date.now() + timeoutMs;
    let last = null;
    for (;;) {
      last = await this.evaluate(pageSubmitState, started.token, started.href).catch(() => null);
      if (last?.navigated) return { navigated: true, confirmed: true };
      if (confirm !== undefined && (await this.evaluate(confirm).catch(() => false))) return { navigated: false, confirmed: true };
      if (Date.now() >= deadline) break;
      await delay(POLL_INTERVAL_MS);
    }
    if (last && !last.submitted) throw failure(`The form of ${selector} did not submit; validation may have stopped it`);
    throw failure(`Submit of ${selector} was not confirmed within ${timeoutMs} ms`);
  }
}

export class Birdman {
  #pending = new Map();
  #abandoned = new Set();
  #requestTimeoutMs;
  #messageListeners = new Set();
  #stateListeners = new Set();
  #transports = new Set();
  #installed = false;
  #targetOrigin = pageWindow.origin === 'null' ? '*' : pageWindow.origin;
  #tag = Math.random().toString(36).slice(2, 8);

  ready = false;

  constructor({ requestTimeoutMs } = {}) {
    this.#requestTimeoutMs = requestTimeoutOf(requestTimeoutMs);
    pageWindow.addEventListener('message', this.#receive);
  }

  #post(kind, message) {
    const envelope = { channel: CHANNEL, direction: 'down', kind, message };
    if (globalThis.window) pageWindow.postMessage(envelope, this.#targetOrigin);
    else pageWindow.postMessage(envelope);
  }

  #receive = (event) => {
    if (globalThis.window && event.source !== pageWindow) return;
    const data = event.data;
    if (data?.channel !== CHANNEL || data.direction !== 'up') return;
    this.#installed = true;
    if (data.kind === 'idle') return;
    if (data.kind === 'message') {
      this.#route(data.message);
      return;
    }
    this.ready = data.kind === 'ready';
    if (!this.ready) this.#failPending(`Birdman connection ${data.kind}`);
    for (const listener of this.#stateListeners) listener(data.kind);
    if (data.kind === 'closed') for (const transport of this.#transports) transport.onclose?.();
  };

  #route(message) {
    if (this.#abandoned.delete(message.id)) return;
    const pending = this.#pending.get(message.id);
    if (pending) {
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new BirdmanError(message.error));
      else pending.resolve(message.result);
      return;
    }
    for (const transport of this.#transports) transport.onmessage?.(JSON.stringify(message));
    if (message.method) for (const listener of this.#messageListeners) listener(message);
  }

  #failPending(reason) {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    this.#abandoned.clear();
    for (const { reject, timer } of pending) {
      clearTimeout(timer);
      reject(failure(reason));
    }
  }

  #unreachable() {
    if (this.#installed) {
      return new BirdmanError({
        code: NOT_ACTIVE,
        message: "Birdman is installed but not active on this tab: activate Birdman on this tab by clicking its toolbar button here, or list this site under Birdman's options so it activates by itself.",
      });
    }
    return new BirdmanError({
      code: NOT_INSTALLED,
      message: 'Birdman did not answer on this page. Install or enable Birdman, then reload this page.',
    });
  }

  whenReady(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
    if (this.ready) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      const settle = (finish) => {
        clearInterval(hello);
        clearTimeout(timeout);
        stopListening();
        finish();
      };
      const stopListening = this.onStateChange((kind) => {
        if (kind === 'ready') settle(() => resolve(this));
      });
      const hello = setInterval(() => this.#post('hello'), HELLO_INTERVAL_MS);
      const timeout = setTimeout(
        () =>
          settle(() =>
            reject(
              this.#unreachable(),
            ),
          ),
        timeoutMs,
      );
      this.#post('hello');
    });
  }

  send(method, params = {}, sessionId, { timeoutMs = this.#requestTimeoutMs } = {}) {
    if (!this.ready) return Promise.reject(failure('Birdman is not connected'));
    let limit;
    try {
      limit = requestTimeoutOf(timeoutMs);
    } catch (error) {
      return Promise.reject(error);
    }
    const id = `birdman-${this.#tag}-${(sequence += 1)}`;
    return new Promise((resolve, reject) => {
      const expire = () => {
        this.#pending.delete(id);
        this.#abandoned.add(id);
        reject(new BirdmanError({ code: TIMED_OUT, message: `${method} got no answer within ${limit} ms` }));
      };
      const timer = Number.isFinite(limit) ? setTimeout(expire, limit) : undefined;
      this.#pending.set(id, { resolve, reject, timer });
      this.#post('message', { id, method, params, sessionId });
    });
  }

  on(method, listener, sessionId) {
    return this.onAny((message) => {
      if (message.method !== method) return;
      if (sessionId !== undefined && message.sessionId !== sessionId) return;
      listener(message.params, message.sessionId);
    });
  }

  onAny(listener) {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onStateChange(listener) {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  session(sessionId) {
    return new BirdmanSession(this, sessionId);
  }

  async targets() {
    return (await this.send('Target.getTargets')).targetInfos;
  }

  async find(matcher = {}) {
    return (await this.targets()).filter((target) => matchesTarget(target, matcher));
  }

  async open(url, options = {}) {
    return (await this.send('Target.createTarget', { url, ...options })).targetId;
  }

  async attach(target) {
    const targetId = typeof target === 'string' ? target : await this.#firstMatch(target);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    return this.session(sessionId);
  }

  async #firstMatch(matcher) {
    const [found] = await this.find(matcher);
    if (!found) throw failure(`No tab matches ${JSON.stringify(matcher)}`);
    return found.targetId;
  }

  close(targetId) {
    return this.send('Target.closeTarget', { targetId });
  }

  transport() {
    const transport = {
      onmessage: null,
      onclose: null,
      send: (text) => this.#post('message', JSON.parse(text)),
      close: () => this.#transports.delete(transport),
    };
    this.#transports.add(transport);
    return transport;
  }

  async fetch(input, init = {}) {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    const bytes = new Uint8Array(await request.arrayBuffer());
    const { signal } = request;
    signal.throwIfAborted();
    const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const cancel = () => this.send('Birdman.fetchCancel', { requestId }).catch(() => {});
    const settle = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    const head = await unlessAborted(
      signal,
      this.send('Birdman.fetch', { requestId, url: request.url, method: request.method, headers: [...headers], body: bytes.length ? toBase64(bytes) : undefined }),
    ).catch((error) => {
      settle();
      throw error;
    });
    const { status, statusText } = head;
    const bodiless = BODILESS_STATUS.has(status);
    if (bodiless) {
      settle();
      cancel();
    }
    const body = bodiless
      ? null
      : new ReadableStream({
          pull: async (controller) => {
            const chunk = await unlessAborted(signal, this.send('Birdman.fetchRead', { requestId }));
            if (!chunk.done) return controller.enqueue(fromBase64(chunk.data));
            settle();
            controller.close();
          },
          cancel: () => {
            settle();
            return cancel();
          },
        });
    return new Response(body, { status, statusText, headers: head.headers });
  }
  dispose() {
    pageWindow.removeEventListener('message', this.#receive);
    this.#failPending('Birdman client disposed');
    this.ready = false;
  }
}

export async function connect({ timeoutMs, requestTimeoutMs } = {}) {
  const birdman = new Birdman({ requestTimeoutMs });
  try {
    return await birdman.whenReady(timeoutMs);
  } catch (error) {
    birdman.dispose();
    throw error;
  }
}
