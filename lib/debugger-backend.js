import { browser } from 'wxt/browser';
import { PROTOCOL_VERSION, sessionNotFound } from './protocol.js';

export function createDebuggerBackend() {
  let childSessions = {};

  const childSessionsLoaded = browser.storage.session.get('childSessions').then((stored) => {
    if (stored.childSessions) childSessions = stored.childSessions;
  });

  const saveChildSessions = () => browser.storage.session.set({ childSessions });

  const parentTabOf = async (sessionId) => {
    await childSessionsLoaded;
    const tabId = childSessions[sessionId];
    if (tabId === undefined) throw sessionNotFound();
    return tabId;
  };

  return {
    listTargets: async () =>
      (await browser.debugger.getTargets()).filter((target) => target.type === 'page' && target.tabId !== undefined),

    attach: (tabId) => browser.debugger.attach({ tabId }, PROTOCOL_VERSION),

    detach: (tabId) => browser.debugger.detach({ tabId }),

    parentOf: parentTabOf,

    forget: async (tabId) => {
      await childSessionsLoaded;
      childSessions = Object.fromEntries(
        Object.entries(childSessions).filter(([, parentTabId]) => parentTabId !== tabId),
      );
      await saveChildSessions();
    },

    send: async (tabId, method, params) => (await browser.debugger.sendCommand({ tabId }, method, params)) ?? {},

    sendToChild: async (sessionId, method, params) => {
      const tabId = await parentTabOf(sessionId);
      return (await browser.debugger.sendCommand({ tabId, sessionId }, method, params)) ?? {};
    },

    detachChild: async (sessionId) => {
      const tabId = await parentTabOf(sessionId);
      await browser.debugger.sendCommand({ tabId }, 'Target.detachFromTarget', { sessionId });
    },

    start: ({ emit, detached }) => {
      browser.debugger.onEvent.addListener(async (source, method, params) => {
        if (source.tabId === undefined) return;
        await childSessionsLoaded;
        if (method === 'Target.attachedToTarget') {
          childSessions[params.sessionId] = source.tabId;
          await saveChildSessions();
        }
        if (method === 'Target.detachedFromTarget') {
          delete childSessions[params.sessionId];
          await saveChildSessions();
        }
        emit(source.tabId, method, params, source.sessionId);
      });

      browser.debugger.onDetach.addListener((source) => {
        if (source.tabId !== undefined) detached(source.tabId);
      });
    },
  };
}
