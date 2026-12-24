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
    start: ({ secretKey, seed, turn = [] }) =>
      run(async () => {
        const wanted = JSON.stringify([secretKey, seed, turn]);
        if (running === wanted) return emit({ type: 'synced', peers: host.peers() });
        await stopHost();
        host = await startRemoteHost({
          transport: createBrowserTransport(secretKey, turn),
          seed,
          onOpen: (peer) => emit({ type: 'opened', peer }),
          onClose: (peer) => emit({ type: 'closed', peer }),
          onMessage: (peer, message) => emit({ type: 'message', peer, message }),
          onPaths: (paths) => emit({ type: 'paths', ...paths }),
        });
        running = wanted;
        emit({ type: 'synced', peers: host.peers() });
      }),
    stop: () => run(stopHost),
    send: (peer, message) => host?.send(peer, message),
    peers: () => host?.peers() ?? [],
  };
}
