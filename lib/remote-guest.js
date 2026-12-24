import { FRAME, decodeFrame, decodeText, encodeFrame } from 'sharesies/src/rtc-protocol.js';
import { guestName, proveInvite, roomForHost } from 'sharesies/src/invite.js';
import { admitInvited } from './admission.js';
import { lineChunks, lineReader } from './remote-link.js';

export async function startRemoteGuest({ transport, invite, onReady, onLost, onRefused, onMessage, onPath = () => {} }) {
  const { session, relayPool, auth } = transport;
  const { seed, hostKey } = invite;
  let read = lineReader(onMessage);
  const fromHost = (event) => !event.detail.unreliable && event.detail.peerPubkey === hostKey;
  const send = (type, payload) => session.send(hostKey, encodeFrame(type, payload));

  admitInvited(session, { seed, hostKey, trusted: [hostKey] });
  session.addEventListener('peer-open', async (event) => {
    if (!fromHost(event)) return;
    read = lineReader(onMessage);
    send(FRAME.AUTH, await proveInvite(seed, hostKey, auth.pubkey));
  });
  session.addEventListener('peer-close', (event) => {
    if (fromHost(event)) onLost();
  });
  session.addEventListener('peer-closed', (event) => {
    if (event.detail.peerPubkey === hostKey && !session.links.speaksMesh(hostKey)) onLost();
  });
  session.addEventListener('peer-path', (event) => {
    if (event.detail.peerPubkey === hostKey) onPath(event.detail);
  });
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
    path: () => session.peerPath(hostKey),
    seenBrowser: () => session.presenceSeen.has(hostKey),
    networkChanged: () => session.networkChanged(),
    send(value) {
      for (const chunk of lineChunks(value)) send(FRAME.STDIN, chunk);
    },
    async close() {
      await session.disconnect().catch(() => {});
      relayPool.disconnect();
    },
  };
}
