const POLL_DELAY_MS = 100;
const POLL_ATTEMPTS = 200;

export async function waitFor(label, probe) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const value = await probe().catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, POLL_DELAY_MS));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function createChecklist() {
  const checks = [];
  return {
    check: (name, passed, observed) => checks.push({ name, passed: Boolean(passed), observed }),
    report: () => {
      const failed = checks.filter(({ passed }) => !passed);
      console.log(JSON.stringify({ total: checks.length, failed: failed.length, checks }, null, 2));
      return failed.length === 0 ? 0 : 1;
    },
  };
}

class JsonSocket {
  static async open(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`Cannot connect to ${url}`)), { once: true });
    });
    return new this(socket);
  }

  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      const failure = message.error;
      if (failure) pending.reject(new Error(message.message ?? failure.message ?? String(failure)));
      else pending.resolve(message.result);
    });
  }

  request(payload) {
    const id = (this.sequence += 1);
    this.socket.send(JSON.stringify({ id, ...payload }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

export class Cdp extends JsonSocket {
  send(method, params = {}, sessionId) {
    return this.request({ method, params, sessionId });
  }

  async attach(targetId) {
    return (await this.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }

  async extensionWorker(name) {
    const { targetInfos } = await this.send('Target.getTargets');
    for (const target of targetInfos.filter((info) => info.type === 'service_worker' && info.url.startsWith('chrome-extension://'))) {
      const sessionId = await this.attach(target.targetId);
      if ((await this.evaluate(sessionId, 'chrome.runtime.getManifest().name')) === name) return sessionId;
      await this.send('Target.detachFromTarget', { sessionId });
    }
    return null;
  }

  async evaluate(sessionId, expression) {
    const { result, exceptionDetails } = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
}

export class Bidi extends JsonSocket {
  send(method, params = {}) {
    return this.request({ method, params });
  }

  async evaluate(context, expression) {
    const outcome = await this.send('script.evaluate', { expression, target: { context }, awaitPromise: true });
    if (outcome.type === 'exception') throw new Error(outcome.exceptionDetails.text);
    return outcome.result.value;
  }
}
