// Node 24. With no arguments, print the planned catalog without accessing Google Play.
// Use the protected, manually dispatched workflow for any Play operation.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { currentProof } from './activation.mjs';
import { pathToFileURL } from 'node:url';

const packageName = 'com.haebi.subtitle';
const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + packageName + '/';
const products = Array.from({ length: 16 }, (_, index) => {
  const minutes = 30 + index * 10;
  return { productId: 'subtitle_minutes_' + String(minutes).padStart(3, '0'), minutes, won: minutes * 50 };
});
const firstPage = 'oneTimeProducts?pageSize=100';
const itemPaths = new Map(products.map(({ productId }) => ['oneTimeProducts/' + productId, productId]));

class CatalogError extends Error {}

function requireValue(ok, code = 'INVALID_PLAY_RESPONSE') {
  if (!ok) throw new CatalogError(code);
}

function product({ productId, minutes, won }) {
  return {
    packageName, productId,
    listings: [{
      languageCode: 'ko-KR', title: '자막라인 AI 자막 ' + minutes + '분 충전',
      description: 'AI 자막 생성과 번역에 사용하는 ' + minutes + '분을 충전합니다.',
    }],
    // Play sets the initial state to DRAFT. No newRegionsConfig or activation calls.
    purchaseOptions: [{
      purchaseOptionId: 'buy', buyOption: { multiQuantityEnabled: false },
      regionalPricingAndAvailabilityConfigs: [{
        regionCode: 'KR', availability: 'AVAILABLE', price: { currencyCode: 'KRW', units: String(won), nanos: 0 },
      }],
    }],
  };
}

function compare(item, actual) {
  if (!actual) return 'MISSING';
  const expected = product(item).listings[0];
  const listing = actual.listings?.[0];
  const option = actual.purchaseOptions?.[0];
  const regions = option?.regionalPricingAndAvailabilityConfigs;
  const region = regions?.[0];
  const price = region?.price;
  const buy = option?.buyOption;
  const match = Array.isArray(actual.listings) && actual.listings.length === 1 &&
    listing?.languageCode === expected.languageCode && listing.title === expected.title &&
    listing.description === expected.description &&
    Array.isArray(actual.purchaseOptions) && actual.purchaseOptions.length === 1 &&
    option?.purchaseOptionId === 'buy' && ['DRAFT', 'ACTIVE', 'INACTIVE', 'INACTIVE_PUBLISHED'].includes(option.state) &&
    buy && typeof buy === 'object' && !Array.isArray(buy) && !option.rentOption &&
    (buy.multiQuantityEnabled === false || buy.multiQuantityEnabled === undefined) &&
    !option.newRegionsConfig && Array.isArray(regions) && regions.length === 1 &&
    region?.regionCode === 'KR' && region.availability === 'AVAILABLE' &&
    price?.currencyCode === 'KRW' && price.units === String(item.won) && (price.nanos === undefined || price.nanos === 0);
  return match ? option.state : 'CONFLICT';
}

async function inventory(send) {
  const seen = new Set();
  const rows = new Map();
  let cursor = '';
  do {
    requireValue(!seen.has(cursor), 'REPEATED_PAGE_TOKEN');
    seen.add(cursor);
    const page = await send(cursor ? firstPage + '&' + new URLSearchParams({ pageToken: cursor }) : firstPage);
    // A first-page 204 alone is never proof that all planned products are missing.
    if (page === null) {
      for (const [path, productId] of itemPaths) {
        const row = await send(path);
        if (row === null) continue;
        requireValue(row.packageName === packageName && row.productId === productId, 'ITEM_ID_MISMATCH');
        rows.set(productId, row);
      }
      break;
    }
    requireValue(Object.keys(page).every(k => k === 'oneTimeProducts' || k === 'nextPageToken'));
    const { oneTimeProducts = [], nextPageToken = '' } = page;
    requireValue(Array.isArray(oneTimeProducts) && typeof nextPageToken === 'string');
    for (const row of oneTimeProducts) {
      requireValue(row?.packageName === packageName && typeof row.productId === 'string' && row.productId);
      requireValue(!rows.has(row.productId), 'DUPLICATE_PRODUCT');
      rows.set(row.productId, row);
    }
    cursor = nextPageToken;
  } while (cursor);
  return products.map(item => ({ ...item, state: compare(item, rows.get(item.productId)) }));
}

