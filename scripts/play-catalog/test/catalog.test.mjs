import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../catalog.mjs';

const root = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.haebi.subtitle/';
const prices = 'pricing:convertRegionPrices';
const batch = 'oneTimeProducts:batchUpdate';
const page = 'oneTimeProducts?pageSize=100';
const next = page + '&pageToken=a%2Bb%26c';

function fixture() {
  const play = {
    calls: [], products: [], version: '2026/12', token: 'fixture',
    async request(url, { method, headers, body, redirect, signal }) {
      assert.ok(url.startsWith(root));
      assert.equal(redirect, 'error');
      assert.equal(headers.Authorization, 'Bearer fixture');
      assert.ok(signal instanceof AbortSignal);
      const data = body && JSON.parse(body);
      const path = url.slice(root.length);
      play.calls.push({ method, path, data });
      if (method === 'GET' && path === page) return Response.json({ nextPageToken: 'a+b&c' });
      if (method === 'GET' && path === next) return Response.json({ oneTimeProducts: play.products });
      if (method === 'POST' && path === prices) {
        play.beforeWrite?.();
        return Response.json({ regionVersion: { version: play.version } });
      }
      assert.equal(method, 'POST');
      assert.equal(path, batch);
      const rows = data.requests.map(r => structuredClone(r.oneTimeProduct));
      for (const p of rows) p.purchaseOptions[0].state = 'DRAFT';
      play.products.push(...structuredClone(rows));
      play.afterWrite?.();
      return Response.json({ oneTimeProducts: rows });
    },
  };
  return play;
}

test('local preview matches the ledger, no implicit auth or activation', async () => {
  const play = fixture();
  const preview = await catalog([], play);
  assert.equal(preview.products.length, 16);
  preview.products.forEach(({ productId, minutes, won }, i) => {
    assert.equal(minutes, 30 + i * 10);
    assert.equal(productId, 'subtitle_minutes_' + String(minutes).padStart(3, '0'));
    assert.equal(won, 1500 + i * 500);
  });
  for (const args of [['activate'], ['create-drafts', 'extra'], ['check', 'create-drafts']]) {
    await assert.rejects(catalog(args, play), /USAGE/);
  }
  assert.equal(play.calls.length, 0);
});

test('only missing single-unit KRW buy options are submitted and read back as drafts', async () => {
  const play = fixture();
  const check = await catalog(['check'], play);
  assert.ok(check.products.every(p => p.state === 'MISSING'));
  assert.deepEqual(play.calls.map(c => c.path), [page, next]);
  play.calls.length = 0;
  const result = await catalog(['create-drafts'], play);
  assert.ok(result.products.every(p => p.state === 'DRAFT'));
  assert.deepEqual(play.calls.map(c => c.path), [page, next, prices, page, next, batch, page, next]);
  const { requests } = play.calls.find(c => c.path === batch).data;
  assert.equal(requests.length, 16);
  requests.forEach(({ oneTimeProduct: p, regionsVersion, allowMissing, updateMask }, i) => {
    assert.equal(p.packageName, 'com.haebi.subtitle');
    assert.equal(p.productId, check.products[i].productId);
    assert.equal(p.listings[0].languageCode, 'ko-KR');
    assert.deepEqual(regionsVersion, { version: play.version });
    assert.equal(allowMissing, true);
    assert.equal(updateMask, 'listings,purchaseOptions');
    assert.deepEqual(p.purchaseOptions, [{
      purchaseOptionId: 'buy', buyOption: { multiQuantityEnabled: false },
      regionalPricingAndAvailabilityConfigs: [{
        regionCode: 'KR', availability: 'AVAILABLE',
        price: { currencyCode: 'KRW', units: String(check.products[i].won), nanos: 0 },
      }],
    }]);
  });
  const existing = play.products[0].purchaseOptions[0];
  existing.state = 'ACTIVE';
  delete existing.buyOption.multiQuantityEnabled;
  delete existing.regionalPricingAndAvailabilityConfigs[0].price.nanos;
  play.calls.length = 0;
  await catalog(['create-drafts'], play);
  assert.deepEqual(play.calls.map(c => c.path), [page, next]);
  play.products.pop();
  await catalog(['create-drafts'], play);
  assert.deepEqual(play.calls.find(c => c.path === batch).data.requests.map(r => r.oneTimeProduct.productId),
    ['subtitle_minutes_180']);
  assert.equal(existing.state, 'ACTIVE');
});

test('any existing conflict, duplicate, changed inventory or absent region version blocks the entire write', async () => {
  const play = fixture();
  await catalog(['create-drafts'], play);
  const [base] = play.products;
  for (const change of [
    p => { p.listings[0].title = 'different'; },
    p => { p.purchaseOptions[0].buyOption.multiQuantityEnabled = true; },
    p => { p.purchaseOptions[0].newRegionsConfig = { availability: 'AVAILABLE' }; },
    p => { p.purchaseOptions[0].regionalPricingAndAvailabilityConfigs[0].price.units = '1000'; },
    p => { p.purchaseOptions[0].regionalPricingAndAvailabilityConfigs.push({ regionCode: 'US' }); },
    p => { p.purchaseOptions.push({ purchaseOptionId: 'other' }); },
    p => { play.products.push(p); },
    () => { play.beforeWrite = () => play.products.push(structuredClone(base)); },
    () => { play.version = ''; },
  ]) {
    play.products = [structuredClone(base)];
    play.calls.length = 0;
    play.beforeWrite = undefined;
    change(play.products[0]);
    await assert.rejects(catalog(['create-drafts'], play));
    assert.ok(play.calls.every(c => c.path !== batch));
  }
});

test('rejects repeated page tokens and never assumes a failed or incomplete write was successful', async () => {
  await assert.rejects(catalog(['check'], {
    token: 'fixture', request: async () => Response.json({ nextPageToken: 'repeat' }),
  }), /PAGE/);
  const play = fixture();
  play.afterWrite = () => { play.products[0].purchaseOptions[0].state = 'ACTIVE'; };
  await assert.rejects(catalog(['create-drafts'], play));
  assert.equal(play.calls.filter(c => c.path === batch).length, 1);
  assert.equal(play.calls.at(-1).path, next);
});

test('distinguish failed inventory from an empty JSON catalog, without exposing details or writing', async () => {
  for (const [response, code] of [
    [() => new Response(''), 'LIST_EMPTY_HTTP_200'],
    [() => new Response(null, { status: 204 }), 'LIST_EMPTY_HTTP_204'],
    [() => new Response('private'), 'LIST_NON_JSON_HTTP_200'],
    [() => { throw new Error('private', { cause: { code: 'ECONNRESET' } }); }, 'LIST_ECONNRESET'],
    [() => { throw new Error('private', { cause: { code: 'private' } }); }, 'LIST_PLAY_REQUEST_FAILED'],
  ]) {
    let calls = 0;
    const request = async () => { calls++; return response(); };
    await assert.rejects(catalog(['create-drafts'], { token: 'fixture', request }), { message: code });
    assert.equal(calls, 1);
  }
});

test('missing credentials, broken responses and authorization failures expose no server details', async () => {
  const play = fixture();
  play.token = '';
  await assert.rejects(catalog(['create-drafts'], play), /AUTH/);
  assert.equal(play.calls.length, 0);
  for (const request of [
    async () => { throw Error('fixture'); },
    async () => new Response('fixture', { status: 403 }),
    async () => new Response('fixture'),
    async () => Response.json({ error: 'fixture' }),
  ]) {
    await assert.rejects(catalog(['check'], { token: 'fixture', request }),
      e => !e.message.includes('fixture'));
  }
});
