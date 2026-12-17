import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { httpHandler } from '../http.mjs';
import { config, firebaseConfig } from '../config.mjs';
import { MAX_BODY, sha256, TimeError } from '../policy.mjs';

const owner = sha256('fake-subject');
const valid = { authorization: 'Bearer synthetic.test.fixture', 'content-type': 'application/json; charset=utf-8' };

function fixture(run) {
  const handler = httpHandler({ verify: async () => owner, service: { run } });
  return async ({ path = 'account', method = 'POST', body = '{}', headers = {}, rawBody } = {}) => {
    const req = Readable.from([Buffer.from(body)]);
    req.rawBody = rawBody;
    Object.assign(req, { method, url: '/v1/time/' + path, headers: { ...valid, ...headers } });
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
      end(value) { this.body = JSON.parse(value); },
    };
    await handler(req, res);
    return res;
  };
}

test('Functions uses the original bytes even after parsing and enforces the body limit', async () => {
  const send = fixture(async (_user, _action, body) => body);
  const rawBody = Buffer.from('{"jobId":"example"}');
  const response = await send({ body: '', rawBody });
  assert.deepEqual(response.body, { jobId: 'example' });
  assert.equal((await send({ rawBody: Buffer.alloc(MAX_BODY + 1) })).status, 413);
  assert.equal((await send({ rawBody: Buffer.from([0xff]) })).status, 400);
});

test('HTTP rejects unauthenticated, malformed, unauthorised, and oversized messages before service', async () => {
  let invoked = 0;
  const send = fixture(async () => { invoked++; });
  for (const [options, status] of [
    [{ headers: { authorization: '' } }, 401], [{ path: 'adjust' }, 404], [{ path: 'account?user=another' }, 404],
    [{ method: 'GET' }, 404], [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ body: '[' }, 400], [{ body: 'null' }, 400], [{ headers: { 'content-length': String(MAX_BODY + 1) } }, 413],
    [{ path: 'chunk', body: 'a'.repeat(MAX_BODY + 1) }, 413],
  ]) {
    const response = await send(options);
    assert.equal(response.status, status);
    assert.deepEqual(Object.keys(response.body), ['error']);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(invoked, 0);
});

test('native errors are private and domain codes are preserved', async () => {
  const send = fixture(async (account, action) => {
    if (action === 'purchase') throw new Error('private');
    if (action === 'start') throw new TimeError('INSUFFICIENT_MINUTES', 402);
    return { accountId: account };
  });
  assert.deepEqual((await send()).body, { accountId: owner });
  assert.deepEqual((await send({ path: 'purchase' })).body, { error: 'UNAVAILABLE' });
  assert.deepEqual((await send({ path: 'start' })).body, { error: 'INSUFFICIENT_MINUTES' });
});

test('the Firebase internal deployment accepts only the dedicated test project and no file database', () => {
  const env = { SUBTITLE_TIME_ENABLED: 'true', SUBTITLE_TIME_ALLOW_TEST: 'true',
    SUBTITLE_TIME_PROJECT: 'hebi-subtitle-line', SW_TIME_CLIENT_ID: '28993638454-demo.apps.googleusercontent.com',
    SUBTITLE_TIME_DATA_KEY: Buffer.alloc(32, 9).toString('base64') + '\r\n',
    SUBTITLE_TIME_DAILY_MINUTES: '360', SUBTITLE_TIME_ACCOUNT_MINUTES: '180' };
  assert.equal(firebaseConfig(env).key.length, 32);
  for (const override of [{ SUBTITLE_TIME_ALLOW_TEST: 'false' }, { SUBTITLE_TIME_DB: '/data/file' },
    { SUBTITLE_TIME_PROJECT: 'other' }, { SW_TIME_CLIENT_ID: '1234-wrong.apps.googleusercontent.com' },
    { SUBTITLE_TIME_DATA_KEY: '' }]) assert.throws(() => firebaseConfig({ ...env, ...override }));
});

test('no implicit enablement, volatile database, missing audience, operator key or budget', () => {
  const env = { SUBTITLE_TIME_ENABLED: 'true', SUBTITLE_TIME_DB: '/data/time.sqlite',
    SW_TIME_CLIENT_ID: '123456-test.apps.googleusercontent.com', SUBTITLE_TIME_OPENAI_KEY: 'fixture',
    SUBTITLE_TIME_DATA_KEY: Buffer.alloc(32, 7).toString('base64'),
    SUBTITLE_TIME_DAILY_MINUTES: '5000', SUBTITLE_TIME_ACCOUNT_MINUTES: '720' };
  assert.equal(config(env).allowTest, false);
  assert.equal(config({ ...env, SUBTITLE_TIME_ALLOW_TEST: 'true' }).allowTest, true);
  assert.throws(() => config({ ...env, SUBTITLE_TIME_ALLOW_TEST: 'ture' }));
  for (const key of Object.keys(env)) assert.throws(() => config({ ...env, [key]: '' }));
  assert.throws(() => config({ ...env, SUBTITLE_TIME_DB: ':memory:' }));
  assert.throws(() => config({ ...env, SUBTITLE_TIME_DATA_KEY: 'fixture' }));
});
