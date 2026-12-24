import { FRAME, decodeFrame, decodeText, encodeFrame } from 'sharesies/src/rtc-protocol.js';
import { guestName, proveInvite, roomForHost } from 'sharesies/src/invite.js';
import { connectToHostOnly } from 'sharesies/src/rtc-peers.js';
import { lineChunks, lineReader } from './remote-link.js';

export async function startRemoteGuest({ transport, invite, onReady, onLost, onRefused, onMessage }) {
  const { session, relayPool, auth } = transport;
  const { seed, hostKey } = invite;
  let read = lineReader(onMessage);
  const fromHost = (event) => !event.detail.unreliable && event.detail.peerPubkey === hostKey;
  const send = (type, payload) => session.send(hostKey, encodeFrame(type, payload));

  connectToHostOnly(session, hostKey);
  session.addEventListener('peer-open', async (event) => {
    if (!fromHost(event)) return;
    read = lineReader(onMessage);
    send(FRAME.AUTH, await proveInvite(seed, hostKey, auth.pubkey));
  });
  const closed = (event) => {
    if (fromHost(event)) onLost();
  };
  session.addEventListener('peer-close', closed);
  session.addEventListener('peer-closed', closed);
  session.addEventListener('data', (event) => {
    if (!fromHost(event)) return;
    const frame = decodeFrame(event.detail.data);
    if (!frame) return;
    if (frame.type === FRAME.ROLE) onReady();
    else if (frame.type === FRAME.NOTICE) onRefused(decodeText(frame.payload));
    else if (frame.type === FRAME.STDOUT) read(frame.payload);
  });

  await session.connect(await roomForHost(hostKey), { displayName: await guestName(seed, hostKey, auth.pubkey) });

  return {
    seenBrowser: () => session.presenceSeen.has(hostKey),
    send(value) {
      for (const chunk of lineChunks(value)) send(FRAME.STDIN, chunk);
    },
    async close() {
      await session.disconnect().catch(() => {});
      relayPool.disconnect();
    },
  };
}
