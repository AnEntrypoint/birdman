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
