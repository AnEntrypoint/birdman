export async function requestOrchestration(origin) {
  const { connect, TIMED_OUT } = await import('/client/birdman.js');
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

  const resolveAfter = (ms, value) => ({ expression: `new Promise((resolve) => setTimeout(() => resolve(${value}), ${ms}))`, awaitPromise: true, returnByValue: true });
  const outcomeOf = (promise) => promise.then(({ result: { value } }) => ({ value }), (error) => ({ code: error.code, message: error.message }));
  const unbounded = await outcomeOf(session.send('Runtime.evaluate', resolveAfter(1500, 3)));
  const invalidOption = await connect({ requestTimeoutMs: -1 }).then(() => null, (error) => error.name);
  const bounded = await connect({ requestTimeoutMs: 300 });
  const boundedSession = bounded.session(session.sessionId);
  const leaked = [];
  bounded.transport().onmessage = (text) => {
    const message = JSON.parse(text);
    if (message.id !== undefined) leaked.push(message.id);
  };
  const started = performance.now();
  const never = await outcomeOf(boundedSession.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }));
  const waited = Math.round(performance.now() - started);
  const late = await outcomeOf(boundedSession.send('Runtime.evaluate', resolveAfter(800, 5)));
  const lifted = await outcomeOf(boundedSession.send('Runtime.evaluate', resolveAfter(800, 7), { timeoutMs: Infinity }));
  const perCall = await outcomeOf(session.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }, { timeoutMs: 200 }));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const afterTimeout = await outcomeOf(boundedSession.send('Runtime.evaluate', { expression: '6 * 7', returnByValue: true }));
  bounded.dispose();
  await birdman.close(targetId);
  return JSON.stringify({
    browserCodes,
    sessionCodes,
    sessionIdCode,
    inheritedCode,
    stillUsable: result.value === '?requests',
    timedOutCode: TIMED_OUT,
    unbounded,
    invalidOption,
    never,
    waited,
    late,
    lifted,
    perCall,
    afterTimeout,
    leaked,
  });
}

export function requestChecks(check, requests) {
  const allInvalidParams = (codes) => Object.values(codes).every((code) => code === -32602);
  check('wrong-typed params to a browser method answer -32602', allInvalidParams(requests.browserCodes), requests.browserCodes);
  check('wrong-typed params to a session method answer -32602', allInvalidParams(requests.sessionCodes), requests.sessionCodes);
  check('a sessionId that is not a string answers -32600', requests.sessionIdCode === -32600, requests.sessionIdCode);
  check('an inherited property name is not a method', requests.inheritedCode === -32601, requests.inheritedCode);
  check('the link answers after malformed requests', requests.stillUsable, requests);
  check('with no request timeout a 1.5 s awaitPromise evaluation resolves', requests.unbounded.value === 3, requests.unbounded);
  check('an invalid requestTimeoutMs fails connect with a RangeError', requests.invalidOption === 'RangeError', requests.invalidOption);
  check(
    'a request with no answer rejects with TIMED_OUT once requestTimeoutMs passes',
    requests.never.code === requests.timedOutCode && requests.waited >= 300 && requests.waited < 3000,
    { never: requests.never, waited: requests.waited },
  );
  check('a slower answer rejects with TIMED_OUT and its late reply is dropped', requests.late.code === requests.timedOutCode && requests.leaked.length === 0, { late: requests.late, leaked: requests.leaked });
  check('timeoutMs: Infinity lifts the client limit for one call', requests.lifted.value === 7, requests.lifted);
  check('a per-call timeoutMs bounds a client with no limit', requests.perCall.code === requests.timedOutCode, requests.perCall);
  check('the client answers after a timeout', requests.afterTimeout.value === 42, requests.afterTimeout);
}
