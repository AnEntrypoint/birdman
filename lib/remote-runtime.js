import { startRemoteHost } from './remote-host.js';
import { createBrowserTransport } from './remote-transport.js';

export function createRuntime(emit) {
  let host = null;
  let running = null;
  let queue = Promise.resolve();

  const stopHost = async () => {
    const stopping = host;
    host = null;
    running = null;
    await stopping?.stop();
  };

  const run = (task) => {
    queue = queue.then(task).catch((error) => emit({ type: 'failed', message: String(error.message ?? error) }));
    return queue;
  };

  return {
    start: ({ secretKey, seed }) =>
      run(async () => {
        if (running === `${secretKey}.${seed}`) return emit({ type: 'synced', peers: host.peers() });
        await stopHost();
        host = await startRemoteHost({
          transport: createBrowserTransport(secretKey),
          seed,
          onOpen: (peer) => emit({ type: 'opened', peer }),
          onClose: (peer) => emit({ type: 'closed', peer }),
          onMessage: (peer, message) => emit({ type: 'message', peer, message }),
          onRelay: (peers) => emit({ type: 'relayed', peers }),
        });
        running = `${secretKey}.${seed}`;
        emit({ type: 'synced', peers: host.peers() });
      }),
    stop: () => run(stopHost),
    send: (peer, message) => host?.send(peer, message),
    peers: () => host?.peers() ?? [],
  };
}
