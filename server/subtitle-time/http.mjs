import { check, MAX_BODY, TimeError } from './policy.mjs';

async function read(req) {
  const declared = req.headers['content-length'];
  check(declared == null || (/^\d+$/.test(declared) && Number(declared) <= MAX_BODY), 'INVALID_REQUEST', 413);
  const chunks = [];
  let length = 0;
  // The Functions Framework has already consumed the request stream.
  const source = Buffer.isBuffer(req.rawBody) ? [req.rawBody] : req.iterator({ destroyOnReturn: false });
  for await (const chunk of source) {
    length += chunk.length;
    check(length <= MAX_BODY, 'INVALID_REQUEST', 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    check(body && typeof body === 'object' && !Array.isArray(body));
    return body;
  } catch {
    throw new TimeError('INVALID_REQUEST');
  }
}

function send(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(status === 200 ? {} : { connection: 'close' }),
  }).end(JSON.stringify(value));
}

export function httpHandler({ verify, service }) {
  let inflight = 0;
  let window = 0;
  const requests = new Map();
  return async (req, res) => {
    if (inflight >= 24) return send(res, 429, { error: 'RATE_LIMITED' });
    inflight++;
    try {
      const action = /^\/v1\/time\/(account|purchase|start|chunk|result|cancel)$/.exec(req.url)?.[1];
      check(req.method === 'POST' && action, 'NOT_FOUND', 404);
      check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']) &&
        !req.headers['content-encoding'], 'INVALID_REQUEST', 415);
      const auth = req.headers.authorization;
      check(typeof auth === 'string' && auth.length <= 16_391 &&
        /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth), 'AUTH_REQUIRED', 401);
      const owner = await verify(auth.slice(7));
      const minute = Math.floor(Date.now() / 60_000);
      if (window !== minute) {
        window = minute;
        requests.clear();
      }
      const key = owner + action;
      const count = (requests.get(key) || 0) + 1;
      const limit = { purchase: 24, start: 90, account: 120, cancel: 60, chunk: 720, result: 1440 }[action];
      check(count <= limit && requests.size < 50_000, 'RATE_LIMITED', 429);
      requests.set(key, count);
      const body = await read(req);
      // A lost HTTP response must not roll back a completed job. The client
      // can query /start with just jobId or explicitly request /cancel.
      send(res, 200, await service.run(owner, action, body));
    } catch (error) {
      const known = error instanceof TimeError;
      send(res, known ? error.status : 503, { error: known ? error.code : 'UNAVAILABLE' });
    } finally {
      inflight--;
    }
  };
}
