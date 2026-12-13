export async function eventOrchestration(origin) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const seen = [];
  birdman.onAny((message) => seen.push(message));
  const until = async (predicate) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const found = seen.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  };
  await birdman.send('Target.setDiscoverTargets', { discover: false });
  const targetId = await birdman.open(`${origin}/probe/target.html`, { background: true });
  const session = await birdman.attach(targetId);
  await until((message) => message.method === 'Target.attachedToTarget' && message.params.targetInfo.targetId === targetId);
  for (let attempt = 0; attempt < 150 && (await session.evaluate('document.readyState')) !== 'complete'; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  await session.evaluate('document.title = "events title"; true');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const titleAfterWait = (await birdman.targets()).find((target) => target.targetId === targetId)?.title;
  const titled = await until((message) => message.method === 'Target.targetInfoChanged' && message.params.targetInfo.targetId === targetId && message.params.targetInfo.title === 'events title');
  await session.send('Page.navigate', { url: `${origin}/probe/form.html` });
  const loaded = await until((message) => message.method === 'Page.loadEventFired' && message.sessionId === session.sessionId);
  const navigated = await until((message) => message.method === 'Page.frameNavigated' && message.sessionId === session.sessionId && message.params.frame.url.endsWith('/probe/form.html'));
  const doomedId = await birdman.open(`${origin}/probe/target.html?doomed`, { background: true });
  await birdman.attach(doomedId);
  await birdman.close(doomedId);
  const destroyed = await until((message) => message.method === 'Target.targetDestroyed' && message.params.targetId === doomedId);
  const listed = (await birdman.targets()).find((target) => target.targetId === targetId);
  return JSON.stringify({ titled: Boolean(titled), loaded: Boolean(loaded), navigated: Boolean(navigated), destroyed: Boolean(destroyed), titleAfterWait, listedTitle: listed?.title, infoChanged: seen.filter((message) => message.method === 'Target.targetInfoChanged').map((message) => message.params.targetInfo.title) });
}

export function eventChecks(check, events) {
  check('a background tab title change reaches the orchestrator without discovery', events.titled === true, events);
  check('page load events reach the orchestrator for an attached tab without Page.enable', events.loaded === true, events.loaded);
  check('frame navigation reaches the orchestrator for an attached tab', events.navigated === true, events.navigated);
  check('closing an attached tab sends targetDestroyed without discovery', events.destroyed === true, events.destroyed);
}
