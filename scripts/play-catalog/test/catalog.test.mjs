import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../catalog.mjs';

const root = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.haebi.subtitle/';
const prices = 'pricing:convertRegionPrices';
const batch = 'oneTimeProducts:batchUpdate';
const publish = 'oneTimeProducts/-/purchaseOptions:batchUpdateStates';
const page = 'oneTimeProducts?pageSize=100';
const next = page + '&pageToken=a%2Bb%26c';
const noContent = () => new Response(null, { status: 204 });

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
      if (play.noList && method === 'GET') {
        if (path === page) return noContent();
        assert.match(path, /^oneTimeProducts\/subtitle_minutes_\d{3}$/);
        const row = play.products.find(p => path === 'oneTimeProducts/' + p.productId);
        return row ? Response.json(row) : new Response(null, { status: 404 });
      }
      if (method === 'GET' && path === page) return Response.json({ nextPageToken: 'a+b&c' });
      if (method === 'GET' && path === next) return Response.json({ oneTimeProducts: play.products });
      if (method === 'POST' && path === prices) {
        play.beforeWrite?.();
        return Response.json({ regionVersion: { version: play.version } });
      }
      assert.equal(method, 'POST');
      if (path === publish) {
        for (const p of play.products) p.purchaseOptions[0].state = 'ACTIVE';
        play.afterWrite?.();
        return Response.json({ oneTimeProducts: play.products });
      }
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
    await assert.rejects(catalog(args, play), /INVALID_OPERATION/);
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
    [() => new Response(null, { status: 404 }), 'LIST_PLAY_HTTP_404'],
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

test('first-page 204 requires a GET for every known product, only item 404 means missing', async () => {
  const play = fixture();
  play.noList = true;
  const result = await catalog(['check'], play);
  const ids = ['030', '040', '050', '060', '070', '080', '090', '100',
    '110', '120', '130', '140', '150', '160', '170', '180'];
  assert.deepEqual(play.calls.map(c => c.path), [page, ...ids.map(id => 'oneTimeProducts/subtitle_minutes_' + id)]);
  assert.ok(play.calls.every(c => c.method === 'GET'));
  assert.equal(result.products.length, 16);
  assert.ok(result.products.every(p => p.state === 'MISSING'));
});

test('item reads preserve existing options, block conflicts and changes, and verify each new draft', async () => {
  const play = fixture();
  play.noList = true;
  await catalog(['create-drafts'], play);
  const last = play.products.pop();
  const existing = play.products[0].purchaseOptions[0];
  existing.state = 'ACTIVE';
  existing.buyOption.multiQuantityEnabled = true;
  play.calls.length = 0;
  await assert.rejects(catalog(['create-drafts'], play), /CATALOG_CONFLICT/);
  existing.buyOption.multiQuantityEnabled = false;
  play.beforeWrite = () => play.products.push(last);
  await assert.rejects(catalog(['create-drafts'], play), /CATALOG_CHANGED/);
  assert.ok(play.calls.every(c => c.path !== batch));
  play.beforeWrite = undefined;
  play.products.pop();
  const result = await catalog(['create-drafts'], play);
  assert.deepEqual(play.calls.find(c => c.path === batch).data.requests.map(r => r.oneTimeProduct.productId),
    ['subtitle_minutes_180']);
  assert.equal(result.products[0].state, 'ACTIVE');
  assert.equal(result.products.at(-1).state, 'DRAFT');
  assert.equal(play.calls.at(-1).path, 'oneTimeProducts/subtitle_minutes_180');
});

