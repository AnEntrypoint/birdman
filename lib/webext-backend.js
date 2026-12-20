import { browser } from 'wxt/browser';
import { ERROR_METHOD_NOT_FOUND, protocolError, sessionNotFound } from './protocol.js';

const TARGET_PREFIX = 'tab-';
const MAIN_FRAME = 0;

function evaluateExpression(expression, awaitPromise) {
  const describe = (value) => {
    if (value === undefined) return { type: 'undefined' };
    if (value === null) return { type: 'object', subtype: 'null', value: null };
    const type = typeof value;
    if (type === 'bigint') return { type, unserializableValue: `${value}n`, description: `${value}n` };
    if (type === 'symbol' || type === 'function') return { type, description: String(value) };
    if (type !== 'object') return { type, value };
    try {
      return { type, value: JSON.parse(JSON.stringify(value)) };
    } catch {
      return { type, description: String(value) };
    }
  };

  const evaluateInPageOrContentScript = () => {
    try {
      return window.eval(expression);
    } catch (error) {
      if (error?.name !== 'EvalError') throw error;
      return (0, eval)(expression);
    }
  };

  const evaluate = async () => {
    const value = evaluateInPageOrContentScript();
    return awaitPromise ? await value : value;
  };

  return evaluate().then(
    (value) => ({ result: describe(value) }),
    (error) => {
      const description = String(error);
      return {
        result: { type: 'object', subtype: 'error', description },
        exceptionDetails: {
          exceptionId: 1,
          text: 'Uncaught',
          lineNumber: 0,
          columnNumber: 0,
          exception: { type: 'object', subtype: 'error', description },
        },
      };
    },
  );
}

export function createWebExtBackend() {
  const pageEventTabIds = new Set();

  const frameIdOf = (tabId, frameId) =>
    frameId === MAIN_FRAME ? `${TARGET_PREFIX}${tabId}` : `${TARGET_PREFIX}${tabId}-frame-${frameId}`;

  const describeFrame = (tabId, { frameId, parentFrameId, url }) => ({
    id: frameIdOf(tabId, frameId),
    ...(frameId === MAIN_FRAME ? {} : { parentId: frameIdOf(tabId, parentFrameId) }),
    loaderId: '',
    url,
    securityOrigin: URL.canParse(url) ? new URL(url).origin : '',
    mimeType: 'text/html',
  });

  const frameTreeOf = (tabId, frames, frame) => ({
    frame: describeFrame(tabId, frame),
    childFrames: frames
      .filter((candidate) => candidate.frameId !== MAIN_FRAME && candidate.parentFrameId === frame.frameId)
      .map((child) => frameTreeOf(tabId, frames, child)),
  });

  const sessionMethods = {
    'Page.enable': async (tabId) => {
      pageEventTabIds.add(tabId);
      return {};
    },

    'Page.disable': async (tabId) => {
      pageEventTabIds.delete(tabId);
      return {};
    },

    'Page.navigate': async (tabId, { url }) => {
      await browser.tabs.update(tabId, { url });
      return { frameId: frameIdOf(tabId, MAIN_FRAME), loaderId: '' };
    },

    'Page.reload': async (tabId, { ignoreCache }) => {
      await browser.tabs.reload(tabId, { bypassCache: Boolean(ignoreCache) });
      return {};
    },

    'Page.bringToFront': async (tabId) => {
      const tab = await browser.tabs.update(tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return {};
    },

    'Page.close': async (tabId) => {
      await browser.tabs.remove(tabId);
      return {};
    },

    'Page.captureScreenshot': async (tabId, { format = 'png', quality }) => {
      const dataUrl = await browser.tabs.captureTab(tabId, { format, quality });
      return { data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
    },

    'Page.getFrameTree': async (tabId) => {
      const frames = await browser.webNavigation.getAllFrames({ tabId });
      const mainFrame = frames.find((frame) => frame.frameId === MAIN_FRAME);
      return { frameTree: frameTreeOf(tabId, frames, mainFrame) };
    },

    'Runtime.evaluate': async (tabId, { expression, awaitPromise }) => {
      const [evaluation] = await browser.tabs.executeScript(tabId, {
        code: `(${evaluateExpression})(${JSON.stringify(expression)}, ${Boolean(awaitPromise)})`,
        runAt: 'document_start',
      });
      return evaluation;
    },
  };

  return {
    listTargets: async () =>
      (await browser.tabs.query({})).map((tab) => ({
        id: `${TARGET_PREFIX}${tab.id}`,
        tabId: tab.id,
        type: 'page',
        title: tab.title,
        url: tab.url,
      })),

    attach: async () => {},

    detach: async () => {},

    forget: async (tabId) => {
      pageEventTabIds.delete(tabId);
    },

    send: (tabId, method, params) => {
      if (!Object.hasOwn(sessionMethods, method)) {
        throw protocolError(
          `'${method}' is not available: Firefox has no debugger API, so only ${Object.keys(sessionMethods).join(', ')} are emulated`,
          ERROR_METHOD_NOT_FOUND,
        );
      }
      return sessionMethods[method](tabId, params);
    },

    parentOf: async () => {
      throw sessionNotFound();
    },

    sendToChild: async () => {
      throw sessionNotFound();
    },

    detachChild: async () => {
      throw sessionNotFound();
    },

    start: ({ emit }) => {
      const emitPageEvent = (method, describe) => (details) => {
        if (pageEventTabIds.has(details.tabId)) emit(details.tabId, method, describe(details));
      };
      const mainFrameTimestamp = (method) => (details) => {
        if (details.frameId === MAIN_FRAME) emitPageEvent(method, () => ({ timestamp: details.timeStamp / 1000 }))(details);
      };

      browser.webNavigation.onCommitted.addListener(
        emitPageEvent('Page.frameNavigated', (details) => ({
          frame: describeFrame(details.tabId, details),
          type: 'Navigation',
        })),
      );
      browser.webNavigation.onDOMContentLoaded.addListener(mainFrameTimestamp('Page.domContentEventFired'));
      browser.webNavigation.onCompleted.addListener(mainFrameTimestamp('Page.loadEventFired'));
    },
  };
}
