const PROTOCOL_VERSION = '1.3';
const CHANNEL = 'birdman';
const SESSION_PREFIX = 'birdman-tab-';
const BROWSER_CONTEXT_ID = 'birdman-default';
const TARGET_LOOKUP_ATTEMPTS = 40;
const TARGET_LOOKUP_DELAY_MS = 50;
const ERROR_SERVER = -32000;
const ERROR_SESSION_NOT_FOUND = -32001;
const ERROR_METHOD_NOT_FOUND = -32601;
const ERROR_INVALID_PARAMS = -32602;

function emptyState() {
  return {
    orchestratorTabId: null,
    orchestratorOrigin: null,
    attachedTabIds: [],
    childSessions: {},
    discoverTargets: false,
    autoAttach: false,
  };
}

let state = emptyState();
let port = null;
const targetIdByTabId = new Map();
const attachInFlight = new Map();

const stateLoaded = chrome.storage.session.get('state').then(({ state: stored }) => {
  if (stored) state = stored;
});

function saveState() {
  return chrome.storage.session.set({ state });
}

function sessionIdOfTab(tabId) {
  return `${SESSION_PREFIX}${tabId}`;
}

function tabIdOfSession(sessionId) {
  if (!sessionId.startsWith(SESSION_PREFIX)) return null;
  const tabId = Number(sessionId.slice(SESSION_PREFIX.length));
  return state.attachedTabIds.includes(tabId) ? tabId : null;
}

function debuggeeOfSession(sessionId) {
  const tabId = tabIdOfSession(sessionId);
  if (tabId !== null) return { tabId };
  const parentTabId = state.childSessions[sessionId];
  return parentTabId === undefined ? null : { tabId: parentTabId, sessionId };
}

function protocolError(message, code = ERROR_SERVER) {
  return Object.assign(new Error(message), { code });
}

function errorPayload(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.message === 'string') return { code: parsed.code ?? ERROR_SERVER, message: parsed.message };
  } catch {}
  return { code: error.code ?? ERROR_SERVER, message: String(error.message ?? error) };
}

function deliver(message) {
  try {
    port?.postMessage({ kind: 'message', message });
  } catch {
    port = null;
  }
}

function emit(method, params, sessionId) {
  deliver(sessionId === undefined ? { method, params } : { method, params, sessionId });
}

function describeTarget(target) {
  return {
    targetId: target.id,
    type: target.type,
    title: target.title,
    url: target.url,
    attached: state.attachedTabIds.includes(target.tabId),
    canAccessOpener: false,
    browserContextId: BROWSER_CONTEXT_ID,
  };
}

async function listTargets() {
  const targets = (await chrome.debugger.getTargets()).filter(
    (target) => target.type === 'page' && target.tabId !== undefined && target.tabId !== state.orchestratorTabId,
  );
  for (const target of targets) targetIdByTabId.set(target.tabId, target.id);
  return targets;
}

async function targetOfTab(tabId) {
  for (let attempt = 0; attempt < TARGET_LOOKUP_ATTEMPTS; attempt += 1) {
    const target = (await listTargets()).find((candidate) => candidate.tabId === tabId);
    if (target) return target;
    await new Promise((resolve) => setTimeout(resolve, TARGET_LOOKUP_DELAY_MS));
  }
  return null;
}

async function requireTarget(targetId) {
  const target = (await listTargets()).find((candidate) => candidate.id === targetId);
  if (!target) throw protocolError('No target with given id found', ERROR_INVALID_PARAMS);
  return target;
}

async function attachTab(target) {
  const sessionId = sessionIdOfTab(target.tabId);
  if (state.attachedTabIds.includes(target.tabId)) return sessionId;
  if (!attachInFlight.has(target.tabId)) {
    const attaching = chrome.debugger
      .attach({ tabId: target.tabId }, PROTOCOL_VERSION)
      .then(async () => {
        state.attachedTabIds.push(target.tabId);
        await saveState();
        emit('Target.attachedToTarget', { sessionId, targetInfo: describeTarget(target), waitingForDebugger: false });
      })
      .finally(() => attachInFlight.delete(target.tabId));
    attachInFlight.set(target.tabId, attaching);
  }
  await attachInFlight.get(target.tabId);
  return sessionId;
}

