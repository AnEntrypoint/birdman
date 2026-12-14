import { probe } from './kit.mjs';

export async function backgroundOrchestration(origin) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const settle = async (session) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ready = await session.evaluate('document.readyState === "complete" && location.pathname === "/probe/form.html"').catch(() => false);
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('form never loaded');
  };
  const count = (session) => session.evaluate('document.querySelector("#count").textContent');
  const open = async (options) => {
    const session = await birdman.attach(await birdman.open(`${origin}/probe/form.html`, options));
    await settle(session);
    return session;
  };
  const outcome = (action) => action.then((result) => ({ result }), (error) => ({ error: error.message }));

  const background = await open({ background: true });
  const visibility = await background.evaluate('document.visibilityState');
  const first = await background.click('#count');
  const second = await background.click('#count');
  const clicks = await count(background);

  const foreground = await open({});
  const other = await open({});
  const hiddenAgain = await foreground.evaluate('document.visibilityState');
  const reopened = await foreground.click('#count');
  const reopenedClicks = await count(foreground);
  const otherVisibility = await other.evaluate('document.visibilityState');

  const stuck = await open({ background: true });
  const realSend = stuck.send.bind(stuck);
  stuck.send = (method, params) => (method === 'Page.bringToFront' ? Promise.resolve({}) : realSend(method, params));
  const unshown = await outcome(stuck.click('#count'));
  const unshownClicks = await count(stuck);

  const dropping = await open({});
  const realDropSend = dropping.send.bind(dropping);
  dropping.send = (method, params) =>
    method === 'Input.dispatchMouseEvent' && params.type !== 'mouseMoved' ? Promise.resolve({}) : realDropSend(method, params);
  const dropped = await outcome(dropping.click('#count'));
  const droppedClicks = await count(dropping);

  return JSON.stringify({
    visibility,
    first,
    second,
    clicks,
    hiddenAgain,
    reopened,
    reopenedClicks,
    otherVisibility,
    unshown,
    unshownClicks,
    dropped,
    droppedClicks,
  });
}

await probe(
  'background-click',
  async ({ check, server, browser, pageUrl, designate, loaded, open }) => {
    const demoUrl = pageUrl(server, '/demo/');
    const { session } = await open(demoUrl);
    await loaded(session, '/demo/');
    await designate(demoUrl);
    const run = JSON.parse(await browser.evaluate(session, `(${backgroundOrchestration})(${JSON.stringify(server.origin)})`));
    console.log(JSON.stringify(run));
    check('the tab opened in the background is hidden', run.visibility === 'hidden', run);
    check('a click on a hidden tab reaches the page handler and reports the tab was brought to the front', run.first.activated === true && run.second.activated === false && run.clicks === '2', run);
    check('a tab pushed to the background by a newer tab is brought back and clicked', run.hiddenAgain === 'hidden' && run.reopened.activated === true && run.reopenedClicks === '1' && run.otherVisibility === 'hidden', run);
    check('a click on a tab that stays hidden fails instead of reporting activation', /could not be brought to the front/.test(run.unshown.error ?? '') && run.unshownClicks === '0', run);
    check('a click that the page never receives fails instead of reporting success', /received no click event/.test(run.dropped.error ?? '') && run.droppedClicks === '0', run);
  },
  { headed: true },
);
