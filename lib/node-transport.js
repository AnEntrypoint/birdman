import { randomInt } from 'node:crypto';
import { createRtcTransport } from 'sharesies/src/rtc-node.js';
import { turnServer } from 'sharesies/src/turn.js';
import { DIRECT_ICE_SERVERS, announceMappedPorts, stunOnly } from './direct.js';
import { mapPorts } from './port-map.js';
import { NAMESPACE } from './remote-link.js';

const PORTS_HELD = 4;

export async function createNodeConnector() {
  const base = randomInt(49152, 65000);
  const ports = Array.from({ length: PORTS_HELD }, (_, index) => base + index);
  const mapping = await mapPorts(ports);
  const transport = async ({ turn = null } = {}) => {
    const direct = stunOnly(DIRECT_ICE_SERVERS);
    const made = await createRtcTransport({
      namespace: NAMESPACE,
      iceServers: turn ? [...direct, turnServer(turn)] : direct,
      portRangeBegin: ports[0],
      portRangeEnd: ports.at(-1),
    });
    announceMappedPorts(made.session, mapping.mappings);
    return made;
  };
  return { mapping, transport, release: mapping.release };
}