export async function catalog(args, { token, request = fetch, approved = false, proof = () => false, save = async () => {} } = {}) {
  if (!args.length) return { mode: 'preview', products: structuredClone(products) };
  const [mode] = args;
  requireValue(args.length === 1 && ['check', 'create-drafts', 'activate-all'].includes(mode), 'INVALID_OPERATION');
  requireValue(mode !== 'activate-all' || approved === true, 'ACTIVATION_NOT_APPROVED');
  requireValue(typeof token === 'string' && token.length && !/\s/.test(token), 'AUTH_REQUIRED');

  if (mode === 'activate-all') requireValue(await proof() === true, 'ACTIVATION_EVIDENCE_REQUIRED');
  async function snapshot(stage, rows) {
    await save(stage, rows.map(({productId, won, state}) => ({productId, state,
      ...(state === 'MISSING' || state === 'CONFLICT' ? {} : {country:'KR',currency:'KRW',won})})));
  }

  async function send(path, body) {
    const item = !body && itemPaths.has(path);
    const stage = item ? 'ITEM' : !body ? 'LIST' : path.startsWith('pricing:') ? 'REGIONS'
      : mode === 'activate-all' ? 'ACTIVATION' : 'DRAFTS';
    try {
      const response = await request(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Accept-Encoding': 'identity',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (!body && path === firstPage && response.status === 204) return null;
      if (item && response.status === 404) return null;
      requireValue(response.ok, stage + '_PLAY_HTTP_' + Number(response.status));
      const raw = await response.text();
      requireValue(raw.trim().length, stage + '_EMPTY_HTTP_' + Number(response.status));
      requireValue(!item || response.status === 200, 'ITEM_PLAY_HTTP_' + Number(response.status));
      let data;
      try { data = JSON.parse(raw); }
      catch { throw new CatalogError(stage + '_NON_JSON_HTTP_' + Number(response.status)); }
      requireValue(data && typeof data === 'object' && !Array.isArray(data) && !data.error);
      return data;
    } catch (error) {
      if (error instanceof CatalogError) throw error;
      const code = error?.cause?.code;
      const failure = ['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET', 'UND_ERR_HEADERS_OVERFLOW', 'CERT_HAS_EXPIRED'].includes(code) ? code :
        error?.name === 'TimeoutError' ? 'TIMEOUT' : 'PLAY_REQUEST_FAILED';
      throw new CatalogError(stage + '_' + failure);
    }
  }

  const before = await inventory(send);
  await snapshot('before', before);
  if (mode === 'check') return { mode, products: before };
  requireValue(before.every(row => row.state !== 'CONFLICT'), 'CATALOG_CONFLICT');
  if (mode === 'activate-all') {
    // Never publish a partial set, change an existing price or reactivate a deactivated option.
    requireValue(before.length === 16 && before.every(row => row.state === 'DRAFT'), 'EXPECTED_16_DRAFTS');
    const requests = before.map(({ productId }) => ({
      activatePurchaseOptionRequest: { packageName, productId, purchaseOptionId: 'buy' },
    }));
    const verified = await inventory(send);
    requireValue(verified.every(row => row.state === 'DRAFT'), 'CATALOG_CHANGED');
    requireValue(await proof() === true, 'ACTIVATION_EVIDENCE_REQUIRED');
    const result = await send('oneTimeProducts/-/purchaseOptions:batchUpdateStates', { requests });
    const after = await inventory(send);
    await snapshot('after', after);
    requireValue(Array.isArray(result.oneTimeProducts) && result.oneTimeProducts.length === 16 &&
      after.every((row, i) => row.state === 'ACTIVE' && result.oneTimeProducts[i]?.productId === row.productId),
      'ACTIVATION_VERIFICATION_FAILED');
    return { mode, products: after };
  }
  const missing = before.filter(row => row.state === 'MISSING');
  if (!missing.length) return { mode, products: before };

  // Use only the current region version, never converted or tax-adjusted prices.
  const quote = await send('pricing:convertRegionPrices', { price: { currencyCode: 'KRW', units: '1500' } });
  const version = quote.regionVersion?.version;
  requireValue(typeof version === 'string' && version.trim(), 'NO_REGION_VERSION');
  const requests = missing.map(item => ({
    oneTimeProduct: product(item), updateMask: 'listings,purchaseOptions',
    regionsVersion: { version }, allowMissing: true,
  }));

  // batchUpdate is an upsert, not create-only. Use a single operator and recheck just before writing.
  const fresh = await inventory(send);
  requireValue(fresh.every((row, i) => row.state === before[i].state), 'CATALOG_CHANGED');
  const result = await send('oneTimeProducts:batchUpdate', { requests });
  const after = await inventory(send);
  await snapshot('after', after);
  requireValue(Array.isArray(result.oneTimeProducts) && result.oneTimeProducts.length === missing.length &&
    missing.every((item, i) => result.oneTimeProducts[i]?.productId === item.productId) &&
    after.every((row, i) => row.state === (before[i].state === 'MISSING' ? 'DRAFT' : before[i].state)),
    'DRAFT_VERIFICATION_FAILED');
  return { mode, products: after };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await catalog(process.argv.slice(2), {
      proof: currentProof,
      save: (stage, rows) => process.env.RUNNER_TEMP && writeFile(
        join(process.env.RUNNER_TEMP, 'subtitle-products-' + stage + '.json'), JSON.stringify(rows), {mode:0o600}),
      token: process.env.PLAY_ACCESS_TOKEN, approved: process.env.APPROVE_KR_ACTIVATION === 'true',
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.products.some(p => p.state === 'CONFLICT')) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof CatalogError ? error.message : 'CATALOG_FAILED');
    process.exitCode = 1;
  }
}
