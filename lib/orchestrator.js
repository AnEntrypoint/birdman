import { browser } from 'wxt/browser';
import {
  BRIDGE_URL,
  CHANNEL,
  ERROR_INVALID_PARAMS,
  ERROR_METHOD_NOT_FOUND,
  ERROR_SERVER,
  PROTOCOL_VERSION,
  errorPayload,
  protocolError,
  requestError,
} from './protocol.js';

const SESSION_PREFIX = 'birdman-tab-';
const BROWSER_CONTEXT_ID = 'birdman-default';
const BRIDGE_FILE = '/bridge.js';
const TARGET_LOOKUP_ATTEMPTS = 40;
const TARGET_LOOKUP_DELAY_MS = 50;
const BRIDGE_RETRY_MS = 2000;
const LINKS = ['page', 'bridge'];

const opaqueDocumentOf = (url) => {
  const parsed = new URL(url);
  if (parsed.origin !== 'null' && parsed.protocol !== 'file:') return null;
  parsed.hash = '';
  return parsed.href;
};

const grantScopeOf = (url) => opaqueDocumentOf(url) ?? new URL(url).origin;

const senderScopeOf = (sender) => opaqueDocumentOf(sender.url) ?? sender.origin ?? new URL(sender.url).origin;

function emptyLink() {
  return {
    attachedTabIds: [],
    discoverTargets: false,
    autoAttach: false,
    openedTabIds: [],
  };
}

function emptyState(bridge = emptyLink()) {
  return {
    orchestratorTabId: null,
    orchestratorScope: null,
    page: emptyLink(),
    bridge,
  };
}

