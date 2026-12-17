import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Firestore } from 'firebase-admin/firestore';
import { FirestoreLedger } from '../firestore-ledger.mjs';
import { Billing } from '../play.mjs';
import { Workbench } from '../service.mjs';
import { sha256 } from '../policy.mjs';

// Do not use an application credential, project identifier or external AI request.
const projectId = 'demo-subtitle-time';
const host = process.env.FIRESTORE_EMULATOR_HOST;
assert.match(host ?? '', /^127\.0\.0\.1:\d+$/);
const endpoint = 'http://' + host + '/v1/projects/' + projectId + '/databases/(default)/documents/';

test('rules prevent client reads and writes while two trusted workers share a single balance', async t => {
  const db = new Firestore({ projectId });
  t.after(() => db.terminate());
  const now = Date.now();
  let elapsed = 0;
  const key = randomBytes(32);
  const [one, two] = await Promise.all([0, 1].map(() =>
    new FirestoreLedger(db, key, () => now + elapsed).initialize(true)));
  assert.equal((await fetch(endpoint + 'subtitleTime/v1')).status, 403);
  assert.equal((await fetch(endpoint + 'subtitleTime/v1/accounts/fake', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"fields":{}}',
  })).status, 403);
  const owner = sha256('emulator-user');
  const purchase = { productId: 'subtitle_minutes_030', purchaseToken: 'fixture-' + randomUUID() };
  let revoked = false;
  const play = {
    async read() {
      return { obfuscatedExternalAccountId: owner, testPurchaseContext: { fopType: 'TEST' },
        purchaseStateContext: { purchaseState: 'PURCHASED' },
        productLineItem: [{ productId: purchase.productId, productOfferDetails: {
          quantity: 1, consumptionState: 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED' } }] };
    },
    async voided() { return { voidedPurchases: revoked ? [{ purchaseToken: purchase.purchaseToken }] : [] }; },
    async consume() {},
  };
  const make = ledger => new Billing(ledger, play, { allowTest: true });
  const billing = make(one);
  assert.throws(() => new Billing(two, play), { code: 'UNAVAILABLE' });
  await billing.reconcile();
  assert.ok(await billing.ready());
  await Promise.all([billing.purchase(owner, purchase), make(two).purchase(owner, purchase)]);
  assert.equal((await two.account(owner)).availableMinutes, 30);

  const jobId = randomUUID();
  const file = { jobId, fingerprint: sha256('audio'), kind: 'file', durationMs: 30_000,
    minutes: 1, sourceLanguage: 'auto', targetLanguage: 'ko' };
  const cues = [{ start: 0, end: 1, original: 'x'.repeat(700_000), translated: '테스트' }];
  const service = new Workbench({ ledger: one, billing, dailyMinutes: 10, ai: { file: async () => cues } });
  await service.run(owner, 'start', file);
  const audio = Buffer.from('mock').toString('base64');
  await service.run(owner, 'chunk', { jobId, index: 0, audio });
  assert.deepEqual(await two.result(owner, jobId, 0), { cues });
  assert.equal((await two.account(owner)).availableMinutes, 29);
  await service.run(owner, 'start', { ...file, jobId: randomUUID() });
  revoked = true;
  await billing.reconcile();
  assert.equal((await two.account(owner)).refundOffsetMinutes, 1);
  elapsed += 25 * 60 * 60_000;
  await two.sweep();
  await assert.rejects(one.result(owner, jobId, 0), { code: 'EXPIRED' });
  assert.equal((await one.jobRef(owner, jobId).collection('parts').get()).size, 0);
});
