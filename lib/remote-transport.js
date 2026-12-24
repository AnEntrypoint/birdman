import { NostrAuth, RelayPool, STUN_SERVERS, createDataSession, createFSM } from 'wireweave';
import * as NostrTools from 'nostr-tools';
import { NAMESPACE } from './remote-link.js';

export function createBrowserTransport(secretKey, turn = []) {
  const items = new Map();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: (key) => items.delete(key),
  };
  const auth = new NostrAuth({ nostrTools: NostrTools, storage, extension: null });
  auth.importKey(secretKey);
  const relayPool = new RelayPool({ verifyEvent: NostrTools.verifyEvent });
  relayPool.connect();
  const session = createDataSession({
    fsm: createFSM(),
    relayPool,
    auth,
    namespace: NAMESPACE,
    iceServers: [...STUN_SERVERS, ...turn],
    maxReassemblyBytes: 0,
  });
  return { session, relayPool, auth };
}
