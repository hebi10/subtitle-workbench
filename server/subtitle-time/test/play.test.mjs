import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../ledger.mjs';
import { sha256 } from '../policy.mjs';
import { Billing, googleAccount, googlePlay } from '../play.mjs';

const owner = sha256('12345');
const other = sha256('67890');
const request = { productId: 'subtitle_minutes_040', purchaseToken: 'purchase-token-fixture' };
const notConsumed = 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';
const consumed = 'CONSUMPTION_STATE_CONSUMED';

function receipt() {
  return {
    purchaseStateContext: { purchaseState: 'PURCHASED' },
    obfuscatedExternalAccountId: owner,
    productLineItem: [{ productId: request.productId, productOfferDetails: {
      quantity: 1, refundableQuantity: 1, consumptionState: notConsumed,
    } }],
  };
}

function fixture(t, options) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 1800000000000;
  const ledger = new Ledger(db, Buffer.alloc(32, 7), () => now);
  const play = {
    purchase: receipt(), calls: 0,
    read: async () => play.purchase,
    consume: async () => { play.calls++; },
    voided: async () => ({}),
  };
  return { db, ledger, play, billing: new Billing(ledger, play, options), tick: ms => { now += ms; } };
}

test('requires a valid Google ID token with matching client and hashes only the verified subject', async () => {
  const payload = { sub: '12345', aud: 'web', iss: 'https://accounts.google.com', exp: Math.floor(Date.now()/1000) + 120 };
  const google = {
    verifyIdToken: async options => {
      assert.equal(options.audience, 'web');
      assert.equal(options.idToken, 'synthetic');
      return { getPayload: () => payload };
    },
  };
  const account = googleAccount(google, 'web');
  assert.equal(await account('synthetic'), owner);
  for (const item of [{ aud: 'other' }, { exp: 0 }, { iss: 'other' }, { sub: '' }]) {
    const saved = { ...payload };
    Object.assign(payload, item);
    await assert.rejects(account('synthetic'), { code: 'AUTH_REQUIRED' });
    Object.assign(payload, saved);
  }
});

test('Google adapter only addresses the package-specific product API and fixed list endpoint', async () => {
  const requests = [];
  const play = googlePlay({ request: async options => { requests.push(options); return { data: receipt() }; } });
  await play.read(request.purchaseToken);
  await play.consume(request.productId, request.purchaseToken);
  await play.voided(1000, 4000, 'page');
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.haebi.subtitle/purchases/';
  assert.equal(requests[0].url, base + 'productsv2/tokens/purchase-token-fixture');
  assert.equal(requests[1].url, base + 'products/subtitle_minutes_040/tokens/purchase-token-fixture:consume');
  assert.equal(requests[1].method, 'POST');
  assert.equal(new URL(requests[2].url).searchParams.get('token'), 'page');
});

test('private reconciliation diagnostics distinguish IAM, Play and empty responses without upstream data', async () => {
  const denied = url => ({ request: async () => {
    throw Object.assign(new Error('private message'), {
      response: { status: 403, config: { url }, data: { error: { errors: [{ reason: 'permissionDenied' }] } } },
    });
  } });
  for (const [client, source, status] of [
    [denied('https://iamcredentials.googleapis.com/v1/secret'), 'identity', 403],
    [denied('https://androidpublisher.googleapis.com/app/secret'), 'publisher', 403],
    [{ request: async () => ({ status: 200, data: '' }) }, 'empty', 200],
  ]) {
    await assert.rejects(googlePlay(client).voided(1000, 2000), error => {
      assert.equal(error.code, 'UNAVAILABLE');
      assert.equal(error.diagnostic.source, source);
      assert.equal(error.diagnostic.status, status);
      assert.doesNotMatch(JSON.stringify(error), /secret|private|https:/);
      return true;
    });
  }
});

test('only a verified single, matching, paid, unconsumed purchase grants new credit', async t => {
  const { billing, ledger, play } = fixture(t);
  for (const [mutate, code] of [
    [p => { p.purchaseStateContext.purchaseState = 'PENDING'; }, 'PENDING'],
    [p => { p.purchaseStateContext.purchaseState = 'CANCELLED'; }, 'REVOKED'],
    [p => { p.obfuscatedExternalAccountId = other; }, 'ACCOUNT_MISMATCH'],
    [p => { p.productLineItem[0].productId = 'subtitle_minutes_050'; }, 'PRODUCT_MISMATCH'],
    [p => { p.productLineItem[0].productOfferDetails.quantity = 2; }, 'PRODUCT_MISMATCH'],
    [p => { p.productLineItem[0].productOfferDetails.consumptionState = consumed; }, 'CONFLICT'],
    [p => { p.testPurchaseContext = {}; }, 'PRODUCT_MISMATCH'],
    [p => { p.productLineItem[0].productOfferDetails.refundableQuantity = 0; }, 'REVOKED'],
  ]) {
    play.purchase = receipt();
    mutate(play.purchase);
    await assert.rejects(billing.purchase(owner, request), { code });
  }
  assert.equal(play.calls, 0);
  assert.equal(ledger.account(owner).availableMinutes, 0);
});

