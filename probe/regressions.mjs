import { probe } from './kit.mjs';
import { waitFor } from './remote.mjs';

await probe('regressions', async ({ check, server, browser, pageUrl, designate, loaded, open }) => {
  const openPage = async (pathname) => {
    const { session } = await open(pageUrl(server, pathname));
    await loaded(session, pathname);
    return session;
  };
  const designatePage = (pathname) => designate(pageUrl(server, pathname));
  const titleAfter = (session, prefix) =>
    waitFor(`${prefix} title`, async () => {
      const title = await browser.evaluate(session, 'document.title');
      return title.startsWith(prefix) ? title.slice(prefix.length) : null;
    }).catch(() => null);

  const opener = await openPage('/probe/opener.html');
  await designatePage('/probe/opener.html');
  const childId = await titleAfter(opener, 'OPENER ');
  check('the orchestrator opens a child tab', Boolean(childId), childId);

  await designatePage('/probe/orchestrator.html');
  const child = childId ? await browser.attach(childId).catch(() => null) : null;
  if (child) await loaded(child, '/probe/orchestrator.html').catch(() => null);
  const childReport = child ? await titleAfter(child, 'ORCH ') : null;
  check(
    'a tab the orchestrator opened stays reachable once it is designated',
    childReport !== null && /^Chrome\//.test(JSON.parse(childReport).product),
    childReport,
  );

  const previous = await openPage('/probe/previous.html');
  await designatePage('/probe/previous.html');
  const previousReport = await titleAfter(previous, 'PREV ');
  const previousResult = previousReport === null ? null : JSON.parse(previousReport);
  check(
    'the previous client still connects',
    previousResult !== null && /^Chrome\//.test(previousResult.product),
    previousResult,
  );
  check('the previous client opens and closes a tab', previousResult?.closed === true, previousResult);
});
