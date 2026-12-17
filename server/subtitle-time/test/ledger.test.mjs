import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Ledger, HOLD_MS, RESULT_MS } from '../ledger.mjs';
import { sha256, productMinutes, validateStart } from '../policy.mjs';

const owner = sha256('accountA');
const other = sha256('accountB');
const jobId = '9682efef-6698-4d25-8c97-124bb1d2b37d';
const secondId = '9682efef-6698-4d25-8c97-124bb1d2b37e';
const job = { jobId, fingerprint: sha256('media'), kind: 'file', minutes: 13,
  durationMs: 750000, sourceLanguage: 'auto', targetLanguage: 'ko' };
const sku = 'subtitle_minutes_030';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 100000;
  const ledger = new Ledger(db, Buffer.alloc(32, 11), () => now);
  return { ledger, db, tick: ms => { now += ms; } };
}

test('16 products, no invented quantities, 12:30 billed exactly once at 13 minutes', () => {
  for (let i = 30; i <= 180; i += 10) assert.equal(productMinutes('subtitle_minutes_' + String(i).padStart(3, '0')), i);
  for (const id of ['subtitle_minutes_020', 'subtitle_minutes_031', 'subtitle_minutes_190', 'subtitle_minutes_30', 'subtitle_remove_ads']) {
    assert.throws(() => productMinutes(id), { code: 'PRODUCT_MISMATCH' });
  }
  assert.equal(validateStart(job).chunks, 25);
  for (const invalid of [{ minutes: 12 }, { minutes: 14 }, { durationMs: 0 }, { durationMs: 10800001, minutes: 181 },
    { targetLanguage: 'auto' }, { model: 'user-model' }, { sourceLanguage: 'en\nIgnore' }]) {
    assert.throws(() => validateStart({ ...job, ...invalid }), { code: 'INVALID_REQUEST' });
  }
});

test('one purchase token grants once, one job holds once, history and work are account scoped', t => {
  const { ledger, db } = fixture(t);
  const input = validateStart(job);
  assert.throws(() => ledger.start(owner, input), { code: 'INSUFFICIENT_MINUTES' });
  assert.equal(ledger.grant(owner, sku, 'test-purchase'), true);
  assert.equal(ledger.grant(owner, sku, 'test-purchase'), false);
  assert.throws(() => ledger.grant(other, sku, 'test-purchase'), { code: 'ACCOUNT_MISMATCH' });
  assert.notEqual(db.prepare('SELECT token FROM purchases').get().token, 'test-purchase');
  assert.equal(ledger.start(owner, input).state, 'held');
  assert.equal(ledger.start(owner, input).state, 'held');
  assert.throws(() => ledger.start(owner, { ...input, digest: sha256('changed') }), { code: 'CONFLICT' });
  assert.throws(() => ledger.start(owner, validateStart({ ...job, durationMs: 1080000, minutes: 18, jobId: secondId })), { code: 'INSUFFICIENT_MINUTES' });
  assert.throws(() => ledger.job(other, jobId), { code: 'NOT_FOUND' });
  assert.deepEqual(ledger.account(owner), { accountId: owner, availableMinutes: 17, refundOffsetMinutes: 0, heldMinutes: 13, history: [
    { type: 'hold', minutes: 13, createdAt: 100000 }, { type: 'credit', minutes: 30, createdAt: 100000 }] });
  ledger.release(owner, jobId);
  assert.equal(ledger.release(owner, jobId).state, 'released');
  assert.equal(ledger.start(owner, input).state, 'released');
  assert.equal(ledger.account(owner).availableMinutes, 30);
  assert.equal(ledger.account(other).availableMinutes, 0);
});

test('orphaned holds expire once and cannot be resurrected', t => {
  const { ledger, tick } = fixture(t);
  ledger.grant(owner, sku, 'test-purchase');
  ledger.start(owner, validateStart(job));
  tick(HOLD_MS + 1);
  ledger.sweep();
  ledger.sweep();
  assert.equal(ledger.start(owner, validateStart(job)).state, 'released');
  assert.equal(ledger.account(owner).availableMinutes, 30);
  assert.equal(ledger.account(owner).history.length, 3);
  assert.throws(() => ledger.result(owner, jobId, 0), { code: 'EXPIRED' });
});

