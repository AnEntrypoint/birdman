import * as NostrTools from 'nostr-tools';
import { WebSocket } from 'ws';
import { NostrAuth, RelayPool, STUN_SERVERS, createDataSession, createFSM } from 'wireweave';
import { createMemoryStorage, installRtcGlobals, makeNativePeerConnectionFactory } from 'sharesies/src/rtc-node.js';
import { turnServer } from 'sharesies/src/turn.js';
import { NAMESPACE } from './remote-link.js';

export async function createNodeTransport({ turn = null, secretKey, relays, stun = STUN_SERVERS, portMapper } = {}) {
  await installRtcGlobals();
  const [ndc, { RTCPeerConnection }] = await Promise.all([import('node-datachannel'), import('node-datachannel/polyfill')]);
  const auth = new NostrAuth({ nostrTools: NostrTools, storage: createMemoryStorage(), extension: null });
  if (secretKey) auth.importKey(secretKey);
  else auth.generateKey();
  const relayPool = new RelayPool({
    verifyEvent: NostrTools.verifyEvent,
    WebSocketImpl: WebSocket,
    ...(relays ? { relays, fallbackRelays: [], autoRotate: false } : {}),
  });
  relayPool.connect();
  const session = createDataSession({
    fsm: createFSM(),
    relayPool,
    auth,
    namespace: NAMESPACE,
    createPeerConnection: makeNativePeerConnectionFactory({ PeerConnection: ndc.PeerConnection, PolyfillRTCPeerConnection: RTCPeerConnection }),
    iceServers: turn ? [...stun, turnServer(turn)] : stun,
    maxReassemblyBytes: 0,
    portMapper,
  });
  return { session, relayPool, auth };
}