export function startOrchestrator(backend) {
  let state = emptyState();
  let port = null;
  let socket = null;
  const targetIdByTabId = new Map();
  const attachInFlight = new Map();
  const attachedTabs = { page: new Set(), bridge: new Set() };
  const toolbarButton = browser.action ?? browser.browserAction;
  const extensionOrigin = new URL(browser.runtime.getURL('')).origin;

  const isExtensionPage = (url) => typeof url === 'string' && URL.canParse(url) && new URL(url).origin === extensionOrigin;

  const refuseExtensionPage = () => protocolError('Birdman does not drive its own extension pages', ERROR_INVALID_PARAMS);

  const stateLoaded = browser.storage.session.get('state').then(({ state: stored }) => {
    if (stored?.page && stored.bridge) state = { ...emptyState(), ...stored };
  });

  const saveState = () => browser.storage.session.set({ state });

  const sessionIdOfTab = (tabId) => `${SESSION_PREFIX}${tabId}`;

  const holds = (link, tabId) => state[link].attachedTabIds.includes(tabId);

  const attachedAnywhere = (tabId) => LINKS.some((link) => holds(link, tabId));

  const tabIdOfSession = (sessionId, link) => {
    if (!sessionId.startsWith(SESSION_PREFIX)) return null;
    const tabId = Number(sessionId.slice(SESSION_PREFIX.length));
    return holds(link, tabId) ? tabId : null;
  };

  const deliverToPage = (message) => {
    try {
      port?.postMessage({ kind: 'message', message });
    } catch (error) {
      if (message.id === undefined) return;
      const envelope = message.sessionId === undefined ? { id: message.id } : { id: message.id, sessionId: message.sessionId };
      try {
        port.postMessage({ kind: 'message', message: { ...envelope, error: { code: ERROR_SERVER, message: `The reply cannot reach the page: ${error.message}` } } });
      } catch {
        port = null;
      }
    }
  };

  const sendToBridge = (message) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const deliverTo = (link, message) => (link === 'page' ? deliverToPage(message) : sendToBridge(message));

  const emitTo = (link, method, params, sessionId) => {
    deliverTo(link, sessionId === undefined ? { method, params } : { method, params, sessionId });
  };

  const describeTarget = (target) => ({
    targetId: target.id,
    type: target.type,
    title: target.title,
    url: target.url,
    attached: attachedAnywhere(target.tabId),
    canAccessOpener: false,
    browserContextId: BROWSER_CONTEXT_ID,
  });

  const listTargets = async () => {
    const targets = (await backend.listTargets()).filter(
      (target) => target.tabId !== state.orchestratorTabId && !isExtensionPage(target.url),
    );
    for (const target of targets) targetIdByTabId.set(target.tabId, target.id);
    return targets;
  };

  const targetOfTab = async (tabId) => {
    for (let attempt = 0; attempt < TARGET_LOOKUP_ATTEMPTS; attempt += 1) {
      const target = (await listTargets()).find((candidate) => candidate.tabId === tabId);
      if (target) return target;
      await new Promise((resolve) => setTimeout(resolve, TARGET_LOOKUP_DELAY_MS));
    }
    return null;
  };

  const requireTarget = async (targetId) => {
    const target = (await listTargets()).find((candidate) => candidate.id === targetId);
    if (!target) throw protocolError('No target with given id found', ERROR_INVALID_PARAMS);
    return target;
  };

  const attachBackend = (tabId) => {
    if (!attachInFlight.has(tabId)) {
      const attaching = (async () => {
        await backend.attach(tabId);
        try {
          await backend.send(tabId, 'Page.enable', {});
        } catch (error) {
          await backend.detach(tabId).catch(() => {});
          throw error;
        }
      })().finally(() => attachInFlight.delete(tabId));
      attachInFlight.set(tabId, attaching);
    }
    return attachInFlight.get(tabId);
  };

  const attachTab = async (target, link) => {
    const sessionId = sessionIdOfTab(target.tabId);
    if (holds(link, target.tabId)) return sessionId;
    if (!attachedAnywhere(target.tabId)) await attachBackend(target.tabId);
    if (holds(link, target.tabId)) return sessionId;
    state[link].attachedTabIds.push(target.tabId);
    attachedTabs[link].add(target.tabId);
    await saveState();
    emitTo(link, 'Target.attachedToTarget', { sessionId, targetInfo: describeTarget(target), waitingForDebugger: false });
    return sessionId;
  };

  const forgetTab = async (tabId) => {
    const holders = LINKS.filter((link) => holds(link, tabId));
    if (holders.length === 0) return;
    const targetId = targetIdByTabId.get(tabId);
    for (const link of holders) state[link].attachedTabIds = state[link].attachedTabIds.filter((attached) => attached !== tabId);
    await Promise.all([saveState(), backend.forget(tabId)]);
    for (const link of holders) emitTo(link, 'Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId });
  };

  const detachTab = async (tabId, link) => {
    if (!holds(link, tabId)) return;
    const targetId = targetIdByTabId.get(tabId);
    state[link].attachedTabIds = state[link].attachedTabIds.filter((attached) => attached !== tabId);
    const lastHolder = !attachedAnywhere(tabId);
    await Promise.all([saveState(), lastHolder && backend.forget(tabId)]);
    emitTo(link, 'Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId });
    if (lastHolder) await backend.detach(tabId).catch(() => {});
  };

  const createTab = async ({ url = 'about:blank', newWindow = false, background = false }) => {
    if (!newWindow) return browser.tabs.create({ url, active: !background });
    const created = await browser.windows.create({ url, focused: !background });
    return created.tabs[0];
  };

  const browserMethods = {
    'Browser.getVersion': async () => ({
      protocolVersion: PROTOCOL_VERSION,
      product: navigator.userAgent.match(/(Firefox|Chrome)\/[\d.]+/)?.[0] ?? 'Browser',
      revision: '',
      userAgent: navigator.userAgent,
      jsVersion: '',
    }),

    'Target.getBrowserContexts': async () => ({ browserContextIds: [] }),

    'Target.getTargets': async () => ({ targetInfos: (await listTargets()).map(describeTarget) }),

    'Target.getTargetInfo': async ({ targetId } = {}) => ({
      targetInfo: targetId
        ? describeTarget(await requireTarget(targetId))
        : { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false },
    }),

    'Target.setDiscoverTargets': async ({ discover }, link) => {
      state[link].discoverTargets = Boolean(discover);
      await saveState();
      if (state[link].discoverTargets) {
        for (const target of await listTargets()) emitTo(link, 'Target.targetCreated', { targetInfo: describeTarget(target) });
      }
      return {};
    },

    'Target.setAutoAttach': async ({ autoAttach }, link) => {
      state[link].autoAttach = Boolean(autoAttach);
      await saveState();
      if (state[link].autoAttach) {
        await Promise.all((await listTargets()).map((target) => attachTab(target, link).catch(() => null)));
      }
      return {};
    },

    'Target.createTarget': async (params, link) => {
      if (isExtensionPage(params.url)) throw refuseExtensionPage();
      const tab = await createTab(params);
      state[link].openedTabIds = [...state[link].openedTabIds, tab.id];
      await saveState();
      const target = await targetOfTab(tab.id);
      if (!target) throw protocolError('The created tab did not surface as a target');
      if (state[link].autoAttach) await attachTab(target, link);
      return { targetId: target.id };
    },

    'Target.closeTarget': async ({ targetId }) => {
      const target = await requireTarget(targetId);
      await browser.tabs.remove(target.tabId);
      return { success: true };
    },

    'Target.activateTarget': async ({ targetId }) => {
      const target = await requireTarget(targetId);
      const tab = await browser.tabs.update(target.tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return {};
    },

    'Target.attachToTarget': async ({ targetId }, link) => ({ sessionId: await attachTab(await requireTarget(targetId), link) }),

    'Target.detachFromTarget': async ({ sessionId, targetId }, link) => {
      if (sessionId === undefined) {
        await detachTab((await requireTarget(targetId)).tabId, link);
        return {};
      }
      const tabId = tabIdOfSession(sessionId, link);
      if (tabId === null) await backend.detachChild(sessionId);
      else await detachTab(tabId, link);
      return {};
    },
  };

  const dispatch = (link, method, params, sessionId) => {
    if (sessionId === undefined) {
      if (!Object.hasOwn(browserMethods, method)) throw protocolError(`'${method}' wasn't found`, ERROR_METHOD_NOT_FOUND);
      return browserMethods[method](params, link);
    }
    const tabId = tabIdOfSession(sessionId, link);
    if (method === 'Target.createTarget' && tabId !== null) return browserMethods[method](params, link);
    return tabId === null ? backend.sendToChild(sessionId, method, params) : sendToTab(tabId, method, params);
  };

  const sendToTab = async (tabId, method, params) => {
    const tab = await browser.tabs.get(tabId);
    if (isExtensionPage(tab.url) || isExtensionPage(tab.pendingUrl) || (method === 'Page.navigate' && isExtensionPage(params.url))) {
      throw refuseExtensionPage();
    }
    return backend.send(tabId, method, params);
  };

  const handleMessage = async (link, source, message) => {
    if (typeof message !== 'object' || message === null) return;
    await stateLoaded;
    const { id, method, params = {}, sessionId } = message;
    const envelope = sessionId === undefined ? { id } : { id, sessionId };
    const invalid = requestError(message);
    const outcome = invalid
      ? { error: invalid }
      : await Promise.resolve()
          .then(() => dispatch(link, method, params, sessionId))
          .then(
            (result) => ({ result }),
            (error) => ({ error: errorPayload(error) }),
          );
    if (source === (link === 'page' ? port : socket)) deliverTo(link, { ...envelope, ...outcome });
  };

  const openBridge = () => {
    const opened = new WebSocket(BRIDGE_URL);
    socket = opened;
    opened.onmessage = ({ data }) => handleMessage('bridge', opened, JSON.parse(data));
    opened.onclose = () => {
      socket = null;
      setTimeout(openBridge, BRIDGE_RETRY_MS);
    };
  };

  const injectBridge = async () => {
    const tabId = state.orchestratorTabId;
    await browser.scripting.executeScript({ target: { tabId }, files: [BRIDGE_FILE] });
    await toolbarButton.setBadgeText({ tabId, text: 'ON' });
  };

  const release = async (keepTabId = null) => {
    const { orchestratorTabId, page } = state;
    attachedTabs.page.clear();
    state = emptyState(state.bridge);
    await saveState();
    port?.disconnect();
    port = null;
    await Promise.all([
      ...page.attachedTabIds
        .filter((tabId) => !attachedAnywhere(tabId))
        .flatMap((tabId) => [backend.forget(tabId), backend.detach(tabId).catch(() => {})]),
      ...page.openedTabIds.filter((tabId) => tabId !== keepTabId).map((tabId) => browser.tabs.remove(tabId).catch(() => {})),
    ]);
    if (orchestratorTabId !== null) {
      await toolbarButton.setBadgeText({ tabId: orchestratorTabId, text: '' }).catch(() => {});
    }
  };

  const designate = async (tab) => {
    await stateLoaded;
    const wasOrchestrator = state.orchestratorTabId === tab.id;
    await release(tab.id);
    if (wasOrchestrator) return;
    state = { ...emptyState(state.bridge), orchestratorTabId: tab.id, orchestratorScope: grantScopeOf(tab.url) };
    await saveState();
    await injectBridge().catch(() => release());
  };

  const allowedOrigins = async () =>
    ((await browser.storage.local.get('allowedOrigins')).allowedOrigins ?? []).filter((origin) => origin !== 'null');

  const activateAllowedTab = async (tab) => {
    if (state.orchestratorTabId !== null || !URL.canParse(tab.url ?? '')) return;
    if (!(await allowedOrigins()).includes(new URL(tab.url).origin)) return;
    await designate(tab);
  };

  let activations = Promise.resolve();
  const queueActivation = (tab) => {
    activations = activations.then(() => activateAllowedTab(tab)).catch(() => {});
    return activations;
  };

  const handOver = async () => {
    const listed = await allowedOrigins();
    const tabs = await browser.tabs.query({});
    const next = tabs.find((tab) => URL.canParse(tab.url ?? '') && listed.includes(new URL(tab.url).origin));
    if (next) await queueActivation(next);
  };

  toolbarButton.onClicked.addListener(designate);

  browser.runtime.onConnect.addListener(async (candidate) => {
    await stateLoaded;
    const { sender } = candidate;
    const accepted =
      candidate.name === CHANNEL &&
      sender?.tab?.id === state.orchestratorTabId &&
      sender.frameId === 0 &&
      senderScopeOf(sender) === state.orchestratorScope;
    if (!accepted) {
      candidate.disconnect();
      return;
    }
    port?.disconnect();
    port = candidate;
    candidate.onMessage.addListener((message) => handleMessage('page', candidate, message));
    candidate.onDisconnect.addListener(() => {
      if (port === candidate) port = null;
    });
    candidate.postMessage({ kind: 'ready' });
  });

  backend.start({
    emit: async (tabId, method, params, childSessionId) => {
      await stateLoaded;
      for (const link of LINKS) {
        if (holds(link, tabId)) emitTo(link, method, params, childSessionId ?? sessionIdOfTab(tabId));
      }
    },
    detached: async (tabId) => {
      await stateLoaded;
      await forgetTab(tabId);
    },
  });

  browser.tabs.onCreated.addListener(async (tab) => {
    await stateLoaded;
    if (tab.id === state.orchestratorTabId) return;
    const listeners = LINKS.filter((link) => state[link].discoverTargets || state[link].autoAttach);
    if (listeners.length === 0) return;
    const target = await targetOfTab(tab.id);
    if (!target) return;
    for (const link of listeners) {
      if (state[link].discoverTargets) emitTo(link, 'Target.targetCreated', { targetInfo: describeTarget(target) });
      if (state[link].autoAttach) await attachTab(target, link).catch(() => null);
    }
  });

  browser.tabs.onUpdated.addListener(async (tabId, change, tab) => {
    await stateLoaded;
    if (tabId === state.orchestratorTabId) {
      if (change.url !== undefined && grantScopeOf(change.url) !== state.orchestratorScope) {
        await release();
        await handOver();
        return;
      }
      if (change.status === 'complete') await injectBridge().catch(() => release());
      return;
    }
    if (isExtensionPage(change.url) && attachedAnywhere(tabId)) {
      await forgetTab(tabId);
      await backend.detach(tabId).catch(() => {});
    }
    if (state.orchestratorTabId === null && change.status === 'complete') {
      await queueActivation(tab);
      if (tabId === state.orchestratorTabId) return;
    }
    if (change.url === undefined && change.title === undefined) return;
    const listeners = LINKS.filter((link) => state[link].discoverTargets || holds(link, tabId));
    if (listeners.length === 0) return;
    const target = await targetOfTab(tabId);
    if (target) for (const link of listeners) emitTo(link, 'Target.targetInfoChanged', { targetInfo: describeTarget(target) });
  });

  browser.tabs.onRemoved.addListener(async (tabId) => {
    await stateLoaded;
    if (tabId === state.orchestratorTabId) {
      await release();
      await handOver();
      return;
    }
    const listeners = LINKS.filter((link) => state[link].discoverTargets || attachedTabs[link].has(tabId) || holds(link, tabId));
    for (const link of LINKS) attachedTabs[link].delete(tabId);
    if (LINKS.some((link) => state[link].openedTabIds.includes(tabId))) {
      for (const link of LINKS) state[link].openedTabIds = state[link].openedTabIds.filter((opened) => opened !== tabId);
      await saveState();
    }
    await forgetTab(tabId);
    const targetId = targetIdByTabId.get(tabId);
    targetIdByTabId.delete(tabId);
    if (targetId !== undefined) for (const link of listeners) emitTo(link, 'Target.targetDestroyed', { targetId });
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'allowedOrigins' in changes) handOver();
  });

  openBridge();
  stateLoaded.then(listTargets).then(handOver);
}
