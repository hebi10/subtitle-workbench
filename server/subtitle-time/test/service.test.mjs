import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Ledger, HOLD_MS } from '../ledger.mjs';
import { sha256 } from '../policy.mjs';
import { Workbench } from '../service.mjs';
import { openAi } from '../ai.mjs';

const account = sha256('sample');
const jobId = '68c3ae82-f429-4a29-8156-4ee938a384be';
const file = { jobId, fingerprint: sha256('source'), kind: 'file', durationMs: 60000, minutes: 1,
  sourceLanguage: 'auto', targetLanguage: 'zh-TW' };
const text = { ...file, kind: 'text', durationMs: 1300, cues: [
  { start: 0.9, end: 1.3, original: 'Second' }, { start: 0, end: 1.1, original: 'First' },
] };
const first = { jobId, index: 0, audio: Buffer.from('first m4a sample').toString('base64') };
const last = { jobId, index: 1, audio: Buffer.from('next m4a sample').toString('base64') };

function fixture(t, { paid = true, dailyMinutes = 120 } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 1800000000000;
  const ledger = new Ledger(db, Buffer.alloc(32, 1), () => now);
  if (paid) ledger.grant(account, 'subtitle_minutes_030', 'test-payment');
  const ai = {
    files: 0, texts: 0,
    async file(job, index, audio) {
      this.files++;
      return [{ start: index * 30, end: index * 30 + 1, original: audio.toString(), translated: job.targetLanguage }];
    },
    async text(job, cues) {
      this.texts++;
      return cues.map(cue => ({ ...cue, translated: job.targetLanguage }));
    },
  };
  const billing = { ready: () => true };
  const service = new Workbench({ ledger, billing, ai, dailyMinutes });
  return { ledger, ai, billing, tick: ms => { now += ms; },
    call: (action, body, user = account) => service.run(user, action, body) };
}

