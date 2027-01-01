import { browser } from 'wxt/browser';
import {
  BRIDGE_URL,
  CHANNEL,
  ERROR_INVALID_PARAMS,
  ERROR_INVALID_REQUEST,
  ERROR_METHOD_NOT_FOUND,
  ERROR_SERVER,
  PROTOCOL_VERSION,
  errorPayload,
  protocolError,
  requestError,
  sessionNotFound,
} from './protocol.js';

const SESSION_PREFIX = 'birdman-tab-';
const BROWSER_CONTEXT_ID = 'birdman-default';
const BRIDGE_FILE = '/bridge.js';
const TARGET_LOOKUP_ATTEMPTS = 40;
const TARGET_LOOKUP_DELAY_MS = 50;
const BRIDGE_RETRY_MS = 2000;
const PAGE_LINK = 'page';
const SHARED_BRIDGE_LINK = 'bridge';
const BRIDGE_CLIENT_PREFIX = 'bridge:';
const REMOTE_PREFIX = 'remote:';

const opaqueDocumentOf = (url) => {
  const parsed = new URL(url);
  if (parsed.origin !== 'null' && parsed.protocol !== 'file:') return null;
  parsed.hash = '';
  return parsed.href;
};

const grantScopeOf = (url) => opaqueDocumentOf(url) ?? new URL(url).origin;

const senderScopeOf = (sender) => opaqueDocumentOf(sender.url) ?? sender.origin ?? new URL(sender.url).origin;

const isBridgeClientLink = (link) => link.startsWith(BRIDGE_CLIENT_PREFIX);

const clientOfLink = (link) => link.slice(BRIDGE_CLIENT_PREFIX.length);

const isRemoteLink = (link) => link.startsWith(REMOTE_PREFIX);

const peerOfLink = (link) => link.slice(REMOTE_PREFIX.length);

const isClientList = (clients) => Array.isArray(clients) && clients.every((client) => typeof client === 'string');

function emptyLink() {
  return {
    attachedTabIds: [],
    discoverTargets: false,
    autoAttach: false,
    openedTabIds: [],
  };
}

function emptyState(links = {}) {
  return {
    orchestratorTabId: null,
    orchestratorScope: null,
    links: { ...links, [PAGE_LINK]: emptyLink() },
  };
}

