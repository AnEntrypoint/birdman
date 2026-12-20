import { firstOrchestration, secondOrchestration, sharedChecks } from './orchestrations.mjs';
import { actionChecks, thirdOrchestration } from './actions.mjs';
import { eventChecks, eventOrchestration } from './events.mjs';
import { probe, releaseChecks, runner } from './kit.mjs';
import { requestChecks, requestOrchestration } from './requests.mjs';
import { waitFor } from './remote.mjs';

await probe('chrome', async ({ check, server, browser, serviceWorker, pageUrl, pageCount, designate, loaded, open }) => {
  const demoUrl = pageUrl(server, '/demo/');
  const { session: orchestratorSession } = await open(demoUrl);
  const baselinePages = await pageCount();
  const pageLoaded = () => loaded(orchestratorSession, '/demo/');
  const clickToolbarButton = () => designate(demoUrl);
  const evaluate = (expression) => browser.evaluate(orchestratorSession, expression);
  const run = runner(evaluate);
  const storedState = (accept) =>
    waitFor('extension state', async () => {
      const state = JSON.parse(await serviceWorker('chrome.storage.session.get("state").then(({ state }) => JSON.stringify(state ?? null))'));
      return state && accept(state) && state;
    });

  await pageLoaded();
  await clickToolbarButton();
  const designated = await storedState((state) => state.orchestratorTabId !== null);
  check('designate records the orchestrator origin', designated.orchestratorScope === server.origin, designated);

  const first = await run(firstOrchestration, server.origin);
  await browser.send('Page.reload', {}, orchestratorSession);
  await pageLoaded();
  const second = await run(secondOrchestration, first);
  check('Browser.getVersion names Chrome', /^Chrome\//.test(first.product), first.product);
  check('raw CDP passes through the debugger', first.domDocumentCode === null, first.domDocumentCode);
  sharedChecks(check, server.origin, first, second);
  actionChecks(check, first, await run(thirdOrchestration, server.origin, first));
  eventChecks(check, await run(eventOrchestration, server.origin));
  requestChecks(check, await run(requestOrchestration, server.origin));

  await clickToolbarButton();
  const released = await storedState((state) => state.orchestratorTabId === null);
  check('release detaches every tab', released.links.page.attachedTabIds.length === 0, released.links.page.attachedTabIds);
  await releaseChecks(check, { evaluate, pageCount, baselinePages });
});
