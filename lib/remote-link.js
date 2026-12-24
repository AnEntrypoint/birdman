import { chunkInput } from 'sharesies/src/rtc-protocol.js';

export const NAMESPACE = 'birdman-remote';
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const lineChunks = (value) => chunkInput(encoder.encode(`${JSON.stringify(value)}\n`));

export function lineReader(onValue) {
  let parts = [];
  let size = 0;
  const take = () => {
    const line = new Uint8Array(size);
    parts.reduce((at, part) => {
      line.set(part, at);
      return at + part.length;
    }, 0);
    parts = [];
    size = 0;
    return decoder.decode(line);
  };
  return (bytes) => {
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(10, start);
      const part = bytes.slice(start, end === -1 ? bytes.length : end);
      size += part.length;
      if (size > MAX_LINE_BYTES) throw new Error('a message is larger than the link carries');
      parts.push(part);
      if (end === -1) return;
      start = end + 1;
      const text = take();
      if (text) onValue(JSON.parse(text));
    }
  };
}
