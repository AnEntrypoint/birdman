import { NostrAuth, RelayPool, createDataSession, createFSM, sessionSeal } from 'wireweave';
import * as NostrTools from 'nostr-tools';
import * as XState from 'xstate';
import { DIRECT_ICE_SERVERS, stunOnly } from './direct.js';
import { NAMESPACE } from './remote-link.js';

export function createBrowserTransport(secretKey) {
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
    fsm: createFSM(XState),
    xstate: XState,
    relayPool,
    auth,
    namespace: NAMESPACE,
    iceServers: stunOnly(DIRECT_ICE_SERVERS),
    maxReassemblyBytes: 0,
    seal: sessionSeal({ nostrTools: NostrTools, secretKey: auth.privkey, admits: () => true }),
  });
  return { session, relayPool, auth };
}
