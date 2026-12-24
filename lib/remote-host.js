import { FRAME, decodeFrame, decodeText, encodeFrame } from 'sharesies/src/rtc-protocol.js';
import { guestName, proveInvite, roomForHost } from 'sharesies/src/invite.js';
import { boundedSet, dropPeer, leaveUnannounced, restrictPeers } from 'sharesies/src/rtc-peers.js';
import { isRelayed } from './direct.js';
import { lineChunks, lineReader } from './remote-link.js';

const RELAY_CHECK_MS = 5000;

const AUTH_TIMEOUT_MS = 10000;
const MAX_CONTROLLERS = 8;
const FLUSH_MS = 200;

function verifyPresence(session, proven, admit) {
  if (typeof session._onPresence !== 'function') throw new Error('this wireweave version does not let presence be checked first');
  const act = session._onPresence.bind(session);
  session._onPresence = async (event) => {
    const name = (() => {
      try {
        return JSON.parse(event.content).name;
      } catch {
        return null;
      }
    })();
    if (typeof name === 'string' && name === (await admit(event.pubkey))) proven.add(event.pubkey);
    return act(event);
  };
}

export async function startRemoteHost({ transport, seed, onOpen, onClose, onMessage, onRelay = () => {} }) {
  const { session, relayPool, auth } = transport;
  const hostKey = auth.pubkey;
  const proven = boundedSet(1000);
  const banned = boundedSet(1000);
  const waiting = new Map();
  const controllers = new Map();
  const relayed = new Set();

  const send = (peerKey, type, payload) => session.send(peerKey, encodeFrame(type, payload));

  const forget = (peerKey) => {
    clearTimeout(waiting.get(peerKey));
    waiting.delete(peerKey);
    if (controllers.delete(peerKey)) onClose(peerKey);
    if (relayed.delete(peerKey)) onRelay([...relayed]);
  };

  const checkRelays = setInterval(async () => {
    for (const peerKey of controllers.keys()) {
      const now = await isRelayed(session.peers.get(peerKey)?.pc);
      if (!controllers.has(peerKey) || now === relayed.has(peerKey)) continue;
      if (now) relayed.add(peerKey);
      else relayed.delete(peerKey);
      onRelay([...relayed]);
    }
  }, RELAY_CHECK_MS);

  const reject = (peerKey, reason) => {
    banned.add(peerKey);
    send(peerKey, FRAME.NOTICE, reason);
    forget(peerKey);
    setTimeout(() => dropPeer(session, peerKey), FLUSH_MS);
  };

  const admit = async (peerKey, proof) => {
    if (proof !== (await proveInvite(seed, hostKey, peerKey))) return reject(peerKey, 'invite not accepted');
    if (controllers.size >= MAX_CONTROLLERS) return reject(peerKey, 'too many controllers');
    clearTimeout(waiting.get(peerKey));
    waiting.delete(peerKey);
    controllers.set(peerKey, lineReader((value) => onMessage(peerKey, value)));
    send(peerKey, FRAME.ROLE, 'input');
    onOpen(peerKey);
  };

  restrictPeers(session, (peerKey) => proven.has(peerKey) && !banned.has(peerKey));
  verifyPresence(session, proven, (peerKey) => guestName(seed, hostKey, peerKey));
  leaveUnannounced(session);

  session.addEventListener('peer-open', (event) => {
    const { peerPubkey, unreliable } = event.detail;
    if (unreliable || controllers.has(peerPubkey)) return;
    clearTimeout(waiting.get(peerPubkey));
    waiting.set(peerPubkey, setTimeout(() => reject(peerPubkey, 'no invite proof'), AUTH_TIMEOUT_MS));
  });

  const closed = (event) => {
    if (!event.detail.unreliable) forget(event.detail.peerPubkey);
  };
  session.addEventListener('peer-close', closed);
  session.addEventListener('peer-closed', closed);

  session.addEventListener('data', (event) => {
    const { peerPubkey, unreliable, data } = event.detail;
    if (unreliable || banned.has(peerPubkey)) return;
    const frame = decodeFrame(data);
    if (!frame) return;
    const read = controllers.get(peerPubkey);
    if (!read) {
      if (frame.type === FRAME.AUTH) admit(peerPubkey, decodeText(frame.payload));
      return;
    }
    if (frame.type !== FRAME.STDIN) return;
    try {
      read(frame.payload);
    } catch (error) {
      reject(peerPubkey, error.message);
    }
  });

  await session.connect(await roomForHost(hostKey), { displayName: 'host' });

  return {
    hostKey,
    peers: () => [...controllers.keys()],
    send(peerKey, value) {
      if (controllers.has(peerKey)) for (const chunk of lineChunks(value)) send(peerKey, FRAME.STDOUT, chunk);
    },
    async stop() {
      clearInterval(checkRelays);
      for (const peerKey of [...controllers.keys(), ...waiting.keys()]) reject(peerKey, 'sharing was stopped');
      await new Promise((resolve) => setTimeout(resolve, FLUSH_MS * 2));
      await session.disconnect().catch(() => {});
      relayPool.disconnect();
    },
  };
}
