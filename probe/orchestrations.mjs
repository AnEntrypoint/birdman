export async function firstOrchestration(origin) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const seen = [];
  birdman.onAny((message) => seen.push(message.method));
  const codeOf = (promise) => promise.then(() => null, (error) => error.code);
  const settle = async (label, probe) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const value = await probe().catch(() => null);
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const openAndAttach = async (pathname) => {
    const targetId = await birdman.open(`${origin}${pathname}`, { background: true });
    const session = await birdman.attach(targetId);
    const title = await settle(`${pathname} title`, async () => {
      const { result } = await session.send('Runtime.evaluate', {
        expression: `document.readyState === "complete" && location.pathname === "${pathname}" && document.title`,
      });
      return result.value;
    });
    return { targetId, session, title };
  };

  const { product } = await birdman.send('Browser.getVersion');
  await birdman.send('Target.setDiscoverTargets', { discover: true });
  const { targetId, session, title } = await openAndAttach('/probe/target.html');
  const strict = await openAndAttach('/probe/strict.html');
  const strictWorld = await strict.session.send('Runtime.evaluate', { expression: 'typeof window.wrappedJSObject' });
  await birdman.close(strict.targetId);

  const pageWorld = await session.send('Runtime.evaluate', { expression: 'birdmanPageMarker' });
  const awaited = await session.send('Runtime.evaluate', { expression: 'Promise.resolve(7)', awaitPromise: true });
  const structured = await session.send('Runtime.evaluate', {
    expression: '({ list: [1, 2], nested: { ok: true } })',
    returnByValue: true,
  });
  const thrown = await session.send('Runtime.evaluate', { expression: 'throw new Error("boom")' });

  await session.send('Page.enable');
  const loaded = new Promise((resolve) => session.on('Page.loadEventFired', (params, sessionId) => resolve(sessionId)));
  await session.send('Page.reload');
  const loadEventSessionId = await loaded;
  const screenshotLength = (await session.send('Page.captureScreenshot', { format: 'png' })).data.length;
  const targets = await birdman.targets();

  return JSON.stringify({
    product,
    title,
    strictTitle: strict.title,
    strictPageHasContentScriptGlobals: strictWorld.result.value === 'object',
    pageWorldValue: pageWorld.result.value,
    awaitedValue: awaited.result.value,
    structuredValue: structured.result.value,
    thrownDescription: thrown.exceptionDetails?.exception?.description,
    targetId,
    sessionId: session.sessionId,
    loadEventSessionId,
    screenshotLength,
    orchestratorListed: targets.some((target) => target.url.startsWith(`${origin}/demo/`)),
    targetAttached: targets.find((target) => target.targetId === targetId)?.attached,
    unknownMethodCode: await codeOf(birdman.send('Browser.close')),
    unknownSessionCode: await codeOf(birdman.send('Runtime.evaluate', { expression: '1' }, 'birdman-tab-999999')),
    domDocumentCode: await codeOf(session.send('DOM.getDocument')),
    sawTargetCreated: seen.includes('Target.targetCreated'),
    sawAttachedToTarget: seen.includes('Target.attachedToTarget'),
  });
}

export async function secondOrchestration(first) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  window.probeStates = [];
  birdman.onStateChange((kind) => window.probeStates.push(kind));
  const destroyed = new Promise((resolve) => birdman.on('Target.targetDestroyed', (params) => resolve(params.targetId)));
  const survivingSession = birdman.session(first.sessionId);
  const { result } = await survivingSession.send('Runtime.evaluate', { expression: '6 * 7' });
  const reattached = await birdman.attach(first.targetId);
  await birdman.send('Target.setDiscoverTargets', { discover: true });
  const disposable = await birdman.open('about:blank', { background: true });
  await birdman.close(disposable);
  return JSON.stringify({
    survivingSessionValue: result.value,
    reattachedSessionId: reattached.sessionId,
    destroyedMatches: (await destroyed) === disposable,
  });
}

export function sharedChecks(check, origin, first, second) {
  check('Runtime.evaluate reads the controlled tab', first.title === 'birdman target', first.title);
  check('Runtime.evaluate works under a strict page CSP', first.strictTitle === 'birdman strict', first.strictTitle);
  check('Runtime.evaluate sees page globals', first.pageWorldValue === 'page world', first.pageWorldValue);
  check('awaitPromise resolves the value', first.awaitedValue === 7, first.awaitedValue);
  check('objects return by value', first.structuredValue?.nested?.ok === true, first.structuredValue);
  check('a thrown error fills exceptionDetails', /boom/.test(first.thrownDescription), first.thrownDescription);
  check('session events carry the tab session id', first.loadEventSessionId === first.sessionId, first.loadEventSessionId);
  check('Page.captureScreenshot returns data', first.screenshotLength > 1000, first.screenshotLength);
  check('orchestrator tab is not a target', first.orchestratorListed === false, first.orchestratorListed);
  check('attached flag is reported', first.targetAttached === true, first.targetAttached);
  check('unknown browser method is -32601', first.unknownMethodCode === -32601, first.unknownMethodCode);
  check('unknown session is -32001', first.unknownSessionCode === -32001, first.unknownSessionCode);
  check('Target.targetCreated emitted', first.sawTargetCreated, first.sawTargetCreated);
  check('Target.attachedToTarget emitted', first.sawAttachedToTarget, first.sawAttachedToTarget);
  check('session survives an orchestrator reload', second.survivingSessionValue === 42, second.survivingSessionValue);
  check('reattach returns the same session', second.reattachedSessionId === first.sessionId, second.reattachedSessionId);
  check('Target.targetDestroyed names the closed tab', second.destroyedMatches, second.destroyedMatches);
}
