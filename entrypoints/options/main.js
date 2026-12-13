import { browser } from 'wxt/browser';

const field = document.getElementById('origins');
const status = document.getElementById('status');

const parse = (text) => {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const origins = [...new Set(lines.filter((line) => URL.canParse(line)).map((line) => new URL(line).origin))];
  return { origins, rejected: lines.length - lines.filter((line) => URL.canParse(line)).length };
};

const stored = await browser.storage.local.get('allowedOrigins');
field.value = (stored.allowedOrigins ?? []).join('\n');

document.getElementById('save').addEventListener('click', async () => {
  const { origins, rejected } = parse(field.value);
  await browser.storage.local.set({ allowedOrigins: origins });
  field.value = origins.join('\n');
  status.textContent = rejected ? `Saved ${origins.length}; ${rejected} line(s) ignored` : `Saved ${origins.length}`;
});