test('failed item reads, unexpected identities and duplicate rows never authorize a write', async () => {
  const first = { packageName: 'com.haebi.subtitle', productId: 'subtitle_minutes_030' };
  for (const [reply, code] of [
    [() => new Response('private', { status: 401 }), 'ITEM_PLAY_HTTP_401'],
    [() => new Response('private', { status: 403 }), 'ITEM_PLAY_HTTP_403'],
    [() => new Response(null, { status: 500 }), 'ITEM_PLAY_HTTP_500'],
    [noContent, 'ITEM_EMPTY_HTTP_204'],
    [() => new Response(''), 'ITEM_EMPTY_HTTP_200'],
    [() => Response.json({ ...first, packageName: 'other' }), 'ITEM_ID_MISMATCH'],
    [() => Response.json(first), 'ITEM_ID_MISMATCH'],
  ]) {
    const calls = [];
    const request = async (url, { method }) => {
      calls.push(method);
      return url === root + page ? noContent() : reply();
    };
    await assert.rejects(catalog(['create-drafts'], { token: 'fixture', request }), { message: code });
    assert.ok(calls.every(method => method === 'GET'));
  }
});

test('204 on a subsequent page or a POST never triggers fallback or retry', async () => {
  for (const [path, code] of [
    [next, 'LIST_EMPTY_HTTP_204'], [prices, 'REGIONS_EMPTY_HTTP_204'], [batch, 'DRAFTS_EMPTY_HTTP_204'],
  ]) {
    const play = fixture();
    const request = play.request;
    play.request = async (url, options) => {
      const response = await request(url, options);
      return url === root + path ? noContent() : response;
    };
    await assert.rejects(catalog(['create-drafts'], play), { message: code });
    assert.equal(play.calls.at(-1).path, path);
    assert.equal(play.calls.filter(c => c.path === batch).length, path === batch ? 1 : 0);
  }
});

test('activation requires independent approval and exactly sixteen matching draft options', async () => {
  const play = fixture();
  const activate = () => catalog(['activate-all'], play);
  await assert.rejects(activate(), /ACTIVATION_NOT_APPROVED/);
  assert.equal(play.calls.length, 0);
  play.approved = true;
  const callsBeforeProof = play.calls.length;
  await assert.rejects(catalog(['activate-all'], play), /ACTIVATION_EVIDENCE_REQUIRED/);
  assert.equal(play.calls.length, callsBeforeProof);
  play.proof = () => true;
  await assert.rejects(activate(), /EXPECTED_16_DRAFTS/);
  await catalog(['create-drafts'], play);
  play.calls.length = 0;
  const option = play.products[0].purchaseOptions[0];
  for (const state of ['ACTIVE', 'INACTIVE', 'INACTIVE_PUBLISHED']) {
    option.state = state;
    await assert.rejects(activate(), /EXPECTED_16_DRAFTS/);
  }
  option.state = 'DRAFT';
  const price = option.regionalPricingAndAvailabilityConfigs[0].price;
  price.units = '2000';
  await assert.rejects(activate(), /CATALOG_CONFLICT/);
  price.units = '1500';
  assert.equal(play.calls.filter(c => c.method === 'POST').length, 0);
  const snapshots = {};
  play.save = (stage, rows) => { snapshots[stage] = rows; };
  assert.ok((await activate()).products.every(row => row.state === 'ACTIVE'));
  assert.ok(snapshots.before.every(row => row.state === 'DRAFT' && row.country === 'KR'));
  assert.ok(snapshots.after.every(row => row.state === 'ACTIVE' && row.currency === 'KRW'));
  await assert.rejects(activate(), /EXPECTED_16_DRAFTS/);
  const writes = play.calls.filter(c => c.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, publish);
  assert.deepEqual(writes[0].data.requests, play.products.map(p => ({
    activatePurchaseOptionRequest: { packageName: 'com.haebi.subtitle', productId: p.productId,
      purchaseOptionId: 'buy' },
  })));
});

test('do not retry activation after an ambiguous response or an incomplete readback', async () => {
  const play = fixture();
  await catalog(['create-drafts'], play);
  play.approved = true;
  const callsBeforeProof = play.calls.length;
  await assert.rejects(catalog(['activate-all'], play), /ACTIVATION_EVIDENCE_REQUIRED/);
  assert.equal(play.calls.length, callsBeforeProof);
  play.proof = () => true;
  play.afterWrite = () => { play.products[0].purchaseOptions[0].state = 'DRAFT'; };
  await assert.rejects(catalog(['activate-all'], play), /ACTIVATION_VERIFICATION_FAILED/);
  assert.equal(play.calls.filter(c => c.path === publish).length, 1);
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
