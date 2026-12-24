import { STUN_SERVERS } from 'sharesies/src/stun.js';

export const DIRECT_ICE_SERVERS = Object.freeze([...STUN_SERVERS, Object.freeze({ urls: 'stun:global.stun.twilio.com:3478' })]);

export async function isRelayed(connection) {
  const stats = await connection?.getStats?.().catch(() => null);
  if (!stats) return false;
  const reports = [...stats.values()];
  const transport = reports.find((report) => report.type === 'transport' && report.selectedCandidatePairId);
  const pair = transport
    ? stats.get(transport.selectedCandidatePairId)
    : reports.find((report) => report.type === 'candidate-pair' && report.state === 'succeeded' && (report.selected || report.nominated));
  if (!pair) return false;
  return [pair.localCandidateId, pair.remoteCandidateId].some((id) => stats.get(id)?.candidateType === 'relay');
}

export function stunOnly(servers) {
  for (const url of servers.flatMap(({ urls }) => [].concat(urls))) {
    if (!/^stun:/i.test(url)) throw new Error(`Birdman never relays traffic; refusing ICE server ${url}`);
  }
  return servers;
}

const HOST_UDP = /^(?:a=)?candidate:\S+ (\d+) udp \d+ (\S+) (\d+) typ host/i;

export function mappedCandidates(candidates, mappings) {
  const added = [];
  for (const candidate of candidates) {
    const [, component, address, port] = candidate.candidate?.match(HOST_UDP) ?? [];
    const mapping = mappings.find(({ internal }) => internal === Number(port));
    if (!mapping || address.includes(':') || address.endsWith('.local')) continue;
    added.push({ ...candidate, candidate: `candidate:4242 ${component} UDP 1686052607 ${mapping.ip} ${mapping.external} typ srflx raddr ${address} rport ${port}` });
  }
  return added;
}

export function announceMappedPorts(session, mappings) {
  if (mappings.length === 0) return;
  if (typeof session._publishSignal !== 'function') throw new Error('this wireweave version does not let candidates be added');
  const publish = session._publishSignal.bind(session);
  session._publishSignal = (to, type, data, ...rest) =>
    publish(to, type, type === 'ice' && Array.isArray(data) ? [...data, ...mappedCandidates(data, mappings)] : data, ...rest);
}
