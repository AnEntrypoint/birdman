import { probe } from './kit.mjs';
import { waitFor } from './remote.mjs';

const NOT_ACTIVE = -32010;

await probe(
  'activation',
  async ({ check, servers: [listed, unlisted], browser, serviceWorker, open }) => {
    const openPage = (server, tag, timeoutMs) => open(`${server.origin}/probe/auto.html?tag=${tag}&timeout=${timeoutMs}`);
    const outcomeOf = (page) =>
      waitFor('connect outcome', async () => {
        const title = await browser.evaluate(page.session, 'document.title');
        if (!/^(CONNECTED|FAILED) /.test(title)) return null;
        const space = title.indexOf(' ');
        return { kind: title.slice(0, space), ...JSON.parse(title.slice(space + 1)) };
      }).catch(() => null);
    const tabIdOf = (tag) =>
      serviceWorker(`chrome.tabs.query({}).then((tabs) => tabs.find((tab) => tab.url.includes(${JSON.stringify(`tag=${tag}&`)}))?.id ?? null)`);
    const orchestratorTabId = () =>
      serviceWorker("chrome.storage.session.get('state').then(({ state }) => state?.orchestratorTabId ?? null)");

    const idle = await openPage(unlisted, 'idle', 1500);
    const idleOutcome = await outcomeOf(idle);
    check(
      'an inactive page is told to activate Birdman on this tab',
      idleOutcome?.code === NOT_ACTIVE && /activate Birdman on this tab/.test(idleOutcome.message),
      idleOutcome,
    );

    await serviceWorker(`chrome.storage.local.set({ allowedOrigins: [${JSON.stringify(listed.origin)}] }).then(() => true)`);

    const first = await openPage(listed, 'first', 12000);
    const firstOutcome = await outcomeOf(first);
    check('a listed site activates by itself when its tab loads', firstOutcome?.kind === 'CONNECTED', firstOutcome);
    const firstTab = await tabIdOf('first');
    check('the first listed tab is the orchestrator', (await orchestratorTabId()) === firstTab, { firstTab });

    const second = await openPage(listed, 'second', 2500);
    const secondOutcome = await outcomeOf(second);
    check('one orchestrator at a time: a second listed tab stays inactive', secondOutcome?.code === NOT_ACTIVE, secondOutcome);
    const secondTab = await tabIdOf('second');

    await browser.send('Target.closeTarget', { targetId: first.targetId });
    const handedOver = await waitFor('hand over to the second listed tab', async () => {
      const active = await orchestratorTabId();
      return active !== null && active === secondTab ? active : null;
    }).catch(() => null);
    check('when the orchestrator tab closes, another listed tab takes over', handedOver === secondTab, { secondTab, handedOver });

    await serviceWorker("chrome.tabs.create({ url: chrome.runtime.getURL('options.html') }).then((tab) => tab.id)");
    const optionsId = await waitFor('options target', async () => {
      const { targetInfos } = await browser.send('Target.getTargets');
      return targetInfos.find((target) => target.url.endsWith('/options.html'))?.targetId ?? null;
    });
    const optionsSession = await browser.attach(optionsId);
    await waitFor('options page loaded its stored origins', () =>
      browser.evaluate(optionsSession, `document.getElementById("origins")?.value === ${JSON.stringify(listed.origin)}`),
    );
    await browser.evaluate(
      optionsSession,
      'document.getElementById("origins").value = ["https://one.example/path", "not a site", "https://two.example"].join(String.fromCharCode(10)); document.getElementById("save").click(); true',
    );
    const saved = await waitFor('saved origins', async () => {
      const list = await serviceWorker("chrome.storage.local.get('allowedOrigins').then((stored) => JSON.stringify(stored.allowedOrigins ?? null))");
      return list === JSON.stringify(['https://one.example', 'https://two.example']) ? list : null;
    }).catch(() => null);
    check('the options page saves the valid origins only', saved !== null, saved);
    await browser.send('Target.closeTarget', { targetId: optionsId });
  },
  { servers: 2 },
);
