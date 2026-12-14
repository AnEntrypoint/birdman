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
  const formId = await birdman.open(`${origin}/probe/form.html`, { background: true });
  const form = await birdman.attach(formId);
  await settle(form);
  const visibility = await form.evaluate('document.visibilityState');
  const result = await form.click('#count');
  const clicks = await form.evaluate('document.querySelector("#count").textContent');
  return JSON.stringify({ visibility, method: result.method, activated: result.activated, clicks });
}

await probe('background-click', async ({ check, server, browser, pageUrl, designate, loaded, open }) => {
  const demoUrl = pageUrl(server, '/demo/');
  const { session } = await open(demoUrl);
  await loaded(session, '/demo/');
  await designate(demoUrl);
  const run = JSON.parse(await browser.evaluate(session, `(${backgroundOrchestration})(${JSON.stringify(server.origin)})`));
  console.log(JSON.stringify(run));
  check('a click on a background tab reaches the page handler', run.clicks === '1', run);
  check('a click on a hidden tab reports that it brought the tab to the front', run.visibility !== 'hidden' || run.activated === true, run);
});
