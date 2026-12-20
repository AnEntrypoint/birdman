import { firstOrchestration, secondOrchestration, sharedChecks } from './orchestrations.mjs';
import { actionChecks, thirdOrchestration } from './actions.mjs';
import { eventChecks, eventOrchestration } from './events.mjs';
import { probe, releaseChecks, runner } from './kit.mjs';
import { requestChecks, requestOrchestration } from './requests.mjs';

const TOOLBAR_WIDGET_ID = 'birdman_lanmower-browser-action';

await probe(
  'firefox',
  async ({ check, server, browser, pageCount, toolbarWindow }) => {
    const { context: orchestrator } = await browser.send('browsingContext.create', { type: 'tab' });
    await browser.send('browsingContext.navigate', { context: orchestrator, url: `${server.origin}/demo/`, wait: 'complete' });
    const baselinePages = await pageCount();
    const windowContext = await toolbarWindow();
    const clickToolbarButton = async () => {
      await browser.send('browsingContext.activate', { context: orchestrator });
      return browser.evaluate(
        windowContext,
        `(() => {
        const item = CustomizableUI.getWidget(${JSON.stringify(TOOLBAR_WIDGET_ID)}).forWindow(window).node;
        const button = item.querySelector('.unified-extensions-item-action-button');
        button.dispatchEvent(new CustomEvent('command', { bubbles: true }));
        return item.id;
      })()`,
      );
    };
    const evaluate = (expression) => browser.evaluate(orchestrator, expression);
    const run = runner(evaluate);

    const clicked = await clickToolbarButton();
    check('toolbar button exists', clicked === TOOLBAR_WIDGET_ID, clicked);

    const first = await run(firstOrchestration, server.origin);
    await browser.send('browsingContext.reload', { context: orchestrator, wait: 'complete' });
    const second = await run(secondOrchestration, first);
    check('Browser.getVersion names Firefox', /^Firefox\//.test(first.product), first.product);
    check('methods outside the emulated set are -32601', first.domDocumentCode === -32601, first.domDocumentCode);
    check(
      'a page CSP that blocks eval moves evaluation to the content script',
      first.strictPageHasContentScriptGlobals === true,
      first.strictPageHasContentScriptGlobals,
    );
    sharedChecks(check, server.origin, first, second);
    actionChecks(check, first, await run(thirdOrchestration, server.origin, first));
    eventChecks(check, await run(eventOrchestration, server.origin));
    requestChecks(check, await run(requestOrchestration, server.origin));

    await clickToolbarButton();
    await releaseChecks(check, { evaluate, pageCount, baselinePages, observedFirst: true });
  },
  { browser: 'firefox' },
);
