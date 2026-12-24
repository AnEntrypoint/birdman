import { FRAME, decodeFrame, decodeText, encodeFrame } from 'sharesies/src/rtc-protocol.js';
import { proveInvite, roomForHost } from 'sharesies/src/invite.js';
import { boundedSet, dropPeer, leaveUnannounced } from 'sharesies/src/rtc-peers.js';
import { admitInvited } from './admission.js';
import { lineChunks, lineReader } from './remote-link.js';

const AUTH_TIMEOUT_MS = 10000;
const MAX_CONTROLLERS = 8;
const FLUSH_MS = 200;

export async function startRemoteHost({ transport, seed, onOpen, onClose, onMessage, onPaths = () => {} }) {
  const { session, relayPool, auth } = transport;
  const hostKey = auth.pubkey;
  const banned = boundedSet(1000);
  const waiting = new Map();
  const controllers = new Map();
  const paths = new Map();

  const send = (peerKey, type, payload) => session.send(peerKey, encodeFrame(type, payload));

  const reportPaths = () => {
    const connected = [...controllers.keys()];
    const through = (kind) => connected.filter((peerKey) => paths.get(peerKey)?.path === kind);
    onPaths({ relayed: through('turn'), forwarded: through('forwarded') });
  };

  const forget = (peerKey) => {
    clearTimeout(waiting.get(peerKey));
    waiting.delete(peerKey);
    if (!controllers.delete(peerKey)) return;
    onClose(peerKey);
    reportPaths();
  };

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
    reportPaths();
  };

  admitInvited(session, { seed, hostKey });
  leaveUnannounced(session);

  session.addEventListener('peer-open', (event) => {
    const { peerPubkey, unreliable } = event.detail;
    if (unreliable || controllers.has(peerPubkey) || banned.has(peerPubkey)) return;
    clearTimeout(waiting.get(peerPubkey));
    waiting.set(peerPubkey, setTimeout(() => reject(peerPubkey, 'no invite proof'), AUTH_TIMEOUT_MS));
  });

  session.addEventListener('peer-close', (event) => {
    if (!event.detail.unreliable) forget(event.detail.peerPubkey);
  });
  session.addEventListener('peer-closed', (event) => {
    if (!session.links.speaksMesh(event.detail.peerPubkey)) forget(event.detail.peerPubkey);
  });

  session.addEventListener('peer-path', (event) => {
    paths.set(event.detail.peerPubkey, event.detail);
    reportPaths();
  });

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
      for (const peerKey of [...controllers.keys(), ...waiting.keys()]) reject(peerKey, 'sharing was stopped');
      await new Promise((resolve) => setTimeout(resolve, FLUSH_MS * 2));
      await session.disconnect().catch(() => {});
      relayPool.disconnect();
    },
  };
}