test('zero minutes, tampered source and unknown action never call AI', async t => {
  const { ai, call } = fixture(t, { paid: false });
  for (const body of [file, text]) await assert.rejects(call('start', body), { code: 'INSUFFICIENT_MINUTES' });
  await assert.rejects(call('start', { ...text, durationMs: 1200 }), { code: 'INVALID_REQUEST' });
  await assert.rejects(call('start', { ...text, targetLanguage: 'zz' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(call('start', { ...file, apiKey: 'client' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(call('credit', { minutes: 500 }), { code: 'NOT_FOUND' });
  assert.equal(ai.files + ai.texts, 0);
});

test('ordered chunks only, duplicate byte checks, result locked until last part, no re-charge', async t => {
  const { call, ai } = fixture(t);
  await assert.rejects(call('start', { jobId }), { code: 'NOT_FOUND' });
  assert.deepEqual(await call('start', file), { state: 'held', nextIndex: 0 });
  await assert.rejects(call('chunk', last), { code: 'CONFLICT' });
  await assert.rejects(call('chunk', first, sha256('other')), { code: 'NOT_FOUND' });
  assert.deepEqual(await call('chunk', first), { state: 'held', nextIndex: 1 });
  await call('chunk', first);
  await assert.rejects(call('chunk', { ...first, audio: last.audio }), { code: 'CONFLICT' });
  assert.equal(ai.files, 1);
  await assert.rejects(call('result', { jobId, index: 0 }), { code: 'NOT_READY' });
  assert.deepEqual(await call('chunk', last), { state: 'completed', nextIndex: 2 });
  assert.deepEqual(await call('start', { jobId }), { state: 'completed', nextIndex: 2 });
  for (const input of [last, first]) assert.equal((await call('chunk', input)).state, 'completed');
  assert.equal((await call('result', { jobId, index: 1 })).cues[0].start, 30);
  assert.equal((await call('cancel', { jobId })).state, 'completed');
  assert.equal((await call('account', {})).availableMinutes, 29);
  assert.equal(ai.files, 2);
});

test('text uses the maximum timestamp and keeps array order even when cues overlap', async t => {
  const { call, ai } = fixture(t);
  const status = await call('start', text);
  assert.deepEqual(status, { state: 'completed', nextIndex: 1 });
  assert.deepEqual(await call('start', text), status);
  await assert.rejects(call('start', { ...text, targetLanguage: 'ja' }), { code: 'CONFLICT' });
  assert.equal(ai.texts, 1);
  const result = await call('result', { jobId, index: 0 });
  assert.deepEqual(result.cues, text.cues.map(cue => ({ ...cue, translated: 'zh-TW' })));
});

test('in-flight text request is shared, cancellation wins over a late provider reply', async t => {
  const { call, ai } = fixture(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  ai.text = async () => { ai.texts++; started.resolve(); return gate.promise; };
  const running = call('start', text);
  const duplicate = call('start', text);
  // A Firestore write must commit before a concurrent status read can see the job.
  await started.promise;
  assert.equal((await call('start', { jobId })).state, 'held');
  assert.equal((await call('cancel', { jobId })).state, 'released');
  gate.resolve([{ start: 0, end: 1, original: 'x', translated: 'translated' }]);
  await assert.rejects(running, { code: 'EXPIRED' });
  await assert.rejects(duplicate, { code: 'EXPIRED' });
  assert.equal(ai.texts, 1);
  assert.equal((await call('account', {})).availableMinutes, 30);
});

test('upstream failure, silent audio and expiry release exactly once, discard partial results', async t => {
  for (const mode of ['error', 'silent', 'expiry']) {
    const { ai, call, tick } = fixture(t);
    await call('start', file);
    if (mode === 'silent') ai.file = async () => [];
    await call('chunk', first);
    if (mode === 'error') ai.file = async () => { throw new Error('provider detail'); };
    if (mode === 'expiry') tick(HOLD_MS + 1);
    const code = { error: 'AI_FAILED', silent: 'NO_SPEECH', expiry: 'EXPIRED' }[mode];
    await assert.rejects(call('chunk', last), { code });
    assert.equal((await call('start', file)).state, 'released');
    await assert.rejects(call('result', { jobId, index: 0 }), { code: 'EXPIRED' });
    assert.equal((await call('account', {})).availableMinutes, 30);
  }
});

test('a rejected language releases time once and does not retry in auto mode', async t => {
  const { call, ai } = fixture(t);
  let requests = 0;
  ai.file = openAi({
    key: 'fixture',
    normalize: async () => ({ audio: Buffer.alloc(44 + 30 * 32_000, 1) }),
    request: async () => {
      requests++;
      return Response.json({ error: { param: 'languages[0]', message: 'private upstream detail' } }, { status: 400 });
    },
  }).file;
  await call('start', { ...file, sourceLanguage: 'fil' });
  const input = { ...first, audio: Buffer.from('....ftypM4A ').toString('base64') };
  await assert.rejects(call('chunk', input), { code: 'UNSUPPORTED_LANGUAGE', message: 'UNSUPPORTED_LANGUAGE' });
  assert.equal((await call('cancel', { jobId })).state, 'released');
  assert.equal(requests, 1);
  const wallet = await call('account', {});
  assert.equal(wallet.availableMinutes, 30);
  assert.equal(wallet.heldMinutes, 0);
  assert.deepEqual(wallet.history.map(event => event.type), ['release', 'hold', 'credit']);
});

test('stale Play reconciliation blocks purchases and new work while permitting recovery and cancellation', async t => {
  const { call, billing } = fixture(t);
  await call('start', file);
  billing.ready = () => false;
  for (const action of ['purchase', 'start']) await assert.rejects(call(action, file), { code: 'UNAVAILABLE' });
  const wallet = await call('account', {});
  assert.equal(wallet.salesEnabled, false);
  assert.ok(wallet.heldMinutes > 0);
  assert.ok(wallet.history.some(entry => entry.type === 'hold'));
  assert.equal((await call('start', { jobId })).state, 'held');
  assert.equal((await call('cancel', { jobId })).state, 'released');
});

test('cancel-and-repeat does not bypass provider spend cap', async t => {
  const { call, ai } = fixture(t, { dailyMinutes: 1 });
  await call('start', file);
  await call('chunk', first);
  await call('cancel', { jobId });
  const next = { ...text, jobId: '68c3ae82-f429-4a29-8156-4ee938a384bf' };
  await assert.rejects(call('start', next), { code: 'RATE_LIMITED' });
  assert.equal(ai.texts, 0);
  assert.equal((await call('account', {})).availableMinutes, 30);
});
