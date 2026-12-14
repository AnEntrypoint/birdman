export async function thirdOrchestration(origin, first) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const settle = async (session, pathname) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ready = await session.evaluate(`document.readyState === "complete" && location.pathname === "${pathname}"`).catch(() => false);
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${pathname}`);
  };
  const byTitle = await birdman.find({ title: 'birdman target' });
  const byUrl = await birdman.find({ url: '/probe/target.html' });
  const titleSession = await birdman.attach({ title: 'birdman target' });
  const before = (await birdman.targets()).length;
  const formId = await birdman.open(`${origin}/probe/form.html`, { background: true });
  const closedId = await birdman.open('about:blank', { background: true });
  const afterOpen = (await birdman.targets()).length;
  await birdman.close(closedId);
  const afterClose = (await birdman.targets()).length;
  const form = await birdman.attach(formId);
  await settle(form, '/probe/form.html');
  const typed = await form.type('#name', 'birdman');
  const typedValue = await form.evaluate('document.querySelector("#name").value');
  await form.type('#rich', 'first line\nsecond line');
  const richRead = await form.evaluate('JSON.stringify({ text: document.querySelector("#rich").innerText, paragraphs: document.querySelectorAll("#rich p").length, sent: document.querySelector("#rich").dataset.sent ?? null })');
  await form.click('#count');
  await form.click('#count');
  const clicks = await form.evaluate('document.querySelector("#count").textContent');
  const submitted = await form.submit('#form', { timeoutMs: 10000 });
  const query = await form.evaluate('location.search');
  return JSON.stringify({
    byTitle: byTitle.map((target) => target.targetId),
    byUrl: byUrl.map((target) => target.targetId),
    titleSessionId: titleSession.sessionId,
    before,
    afterOpen,
    afterClose,
    typedMethod: typed.method,
    typedValue,
    richRead,
    clicks,
    submitted,
    query,
  });
}

export function actionChecks(check, first, third) {
  check('find by title returns the existing tab', third.byTitle.length === 1 && third.byTitle[0] === first.targetId, third.byTitle);
  check('find by URL returns the existing tab', third.byUrl.length === 1 && third.byUrl[0] === first.targetId, third.byUrl);
  check('attach by title reuses that tab session', third.titleSessionId === first.sessionId, third.titleSessionId);
  check('open and close change the target count', third.afterOpen === third.before + 2 && third.afterClose === third.before + 1, { before: third.before, afterOpen: third.afterOpen, afterClose: third.afterClose });
  check('type reads back the typed text', third.typedValue === 'birdman', third.typedValue);
  check('type breaks a multi-line text into lines without pressing a bare Enter', (() => { const read = JSON.parse(third.richRead); return read.sent === null && read.text.split(/\n+/).join('|') === 'first line|second line'; })(), third.richRead);
  check('click reaches the page handler', third.clicks === '2', third.clicks);
  check('submit is confirmed by navigation', third.submitted.navigated === true && third.submitted.confirmed === true, third.submitted);
  check('the submitted query carries the typed text', third.query === '?name=birdman', third.query);
}
