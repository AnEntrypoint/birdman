import { browser } from 'wxt/browser';
import {
  BRIDGE_URL,
  CHANNEL,
  ERROR_INVALID_PARAMS,
  ERROR_METHOD_NOT_FOUND,
  PROTOCOL_VERSION,
  errorPayload,
  protocolError,
} from './protocol.js';

const SESSION_PREFIX = 'birdman-tab-';
const BROWSER_CONTEXT_ID = 'birdman-default';
const BRIDGE_FILE = '/bridge.js';
const TARGET_LOOKUP_ATTEMPTS = 40;
const TARGET_LOOKUP_DELAY_MS = 50;
const BRIDGE_RETRY_MS = 2000;

function emptyState() {
  return {
    orchestratorTabId: null,
    orchestratorOrigin: null,
    attachedTabIds: [],
    discoverTargets: false,
    autoAttach: false,
    openedTabIds: [],
  };
}

export function startOrchestrator(backend) {
  let state = emptyState();
  let port = null;
  let socket = null;
  const targetIdByTabId = new Map();
  const attachInFlight = new Map();
  const attachedTabs = new Set();
  const toolbarButton = browser.action ?? browser.browserAction;

  const stateLoaded = browser.storage.session.get('state').then(({ state: stored }) => {
    if (stored) state = { ...emptyState(), ...stored };
  });

  const saveState = () => browser.storage.session.set({ state });

  const sessionIdOfTab = (tabId) => `${SESSION_PREFIX}${tabId}`;

  const tabIdOfSession = (sessionId) => {
    if (!sessionId.startsWith(SESSION_PREFIX)) return null;
    const tabId = Number(sessionId.slice(SESSION_PREFIX.length));
    return state.attachedTabIds.includes(tabId) ? tabId : null;
  };

  const deliverToPage = (message) => {
    try {
      port?.postMessage({ kind: 'message', message });
    } catch {
      port = null;
    }
  };

  const sendToBridge = (message) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const deliver = (message) => {
    deliverToPage(message);
    sendToBridge(message);
  };

  const emit = (method, params, sessionId) => {
    deliver(sessionId === undefined ? { method, params } : { method, params, sessionId });
  };

  const describeTarget = (target) => ({
    targetId: target.id,
    type: target.type,
    title: target.title,
    url: target.url,
    attached: state.attachedTabIds.includes(target.tabId),
    canAccessOpener: false,
    browserContextId: BROWSER_CONTEXT_ID,
  });

  const listTargets = async () => {
    const targets = (await backend.listTargets()).filter((target) => target.tabId !== state.orchestratorTabId);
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

  const attachTab = async (target) => {
    const sessionId = sessionIdOfTab(target.tabId);
    if (state.attachedTabIds.includes(target.tabId)) return sessionId;
    if (!attachInFlight.has(target.tabId)) {
      const attaching = (async () => {
        await backend.attach(target.tabId);
        try {
          await backend.send(target.tabId, 'Page.enable', {});
        } catch (error) {
          await backend.detach(target.tabId).catch(() => {});
          throw error;
        }
        state.attachedTabIds.push(target.tabId);
        attachedTabs.add(target.tabId);
        await saveState();
        emit('Target.attachedToTarget', { sessionId, targetInfo: describeTarget(target), waitingForDebugger: false });
      })().finally(() => attachInFlight.delete(target.tabId));
      attachInFlight.set(target.tabId, attaching);
    }
    await attachInFlight.get(target.tabId);
    return sessionId;
  };

  const forgetTab = async (tabId) => {
    if (!state.attachedTabIds.includes(tabId)) return false;
    state.attachedTabIds = state.attachedTabIds.filter((attached) => attached !== tabId);
    await Promise.all([saveState(), backend.forget(tabId)]);
    emit('Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId: targetIdByTabId.get(tabId) });
    return true;
  };

  const detachTab = async (tabId) => {
    if (!(await forgetTab(tabId))) return;
    await backend.detach(tabId).catch(() => {});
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

    'Target.setDiscoverTargets': async ({ discover }) => {
      state.discoverTargets = Boolean(discover);
      await saveState();
      if (state.discoverTargets) {
        for (const target of await listTargets()) emit('Target.targetCreated', { targetInfo: describeTarget(target) });
      }
      return {};
    },

    'Target.setAutoAttach': async ({ autoAttach }) => {
      state.autoAttach = Boolean(autoAttach);
      await saveState();
      if (state.autoAttach) {
        await Promise.all((await listTargets()).map((target) => attachTab(target).catch(() => null)));
      }
      return {};
    },

    'Target.createTarget': async (params) => {
      const tab = await createTab(params);
      state.openedTabIds = [...state.openedTabIds, tab.id];
      await saveState();
      const target = await targetOfTab(tab.id);
      if (!target) throw protocolError('The created tab did not surface as a target');
      if (state.autoAttach) await attachTab(target);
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

    'Target.attachToTarget': async ({ targetId }) => ({ sessionId: await attachTab(await requireTarget(targetId)) }),

    'Target.detachFromTarget': async ({ sessionId, targetId }) => {
      if (sessionId === undefined) {
        await detachTab((await requireTarget(targetId)).tabId);
        return {};
      }
      const tabId = tabIdOfSession(sessionId);
      if (tabId === null) await backend.detachChild(sessionId);
      else await detachTab(tabId);
      return {};
    },
  };

  const dispatch = (method, params, sessionId) => {
    if (sessionId === undefined) {
      const handler = browserMethods[method];
      if (!handler) throw protocolError(`'${method}' wasn't found`, ERROR_METHOD_NOT_FOUND);
      return handler(params);
    }
    const tabId = tabIdOfSession(sessionId);
    return tabId === null ? backend.sendToChild(sessionId, method, params) : backend.send(tabId, method, params);
  };

  const handleMessage = async (source, { id, method, params = {}, sessionId }) => {
    await stateLoaded;
    const envelope = sessionId === undefined ? { id } : { id, sessionId };
    const outcome = await Promise.resolve()
      .then(() => dispatch(method, params, sessionId))
      .then(
        (result) => ({ result }),
        (error) => ({ error: errorPayload(error) }),
      );
    const reply = { ...envelope, ...outcome };
    if (port === source) deliverToPage(reply);
    else if (socket === source) sendToBridge(reply);
  };

  const openBridge = () => {
    socket = new WebSocket(BRIDGE_URL);
    socket.onmessage = ({ data }) => handleMessage(socket, JSON.parse(data));
    socket.onclose = () => {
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
    const { orchestratorTabId, attachedTabIds, openedTabIds } = state;
    attachedTabs.clear();
    state = emptyState();
    await saveState();
    port?.disconnect();
    port = null;
    await Promise.all([
      ...attachedTabIds.flatMap((tabId) => [backend.forget(tabId), backend.detach(tabId).catch(() => {})]),
      ...openedTabIds.filter((tabId) => tabId !== keepTabId).map((tabId) => browser.tabs.remove(tabId).catch(() => {})),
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
    state = { ...emptyState(), orchestratorTabId: tab.id, orchestratorOrigin: new URL(tab.url).origin };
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
      (sender.origin ?? new URL(sender.url).origin) === state.orchestratorOrigin;
    if (!accepted) {
      candidate.disconnect();
      return;
    }
    port?.disconnect();
    port = candidate;
    candidate.onMessage.addListener((message) => handleMessage(candidate, message));
    candidate.onDisconnect.addListener(() => {
      if (port === candidate) port = null;
    });
    candidate.postMessage({ kind: 'ready' });
  });

  backend.start({
    emit: async (tabId, method, params, childSessionId) => {
      await stateLoaded;
      if (state.attachedTabIds.includes(tabId)) emit(method, params, childSessionId ?? sessionIdOfTab(tabId));
    },
    detached: async (tabId) => {
      await stateLoaded;
      await forgetTab(tabId);
    },
  });

  browser.tabs.onCreated.addListener(async (tab) => {
    await stateLoaded;
    if (state.orchestratorTabId === null || tab.id === state.orchestratorTabId) return;
    if (!state.discoverTargets && !state.autoAttach) return;
    const target = await targetOfTab(tab.id);
    if (!target) return;
    if (state.discoverTargets) emit('Target.targetCreated', { targetInfo: describeTarget(target) });
    if (state.autoAttach) await attachTab(target).catch(() => null);
  });

  browser.tabs.onUpdated.addListener(async (tabId, change, tab) => {
    await stateLoaded;
    if (state.orchestratorTabId === null) {
      if (change.status === 'complete') await queueActivation(tab);
      return;
    }
    if (tabId === state.orchestratorTabId) {
      if (change.url !== undefined && new URL(change.url).origin !== state.orchestratorOrigin) {
        await release();
        await handOver();
        return;
      }
      if (change.status === 'complete') await injectBridge().catch(() => release());
      return;
    }
    const attached = state.attachedTabIds.includes(tabId);
    if (!(state.discoverTargets || attached) || (change.url === undefined && change.title === undefined)) return;
    const target = await targetOfTab(tabId);
    if (target) emit('Target.targetInfoChanged', { targetInfo: describeTarget(target) });
  });

  browser.tabs.onRemoved.addListener(async (tabId) => {
    await stateLoaded;
    if (state.orchestratorTabId === null) return;
    if (tabId === state.orchestratorTabId) {
      await release();
      await handOver();
      return;
    }
    if (state.openedTabIds.includes(tabId)) {
      state.openedTabIds = state.openedTabIds.filter((opened) => opened !== tabId);
      await saveState();
    }
    const wasAttached = attachedTabs.delete(tabId) || state.attachedTabIds.includes(tabId);
    await forgetTab(tabId);
    const targetId = targetIdByTabId.get(tabId);
    targetIdByTabId.delete(tabId);
    if ((state.discoverTargets || wasAttached) && targetId !== undefined) emit('Target.targetDestroyed', { targetId });
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'allowedOrigins' in changes) handOver();
  });

  openBridge();
  stateLoaded.then(listTargets).then(handOver);
}