async function forgetTab(tabId) {
  if (!state.attachedTabIds.includes(tabId)) return false;
  state.attachedTabIds = state.attachedTabIds.filter((attached) => attached !== tabId);
  state.childSessions = Object.fromEntries(
    Object.entries(state.childSessions).filter(([, parentTabId]) => parentTabId !== tabId),
  );
  await saveState();
  emit('Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId: targetIdByTabId.get(tabId) });
  return true;
}

async function detachTab(tabId) {
  if (!(await forgetTab(tabId))) return;
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

async function createTab({ url = 'about:blank', newWindow = false, background = false }) {
  if (!newWindow) return chrome.tabs.create({ url, active: !background });
  const created = await chrome.windows.create({ url, focused: !background });
  return created.tabs[0];
}

const browserMethods = {
  'Browser.getVersion': async () => ({
    protocolVersion: PROTOCOL_VERSION,
    product: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? 'Chrome',
    revision: '',
    userAgent: navigator.userAgent,
    jsVersion: '',
  }),

  'Target.getBrowserContexts': async () => ({ browserContextIds: [] }),

  'Target.getTargets': async () => ({ targetInfos: (await listTargets()).map(describeTarget) }),

  'Target.getTargetInfo': async ({ targetId }) => ({ targetInfo: describeTarget(await requireTarget(targetId)) }),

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
    const target = await targetOfTab(tab.id);
    if (!target) throw protocolError('The created tab did not surface as a target');
    return { targetId: target.id };
  },

  'Target.closeTarget': async ({ targetId }) => {
    const target = await requireTarget(targetId);
    await chrome.tabs.remove(target.tabId);
    return { success: true };
  },

  'Target.activateTarget': async ({ targetId }) => {
    const target = await requireTarget(targetId);
    const tab = await chrome.tabs.update(target.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  },

  'Target.attachToTarget': async ({ targetId }) => ({ sessionId: await attachTab(await requireTarget(targetId)) }),

  'Target.detachFromTarget': async ({ sessionId, targetId }) => {
    if (sessionId === undefined) {
      await detachTab((await requireTarget(targetId)).tabId);
      return {};
    }
    const tabId = tabIdOfSession(sessionId);
    if (tabId !== null) {
      await detachTab(tabId);
      return {};
    }
    const parentTabId = state.childSessions[sessionId];
    if (parentTabId === undefined) throw protocolError('Session with given id not found.', ERROR_SESSION_NOT_FOUND);
    await chrome.debugger.sendCommand({ tabId: parentTabId }, 'Target.detachFromTarget', { sessionId });
    return {};
  },
};

async function dispatch(method, params, sessionId) {
  if (sessionId === undefined) {
    const handler = browserMethods[method];
    if (!handler) throw protocolError(`'${method}' wasn't found`, ERROR_METHOD_NOT_FOUND);
    return handler(params);
  }
  const debuggee = debuggeeOfSession(sessionId);
  if (!debuggee) throw protocolError('Session with given id not found.', ERROR_SESSION_NOT_FOUND);
  return (await chrome.debugger.sendCommand(debuggee, method, params)) ?? {};
}

async function handleMessage(source, { id, method, params = {}, sessionId }) {
  await stateLoaded;
  const envelope = sessionId === undefined ? { id } : { id, sessionId };
  const outcome = await dispatch(method, params, sessionId).then(
    (result) => ({ result }),
    (error) => ({ error: errorPayload(error) }),
  );
  if (port === source) deliver({ ...envelope, ...outcome });
}

async function injectBridge() {
  const tabId = state.orchestratorTabId;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['bridge.js'] });
  await chrome.action.setBadgeText({ tabId, text: 'ON' });
}

async function release() {
  const { orchestratorTabId, attachedTabIds } = state;
  state = emptyState();
  await saveState();
  port?.disconnect();
  port = null;
  await Promise.all(attachedTabIds.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  if (orchestratorTabId !== null) {
    await chrome.action.setBadgeText({ tabId: orchestratorTabId, text: '' }).catch(() => {});
  }
}

async function designate(tab) {
  await stateLoaded;
  const wasOrchestrator = state.orchestratorTabId === tab.id;
  await release();
  if (wasOrchestrator) return;
  state = { ...emptyState(), orchestratorTabId: tab.id, orchestratorOrigin: new URL(tab.url).origin };
  await saveState();
  await injectBridge().catch(release);
}

chrome.action.onClicked.addListener(designate);

chrome.runtime.onConnect.addListener(async (candidate) => {
  await stateLoaded;
  const { sender } = candidate;
  const accepted =
    candidate.name === CHANNEL &&
    sender?.tab?.id === state.orchestratorTabId &&
    sender.frameId === 0 &&
    sender.origin === state.orchestratorOrigin;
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

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  await stateLoaded;
  if (source.tabId === undefined || !state.attachedTabIds.includes(source.tabId)) return;
  if (method === 'Target.attachedToTarget') {
    state.childSessions[params.sessionId] = source.tabId;
    await saveState();
  }
  if (method === 'Target.detachedFromTarget') {
    delete state.childSessions[params.sessionId];
    await saveState();
  }
  emit(method, params, source.sessionId ?? sessionIdOfTab(source.tabId));
});

chrome.debugger.onDetach.addListener(async (source) => {
  await stateLoaded;
  if (source.tabId !== undefined) await forgetTab(source.tabId);
});

chrome.tabs.onCreated.addListener(async (tab) => {
  await stateLoaded;
  if (state.orchestratorTabId === null || tab.id === state.orchestratorTabId) return;
  if (!state.discoverTargets && !state.autoAttach) return;
  const target = await targetOfTab(tab.id);
  if (!target) return;
  if (state.discoverTargets) emit('Target.targetCreated', { targetInfo: describeTarget(target) });
  if (state.autoAttach) await attachTab(target).catch(() => null);
});

chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  await stateLoaded;
  if (state.orchestratorTabId === null) return;
  if (tabId === state.orchestratorTabId) {
    if (change.url !== undefined && new URL(change.url).origin !== state.orchestratorOrigin) {
      await release();
      return;
    }
    if (change.status === 'complete') await injectBridge().catch(release);
    return;
  }
  if (!state.discoverTargets || (change.url === undefined && change.title === undefined)) return;
  const target = await targetOfTab(tabId);
  if (target) emit('Target.targetInfoChanged', { targetInfo: describeTarget(target) });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await stateLoaded;
  if (state.orchestratorTabId === null) return;
  if (tabId === state.orchestratorTabId) {
    await release();
    return;
  }
  await forgetTab(tabId);
  const targetId = targetIdByTabId.get(tabId);
  targetIdByTabId.delete(tabId);
  if (state.discoverTargets && targetId !== undefined) emit('Target.targetDestroyed', { targetId });
});

stateLoaded.then(listTargets);
