import { browser } from 'wxt/browser';

export const OFFSCREEN_PAGE = 'offscreen.html';

const holders = new Set();
let queue = Promise.resolve();

const hasDocument = async () =>
  (await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;

const inTurn = (task) => {
  const done = queue.then(task);
  queue = done.catch(() => {});
  return done;
};

export const holdDocument = (holder) =>
  inTurn(async () => {
    holders.add(holder);
    if (await hasDocument()) return false;
    await browser.offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: ['WEB_RTC', 'WORKERS'],
      justification: 'Holds the peer connection of a paired command line, and the long requests of the page that orchestrates the browser.',
    });
    return true;
  });

export const releaseDocument = (holder) =>
  inTurn(async () => {
    holders.delete(holder);
    if (holders.size === 0 && (await hasDocument())) await browser.offscreen.closeDocument();
  });
