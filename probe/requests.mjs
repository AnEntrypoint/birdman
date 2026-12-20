export async function requestOrchestration(origin) {
  const { connect } = await import('/client/birdman.js');
  const birdman = await connect();
  const codeOf = (promise) => promise.then(() => null, (error) => error.code);
  const targetId = await birdman.open(`${origin}/probe/target.html?requests`, { background: true });
  const session = await birdman.attach(targetId);
  const shapes = { null: null, array: [], string: 'x', number: 5 };
  const browserCodes = {};
  const sessionCodes = {};
  for (const [shape, params] of Object.entries(shapes)) {
    browserCodes[shape] = await codeOf(birdman.send('Target.createTarget', params));
    sessionCodes[shape] = await codeOf(birdman.send('Page.navigate', params, session.sessionId));
  }
  const sessionIdCode = await codeOf(birdman.send('Runtime.evaluate', { expression: '1' }, 5));
  const inheritedCode = await codeOf(birdman.send('constructor'));
  const { result } = await session.send('Runtime.evaluate', { expression: 'location.search' });
  await birdman.close(targetId);
  return JSON.stringify({ browserCodes, sessionCodes, sessionIdCode, inheritedCode, stillUsable: result.value === '?requests' });
}

export function requestChecks(check, requests) {
  const allInvalidParams = (codes) => Object.values(codes).every((code) => code === -32602);
  check('wrong-typed params to a browser method answer -32602', allInvalidParams(requests.browserCodes), requests.browserCodes);
  check('wrong-typed params to a session method answer -32602', allInvalidParams(requests.sessionCodes), requests.sessionCodes);
  check('a sessionId that is not a string answers -32600', requests.sessionIdCode === -32600, requests.sessionIdCode);
  check('an inherited property name is not a method', requests.inheritedCode === -32601, requests.inheritedCode);
  check('the link answers after malformed requests', requests.stillUsable, requests);
}