export function startOrchestrator(backend, { interceptClick = async () => false, fetcher = null } = {}) {
  let state = emptyState();
  let port = null;
  let socket = null;
  const targetIdByTabId = new Map();
  const attachInFlight = new Map();
  const attachedDuringLink = new Map();
  const bridgeClients = new Set();
  const remotes = new Map();
  const fetches = new Map();
  const toolbarButton = browser.action ?? browser.browserAction;
  const extensionOrigin = new URL(browser.runtime.getURL('')).origin;

  const isExtensionPage = (url) => typeof url === 'string' && URL.canParse(url) && new URL(url).origin === extensionOrigin;

  const refuseExtensionPage = () => protocolError('Birdman does not drive its own extension pages', ERROR_INVALID_PARAMS);

  const stateLoaded = browser.storage.session.get('state').then(({ state: stored }) => {
    if (stored?.links?.[PAGE_LINK]) state = { ...emptyState(), ...stored };
  });

  const saveState = () => browser.storage.session.set({ state });

  const linkNames = () => Object.keys(state.links);

  const isLive = (link) => {
    if (isRemoteLink(link)) return remotes.has(peerOfLink(link));
    return !isBridgeClientLink(link) || bridgeClients.has(clientOfLink(link));
  };

  const sessionIdOfTab = (tabId) => `${SESSION_PREFIX}${tabId}`;

  const holds = (link, tabId) => state.links[link]?.attachedTabIds.includes(tabId) ?? false;

  const attachedAnywhere = (tabId) => linkNames().some((link) => holds(link, tabId));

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

  const deliverTo = (link, message) => {
    if (link === PAGE_LINK) deliverToPage(message);
    else if (isRemoteLink(link)) remotes.get(peerOfLink(link))?.(message);
    else sendToBridge(isBridgeClientLink(link) ? { ...message, client: clientOfLink(link) } : message);
  };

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

  const releaseUnheld = async (tabId) => {
    if (attachedAnywhere(tabId)) return;
    await Promise.all([backend.forget(tabId), backend.detach(tabId).catch(() => {})]);
  };

  const attachTab = async (target, link) => {
    const sessionId = sessionIdOfTab(target.tabId);
    if (holds(link, target.tabId)) return sessionId;
    if (!attachedAnywhere(target.tabId)) await attachBackend(target.tabId);
    if (holds(link, target.tabId)) return sessionId;
    const attaching = state.links[link];
    if (!attaching) {
      await releaseUnheld(target.tabId);
      throw sessionNotFound();
    }
    attaching.attachedTabIds.push(target.tabId);
    if (!attachedDuringLink.has(link)) attachedDuringLink.set(link, new Set());
    attachedDuringLink.get(link).add(target.tabId);
    await saveState();
    emitTo(link, 'Target.attachedToTarget', { sessionId, targetInfo: describeTarget(target), waitingForDebugger: false });
    return sessionId;
  };

  const forgetTab = async (tabId) => {
    const holders = linkNames().filter((link) => holds(link, tabId));
    if (holders.length === 0) return;
    const targetId = targetIdByTabId.get(tabId);
    for (const link of holders) state.links[link].attachedTabIds = state.links[link].attachedTabIds.filter((attached) => attached !== tabId);
    await Promise.all([saveState(), backend.forget(tabId)]);
    for (const link of holders) emitTo(link, 'Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId });
  };

  const detachTab = async (tabId, link) => {
    if (!holds(link, tabId)) return;
    const targetId = targetIdByTabId.get(tabId);
    state.links[link].attachedTabIds = state.links[link].attachedTabIds.filter((attached) => attached !== tabId);
    const lastHolder = !attachedAnywhere(tabId);
    await Promise.all([saveState(), lastHolder && backend.forget(tabId)]);
    emitTo(link, 'Target.detachedFromTarget', { sessionId: sessionIdOfTab(tabId), targetId });
    if (lastHolder) await backend.detach(tabId).catch(() => {});
  };

  const cancelFetches = (link) => {
    for (const [requestId, owner] of fetches) {
      if (owner !== link) continue;
      fetches.delete(requestId);
      fetcher.cancel({ requestId }).catch(() => {});
    }
  };

  const ownFetch = (requestId, link) => {
    if (fetches.get(requestId) !== link) throw protocolError('No request with given id found', ERROR_INVALID_PARAMS);
    return requestId;
  };

  const dropLink = async (link) => {
    cancelFetches(link);
    const dropped = state.links[link];
    if (!dropped) return;
    delete state.links[link];
    attachedDuringLink.delete(link);
    await saveState();
    await Promise.all(dropped.attachedTabIds.map(releaseUnheld));
  };

  const setBridgeClients = async (clients) => {
    bridgeClients.clear();
    for (const client of clients) bridgeClients.add(client);
    await stateLoaded;
    await Promise.all(linkNames().filter((link) => !isLive(link)).map(dropLink));
  };

  const requireChildOf = async (link, sessionId) => {
    if (!holds(link, await backend.parentOf(sessionId))) throw sessionNotFound();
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

    'Birdman.fetch': async ({ requestId, ...request }, link) => {
      if (typeof requestId !== 'string' || requestId === '' || fetches.has(requestId)) throw protocolError("Invalid parameters: 'requestId' must be a new non-empty string", ERROR_INVALID_PARAMS);
      fetches.set(requestId, link);
      try {
        return await fetcher.fetch({ ...request, requestId });
      } catch (error) {
        fetches.delete(requestId);
        throw error;
      }
    },

    'Birdman.fetchRead': async ({ requestId }, link) => {
      const chunk = await fetcher.read({ requestId: ownFetch(requestId, link) });
      if (chunk.done) fetches.delete(requestId);
      return chunk;
    },

    'Birdman.fetchCancel': async ({ requestId }, link) => {
      if (fetches.get(requestId) !== link) return {};
      fetches.delete(requestId);
      await fetcher.cancel({ requestId });
      return {};
    },

    'Target.getBrowserContexts': async () => ({ browserContextIds: [] }),

    'Target.getTargets': async () => ({ targetInfos: (await listTargets()).map(describeTarget) }),

    'Target.getTargetInfo': async ({ targetId } = {}) => ({
      targetInfo: targetId
        ? describeTarget(await requireTarget(targetId))
        : { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false },
    }),

    'Target.setDiscoverTargets': async ({ discover }, link) => {
      state.links[link].discoverTargets = Boolean(discover);
      await saveState();
      if (state.links[link]?.discoverTargets) {
        for (const target of await listTargets()) emitTo(link, 'Target.targetCreated', { targetInfo: describeTarget(target) });
      }
      return {};
    },

    'Target.setAutoAttach': async ({ autoAttach }, link) => {
      state.links[link].autoAttach = Boolean(autoAttach);
      await saveState();
      if (state.links[link]?.autoAttach) {
        await Promise.all((await listTargets()).map((target) => attachTab(target, link).catch(() => null)));
      }
      return {};
    },

    'Target.createTarget': async (params, link) => {
      if (isExtensionPage(params.url)) throw refuseExtensionPage();
      const tab = await createTab(params);
      const opener = state.links[link];
      if (opener) {
        opener.openedTabIds = [...opener.openedTabIds, tab.id];
        await saveState();
      }
      const target = await targetOfTab(tab.id);
      if (!target) throw protocolError('The created tab did not surface as a target');
      if (state.links[link]?.autoAttach) await attachTab(target, link);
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
      if (tabId !== null) {
        await detachTab(tabId, link);
        return {};
      }
      await requireChildOf(link, sessionId);
      await backend.detachChild(sessionId);
      return {};
    },
  };

  const sendToTab = async (tabId, method, params) => {
    const tab = await browser.tabs.get(tabId);
    if (isExtensionPage(tab.url) || isExtensionPage(tab.pendingUrl) || (method === 'Page.navigate' && isExtensionPage(params.url))) {
      throw refuseExtensionPage();
    }
    return backend.send(tabId, method, params);
  };

  const dispatch = async (link, method, params, sessionId) => {
    if (sessionId === undefined) {
      if (!Object.hasOwn(browserMethods, method)) throw protocolError(`'${method}' wasn't found`, ERROR_METHOD_NOT_FOUND);
      return browserMethods[method](params, link);
    }
    const tabId = tabIdOfSession(sessionId, link);
    if (tabId !== null) return method === 'Target.createTarget' ? browserMethods[method](params, link) : sendToTab(tabId, method, params);
    await requireChildOf(link, sessionId);
    return backend.sendToChild(sessionId, method, params);
  };

  const sourceOf = (link) => {
    if (link === PAGE_LINK) return port;
    return isRemoteLink(link) ? remotes.get(peerOfLink(link)) : socket;
  };

  const openRemote = (peer, deliver) => remotes.set(peer, deliver);

  const closeRemote = async (peer) => {
    remotes.delete(peer);
    await stateLoaded;
    await dropLink(`${REMOTE_PREFIX}${peer}`);
  };

  const keepRemotes = async (peers) => {
    const kept = new Set(peers);
    for (const peer of [...remotes.keys()]) if (!kept.has(peer)) remotes.delete(peer);
    await stateLoaded;
    await Promise.all(linkNames().filter((link) => isRemoteLink(link) && !kept.has(peerOfLink(link))).map(dropLink));
  };

  const receiveRemote = (peer, message) => {
    if (remotes.has(peer)) handleMessage(`${REMOTE_PREFIX}${peer}`, remotes.get(peer), message);
  };

  const handleMessage = async (link, source, message) => {
    if (typeof message !== 'object' || message === null) return;
    await stateLoaded;
    const { id, method, params = {}, sessionId } = message;
    const envelope = sessionId === undefined ? { id } : { id, sessionId };
    const invalid = requestError(message);
    if (!invalid) state.links[link] ??= emptyLink();
    const outcome = invalid
      ? { error: invalid }
      : await Promise.resolve()
          .then(() => dispatch(link, method, params, sessionId))
          .then(
            (result) => ({ result }),
            (error) => ({ error: errorPayload(error) }),
          );
    if (!isLive(link)) await dropLink(link);
    if (source === sourceOf(link)) deliverTo(link, { ...envelope, ...outcome });
  };

  const receiveFromBridge = (opened, message) => {
    if (message?.bridge === 'clients') {
      if (isClientList(message.clients)) setBridgeClients(message.clients);
      return;
    }
    const client = message?.client;
    if (client === undefined) {
      handleMessage(SHARED_BRIDGE_LINK, opened, message);
    } else if (typeof client === 'string') {
      handleMessage(`${BRIDGE_CLIENT_PREFIX}${client}`, opened, message);
    } else {
      sendToBridge({ id: message.id, error: { code: ERROR_INVALID_REQUEST, message: "Message must have a string 'client' property" } });
    }
  };

  const openBridge = () => {
    const opened = new WebSocket(BRIDGE_URL);
    socket = opened;
    opened.onmessage = ({ data }) => receiveFromBridge(opened, JSON.parse(data));
    opened.onclose = () => {
      socket = null;
      setBridgeClients([]);
      setTimeout(openBridge, BRIDGE_RETRY_MS);
    };
  };

  const injectBridge = async () => {
    const tabId = state.orchestratorTabId;
    await browser.scripting.executeScript({ target: { tabId }, files: [BRIDGE_FILE] });
    await toolbarButton.setBadgeText({ tabId, text: 'ON' });
  };

  const release = async (keepTabId = null) => {
    const { orchestratorTabId } = state;
    const page = state.links[PAGE_LINK];
    attachedDuringLink.delete(PAGE_LINK);
    cancelFetches(PAGE_LINK);
    state = emptyState(state.links);
    await saveState();
    port?.disconnect();
    port = null;
    await Promise.all([
      ...page.attachedTabIds.map(releaseUnheld),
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
    state = { ...emptyState(state.links), orchestratorTabId: tab.id, orchestratorScope: grantScopeOf(tab.url) };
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

  toolbarButton.onClicked.addListener(async (tab) => {
    if (!(await interceptClick())) await designate(tab);
  });

  browser.runtime.onConnect.addListener(async (candidate) => {
    if (candidate.name !== CHANNEL) return;
    await stateLoaded;
    const { sender } = candidate;
    const accepted =
      sender?.tab?.id === state.orchestratorTabId &&
      sender.frameId === 0 &&
      senderScopeOf(sender) === state.orchestratorScope;
    if (!accepted) {
      candidate.disconnect();
      return;
    }
    port?.disconnect();
    cancelFetches(PAGE_LINK);
    port = candidate;
    candidate.onMessage.addListener((message) => handleMessage(PAGE_LINK, candidate, message));
    candidate.onDisconnect.addListener(() => {
      if (port !== candidate) return;
      port = null;
      cancelFetches(PAGE_LINK);
    });
    candidate.postMessage({ kind: 'ready' });
  });

  backend.start({
    emit: async (tabId, method, params, childSessionId) => {
      await stateLoaded;
      for (const link of linkNames()) {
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
    const listening = () => linkNames().filter((link) => state.links[link].discoverTargets || state.links[link].autoAttach);
    if (listening().length === 0) return;
    const target = await targetOfTab(tab.id);
    if (!target) return;
    for (const link of listening()) {
      if (state.links[link]?.discoverTargets) emitTo(link, 'Target.targetCreated', { targetInfo: describeTarget(target) });
      if (state.links[link]?.autoAttach) await attachTab(target, link).catch(() => null);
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
    const listening = () => linkNames().filter((link) => state.links[link].discoverTargets || holds(link, tabId));
    if (listening().length === 0) return;
    const target = await targetOfTab(tabId);
    if (target) for (const link of listening()) emitTo(link, 'Target.targetInfoChanged', { targetInfo: describeTarget(target) });
  });

  browser.tabs.onRemoved.addListener(async (tabId) => {
    await stateLoaded;
    if (tabId === state.orchestratorTabId) {
      await release();
      await handOver();
      return;
    }
    const listeners = linkNames().filter(
      (link) => state.links[link].discoverTargets || attachedDuringLink.get(link)?.has(tabId) || holds(link, tabId),
    );
    for (const attached of attachedDuringLink.values()) attached.delete(tabId);
    const openers = Object.values(state.links).filter((link) => link.openedTabIds.includes(tabId));
    if (openers.length > 0) {
      for (const opener of openers) opener.openedTabIds = opener.openedTabIds.filter((opened) => opened !== tabId);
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

  return { openRemote, closeRemote, keepRemotes, receiveRemote };
}
