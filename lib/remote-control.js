import { browser } from 'wxt/browser';
import { getPublicKey } from 'nostr-tools';
import { formatInvite } from 'sharesies/src/invite.js';
import { parseTurnList } from 'wireweave';

const STORE_KEY = 'remoteShare';
const TURN_KEY = 'remoteTurn';
const OPTIONS_PAGE = 'options.html';
const ACTIVE_TITLE = 'Birdman: a remote controller is connected. Click to revoke.';
const RELAY_TITLE = 'Birdman WARNING: the remote connection is RELAYED through a TURN server. Click to revoke.';

const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');

const bytesOfHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));

const inviteOf = ({ secretKey, seed }) => formatInvite(seed, getPublicKey(bytesOfHex(secretKey)));

export function startRemoteControl(orchestrator, createRunner) {
  const controllers = new Set();
  const toolbar = browser.action ?? browser.browserAction;
  const defaultTitle = browser.runtime.getManifest()[browser.action ? 'action' : 'browser_action']?.default_title ?? 'Birdman';
  let failure = null;
  let relayed = 0;
  let forwarded = 0;

  const stored = async () => (await browser.storage.local.get(STORE_KEY))[STORE_KEY] ?? null;

  const configured = async (share) => ({ ...share, turn: parseTurnList((await browser.storage.local.get(TURN_KEY))[TURN_KEY]) });

  const showState = async () => {
    const sharing = (await stored()) !== null;
    const connected = controllers.size > 0;
    await toolbar.setBadgeText({ text: relayed > 0 ? 'RLY' : connected ? 'RC' : sharing ? 'SH' : '' });
    await toolbar.setBadgeBackgroundColor({ color: relayed > 0 ? '#6a1b9a' : connected ? '#c62828' : '#ef6c00' });
    await toolbar.setTitle({ title: relayed > 0 ? RELAY_TITLE : connected ? ACTIVE_TITLE : defaultTitle });
  };

  const runner = createRunner((event) => {
    if (event.type === 'opened') {
      controllers.add(event.peer);
      orchestrator.openRemote(event.peer, (message) => runner.send(event.peer, message));
    } else if (event.type === 'closed') {
      controllers.delete(event.peer);
      orchestrator.closeRemote(event.peer);
    } else if (event.type === 'message') {
      if (controllers.has(event.peer)) orchestrator.receiveRemote(event.peer, event.message);
    } else if (event.type === 'synced') {
      controllers.clear();
      for (const peer of event.peers) {
        controllers.add(peer);
        orchestrator.openRemote(peer, (message) => runner.send(peer, message));
      }
      orchestrator.keepRemotes(event.peers);
      failure = null;
    } else if (event.type === 'paths') {
      relayed = event.relayed.length;
      forwarded = event.forwarded.length;
    } else if (event.type === 'failed') {
      failure = event.message;
    }
    showState();
  });

  const status = async () => {
    const share = await stored();
    const turn = (await browser.storage.local.get(TURN_KEY))[TURN_KEY] ?? '';
    return { invite: share ? inviteOf(share) : null, controllers: controllers.size, relayed, forwarded, turn, failure };
  };

  const share = async () => {
    const current = (await stored()) ?? { secretKey: randomHex(), seed: randomHex() };
    await browser.storage.local.set({ [STORE_KEY]: current });
    await runner.start(await configured(current));
    await showState();
    return status();
  };

  const saveTurn = async (text) => {
    parseTurnList(text);
    await browser.storage.local.set({ [TURN_KEY]: text });
    const current = await stored();
    if (current) await runner.start(await configured(current));
    return status();
  };

  const revoke = async () => {
    await browser.storage.local.remove(STORE_KEY);
    controllers.clear();
    relayed = 0;
    forwarded = 0;
    orchestrator.keepRemotes([]);
    await runner.stop();
    failure = null;
    await showState();
    return status();
  };

  const actions = { status, share, revoke, turn: (message) => saveTurn(message.value) };

  browser.runtime.onMessage.addListener((message, sender, respond) => {
    const action = actions[message?.birdmanRemote];
    if (!action || sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL(OPTIONS_PAGE))) return false;
    action(message).then(respond, (error) => respond({ failure: String(error.message ?? error) }));
    return true;
  });

  browser.runtime.onStartup.addListener(showState);
  browser.runtime.onInstalled.addListener(showState);

  stored().then(async (current) => {
    if (current) await runner.start(await configured(current));
    else orchestrator.keepRemotes([]);
    await showState();
  });

  return {
    async interceptClick() {
      if (controllers.size === 0) return false;
      await revoke();
      return true;
    },
  };
}
