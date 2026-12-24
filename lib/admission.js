import { guestName } from 'sharesies/src/invite.js';
import { boundedSet } from 'sharesies/src/rtc-peers.js';

export function admitInvited(session, { seed, hostKey, trusted = [] }) {
  if (typeof session._onPresence !== 'function' || typeof session._openSignal !== 'function') {
    throw new Error('this wireweave version does not let peers be checked first');
  }
  const proven = boundedSet(1000);
  for (const peerKey of trusted) proven.add(peerKey);
  const onPresence = session._onPresence.bind(session);
  session._onPresence = async (event) => {
    let name = null;
    try {
      name = JSON.parse(event.content).name;
    } catch {}
    if (typeof name === 'string' && name === (await guestName(seed, hostKey, event.pubkey))) proven.add(event.pubkey);
    if (proven.has(event.pubkey)) onPresence(event);
  };
  const openSignal = session._openSignal.bind(session);
  session._openSignal = (from, ...rest) => {
    if (proven.has(from)) openSignal(from, ...rest);
  };
}
