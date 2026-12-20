export const PROTOCOL_VERSION = '1.3';
export const CHANNEL = 'birdman';
export const BRIDGE_URL = 'ws://127.0.0.1:19999/extension';
export const ERROR_SERVER = -32000;
export const ERROR_SESSION_NOT_FOUND = -32001;
export const ERROR_INVALID_REQUEST = -32600;
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INVALID_PARAMS = -32602;

export function protocolError(message, code = ERROR_SERVER) {
  return Object.assign(new Error(message), { code });
}

export function sessionNotFound() {
  return protocolError('Session with given id not found.', ERROR_SESSION_NOT_FOUND);
}

export function requestError({ method, params, sessionId }) {
  if (typeof method !== 'string') return { code: ERROR_INVALID_REQUEST, message: "Message must have a string 'method' property" };
  if (sessionId !== undefined && typeof sessionId !== 'string') {
    return { code: ERROR_INVALID_REQUEST, message: "Message must have a string 'sessionId' property" };
  }
  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    return { code: ERROR_INVALID_PARAMS, message: "Invalid parameters: 'params' must be an object" };
  }
  return null;
}

export function errorPayload(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.message === 'string') return { code: parsed.code ?? ERROR_SERVER, message: parsed.message };
  } catch {}
  return { code: error.code ?? ERROR_SERVER, message: String(error.message ?? error) };
}
