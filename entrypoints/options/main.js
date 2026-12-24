import { browser } from 'wxt/browser';

const field = document.getElementById('origins');
const status = document.getElementById('status');

const originOf = (line) => (URL.canParse(line) ? new URL(line).origin : 'null');
const parse = (text) => {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const origins = [...new Set(lines.map(originOf).filter((origin) => origin !== 'null'))];
  return { origins, rejected: lines.filter((line) => originOf(line) === 'null').length };
};

const stored = await browser.storage.local.get('allowedOrigins');
field.value = (stored.allowedOrigins ?? []).join('\n');

document.getElementById('save').addEventListener('click', async () => {
  const { origins, rejected } = parse(field.value);
  await browser.storage.local.set({ allowedOrigins: origins });
  field.value = origins.join('\n');
  status.textContent = rejected ? `Saved ${origins.length}; ${rejected} line(s) ignored` : `Saved ${origins.length}`;
});

const invite = document.getElementById('invite');
const remoteStatus = document.getElementById('remote-status');

const turnField = document.getElementById('turn');

const showRemote = (state) => {
  const sharing = Boolean(state?.invite);
  invite.value = state?.invite ?? '';
  document.getElementById('share').disabled = sharing;
  document.getElementById('revoke').disabled = !sharing;
  if (state?.turn !== undefined && document.activeElement !== turnField) turnField.value = state.turn;
  if (state?.failure) remoteStatus.textContent = state.failure;
  else if (!sharing) remoteStatus.textContent = 'Not shared';
  else if (state.relayed) remoteStatus.textContent = `WARNING: RELAYED. No direct route exists, so ${state.relayed} connection(s) pass through a TURN server.`;
  else if (state.forwarded) remoteStatus.textContent = `Being controlled, ${state.forwarded} connection(s) forwarded through another controller`;
  else remoteStatus.textContent = state.controllers ? `Being controlled (${state.controllers} connected)` : 'Shared, no one connected';
};

const remote = async (action, value) => showRemote(await browser.runtime.sendMessage({ birdmanRemote: action, value }));

document.getElementById('save-turn').addEventListener('click', () => remote('turn', turnField.value));
document.getElementById('share').addEventListener('click', () => remote('share'));
document.getElementById('revoke').addEventListener('click', () => remote('revoke'));
remote('status');
setInterval(() => remote('status'), 1000);