test('test ledgers accept explicit test cards only, and live ledgers reject them', async t => {
  const { ledger, billing: sandbox, play } = fixture(t, { allowTest: true });
  const live = fixture(t);
  await assert.rejects(sandbox.purchase(owner, request), { code: 'PRODUCT_MISMATCH' });
  play.purchase.testPurchaseContext = { fopType: 'FOP_TYPE_UNSPECIFIED' };
  await assert.rejects(sandbox.purchase(owner, request), { code: 'PRODUCT_MISMATCH' });
  play.purchase.testPurchaseContext = { fopType: 'TEST' };
  live.play.purchase = play.purchase;
  await assert.rejects(live.billing.purchase(owner, request), { code: 'PRODUCT_MISMATCH' });
  assert.equal(live.play.calls, 0);
  assert.equal(play.calls, 0);
  assert.equal(ledger.account(owner).availableMinutes, 0);
  assert.equal((await sandbox.purchase(owner, request)).availableMinutes, 40);
  assert.equal(play.calls, 1);
});

test('reopening the same ledger cannot move credits between test and live modes', t => {
  for (const allowTest of [true, false]) {
    const { ledger, play } = fixture(t, { allowTest });
    assert.doesNotThrow(() => new Billing(ledger, play, { allowTest }));
    assert.throws(() => new Billing(ledger, play, { allowTest: !allowTest }), { code: 'UNAVAILABLE' });
  }
});

test('a future or malformed refund cursor blocks sales and cannot be silently reset', async t => {
  const { billing, ledger, tick } = fixture(t);
  await billing.reconcile();
  tick(-1);
  assert.equal(await billing.ready(), false);
  await assert.rejects(billing.reconcile(), { code: 'UNAVAILABLE' });
  tick(1);
  assert.equal(await billing.ready(), true);
  ledger.setMeta('voidCursor', 'invalid');
  assert.equal(await billing.ready(), false);
  await assert.rejects(billing.reconcile(), { code: 'UNAVAILABLE' });
  assert.equal(ledger.meta('voidCursor'), 'invalid');
});

test('writes credit before consumption, concurrent duplicate claims stay idempotent', async t => {
  const { ledger, billing, play, db } = fixture(t);
  let prior;
  play.consume = async () => { prior = ledger.account(owner).availableMinutes; play.calls++; };
  await Promise.all([billing.purchase(owner, request), billing.purchase(owner, request)]);
  assert.equal(prior, 40);
  assert.equal(play.calls, 1);
  assert.equal(db.prepare('SELECT token FROM purchases').get().token, null);
  assert.equal((await billing.purchase(owner, request)).availableMinutes, 40);
  await assert.rejects(billing.purchase(other, request), { code: 'ACCOUNT_MISMATCH' });
  assert.equal(ledger.account(owner).history.length, 1);
});

test('a failed page cannot advance the cursor or allow stale sales indefinitely', async t => {
  const { billing, play, ledger, tick } = fixture(t);
  assert.equal(await billing.ready(), false);
  await billing.reconcile();
  assert.equal(await billing.ready(), true);
  const before = ledger.meta('voidCursor');
  tick(3_600_001);
  play.voided = async () => ({ tokenPagination: { nextPageToken: 'same' } });
  await assert.rejects(billing.reconcile(), { code: 'UNAVAILABLE' });
  assert.equal(ledger.meta('voidCursor'), before);
  assert.equal(await billing.ready(), false);
  tick(30 * 86_400_000);
  play.voided = async () => ({});
  await assert.rejects(billing.reconcile(), { code: 'UNAVAILABLE' });
});

test('lost consume reply retries from durable receipt and paginated voids revoke only once', async t => {
  const { ledger, billing, play, db, tick } = fixture(t);
  play.consume = async () => { throw new Error('temporary'); };
  assert.equal((await billing.purchase(owner, request)).availableMinutes, 40);
  assert.ok(db.prepare('SELECT token FROM purchases').get().token);
  play.purchase.productLineItem[0].productOfferDetails.consumptionState = consumed;
  tick(60_001);
  await billing.reconcile();
  assert.equal(db.prepare('SELECT token FROM purchases').get().token, null);
  play.voided = async (_start, _end, page) => page ? { voidedPurchases: [{ purchaseToken: request.purchaseToken }] }
    : { tokenPagination: { nextPageToken: 'more' } };
  tick(60_001);
  await billing.reconcile();
  await billing.reconcile();
  assert.equal(ledger.account(owner).availableMinutes, 0);
  assert.equal(ledger.account(owner).history.length, 2);
  await assert.rejects(billing.purchase(owner, request), { code: 'REVOKED' });
});