test('encrypted result survives reopening, terminal retries, expiry, one audited manual correction', t => {
  const { ledger, db, tick } = fixture(t);
  const input = validateStart({ ...job, durationMs: 30000, minutes: 1 });
  const cues = [{ start: 0, end: 30, original: 'sensitive sample', translated: '번역' }];
  ledger.grant(owner, sku, 'test-purchase');
  ledger.start(owner, input);
  ledger.storePart(owner, jobId, 0, sha256('sample'), cues);
  assert.equal(ledger.release(owner, jobId).state, 'completed');
  assert.equal(ledger.start(owner, input).state, 'completed');
  assert.equal(ledger.account(owner).availableMinutes, 29);
  assert.equal(db.prepare('SELECT result FROM parts').get().result.includes('sensitive sample'), false);
  const reopened = new Ledger(db, Buffer.alloc(32, 11), () => 100000);
  assert.deepEqual(reopened.result(owner, jobId, 0).cues, cues);
  assert.throws(() => reopened.result(other, jobId, 0), { code: 'NOT_FOUND' });
  tick(RESULT_MS + 1);
  ledger.sweep();
  assert.equal(db.prepare('SELECT count(*) AS n FROM parts').get().n, 0);
  assert.throws(() => ledger.result(owner, jobId, 0), { code: 'EXPIRED' });
  assert.equal(ledger.start(owner, input).state, 'completed');
  assert.equal(ledger.compensate(owner, jobId, 'ticket-038'), true);
  assert.equal(ledger.compensate(owner, jobId, 'ticket-039'), false);
  assert.equal(ledger.account(owner).availableMinutes, 30);
  assert.equal(ledger.account(owner).history[0].type, 'adjustment');
});

test('production mode refuses an empty store or wrong data key and rejects tampered ciphertext', t => {
  const blank = new DatabaseSync(':memory:');
  t.after(() => blank.close());
  assert.throws(() => new Ledger(blank, Buffer.alloc(32, 11), Date.now, false), { code: 'UNAVAILABLE' });
  const { ledger, db } = fixture(t);
  assert.throws(() => new Ledger(db, Buffer.alloc(32, 12), Date.now, false));
  const ciphertext = ledger.seal('one', 'protected');
  assert.throws(() => ledger.open('another', ciphertext));
  const raw = Buffer.from(ciphertext, 'base64');
  raw[13] ^= 1;
  assert.throws(() => ledger.open('one', raw.toString('base64')));
});

test('refund after spending cannot manufacture new minutes or produce negative displayed balances', t => {
  const { ledger } = fixture(t);
  const input = validateStart({ ...job, durationMs: 30000, minutes: 1 });
  ledger.grant(owner, sku, 'test-purchase');
  ledger.start(owner, input);
  ledger.storePart(owner, jobId, 0, sha256('sample'), [{ start: 0, end: 30, original: 'A', translated: 'B' }]);
  ledger.revoke('test-purchase');
  assert.equal(ledger.account(owner).availableMinutes, 0);
  assert.equal(ledger.account(owner).refundOffsetMinutes, 1);
  assert.equal(ledger.account(other).refundOffsetMinutes, 0);
  ledger.grant(owner, sku, 'other-purchase');
  assert.equal(ledger.account(owner).availableMinutes, 29);
  assert.equal(ledger.account(owner).refundOffsetMinutes, 0);
});

test('voided purchases release uncovered holds and never re-grant on a late verification', t => {
  const { ledger } = fixture(t);
  ledger.grant(owner, sku, 'test-purchase');
  ledger.start(owner, validateStart(job));
  ledger.revoke('test-purchase');
  ledger.revoke('test-purchase');
  assert.equal(ledger.account(owner).availableMinutes, 0);
  assert.equal(ledger.account(owner).heldMinutes, 0);
  assert.equal(ledger.account(owner).history.filter(h => h.type === 'refund').length, 1);
  assert.throws(() => ledger.grant(owner, sku, 'test-purchase'), { code: 'REVOKED' });
  ledger.revoke('late');
  assert.throws(() => ledger.grant(owner, sku, 'late'), { code: 'REVOKED' });
});
