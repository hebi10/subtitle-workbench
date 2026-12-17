import { check, fields, productMinutes, sha256, TimeError } from './policy.mjs';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PURCHASES = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.haebi.subtitle/purchases/';
const CONSUMED = 'CONSUMPTION_STATE_CONSUMED';
const UNCONSUMED = 'CONSUMPTION_STATE_YET_TO_BE_CONSUMED';

export function googleAccount(client, audience) {
  check(typeof audience === 'string' && audience.length > 0, 'UNAVAILABLE', 503);
  return async idToken => {
    try {
      const ticket = await client.verifyIdToken({ idToken, audience });
      const payload = ticket.getPayload();
      check(payload?.aud === audience && ['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss));
      check(Number.isInteger(payload.exp) && payload.exp * 1000 > Date.now());
      check(typeof payload.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 255);
      return sha256(payload.sub);
    } catch {
      throw new TimeError('AUTH_REQUIRED', 401);
    }
  };
}

// Only the IAM-protected maintenance endpoint exposes these bounded diagnostics.
function playFailure(source, status, reason) {
  const error = new TimeError('UNAVAILABLE', 503);
  const safe = ['permissionDenied', 'forbidden', 'accessNotConfigured', 'SERVICE_DISABLED',
    'PERMISSION_DENIED', 'insufficientPermissions', 'authError', 'invalid', 'badRequest', 'INVALID_ARGUMENT'];
  error.diagnostic = {
    source, status: Number.isInteger(status) && status >= 100 && status < 600 ? status : 0,
    reason: safe.includes(reason) ? reason : 'unknown',
  };
  return error;
}

export function googlePlay(auth) {
  async function request(path, method = 'GET') {
    let response;
    try {
      response = await auth.request({
        url: PURCHASES + path, method, timeout: 8000, retry: false, maxRedirects: 0,
      });
    } catch (error) {
      const upstream = error?.response ?? error?.cause?.response;
      const url = String(upstream?.config?.url ?? error?.config?.url ?? '');
      const source = url.startsWith('https://iamcredentials.googleapis.com/') ? 'identity'
        : url.startsWith('https://androidpublisher.googleapis.com/') ? 'publisher' : 'transport';
      const detail = upstream?.data?.error;
      throw playFailure(source, upstream?.status, detail?.errors?.[0]?.reason ?? detail?.status);
    }
    if (method === 'GET' && !response?.data) throw playFailure('empty', response?.status);
    return response.data;
  }
  return {
    read: token => request('productsv2/tokens/' + encodeURIComponent(token)),
    consume: (product, token) => request('products/' + encodeURIComponent(product) + '/tokens/' +
      encodeURIComponent(token) + ':consume', 'POST'),
    voided: (start, end, page) => {
      const params = new URLSearchParams({
        startTime: String(start), endTime: String(end), type: '0', maxResults: '1000',
        includeQuantityBasedPartialRefund: 'true',
      });
      if (page) params.set('token', page);
      return request('voidedpurchases?' + params);
    },
  };
}

function verify(value, owner, product, allowTest) {
  check(value?.obfuscatedExternalAccountId === owner, 'ACCOUNT_MISMATCH', 403);
  const items = value.productLineItem;
  check(Array.isArray(items) && items.length === 1 && items[0]?.productId === product, 'PRODUCT_MISMATCH');
  check(allowTest ? value.testPurchaseContext?.fopType === 'TEST' : value.testPurchaseContext == null,
    'PRODUCT_MISMATCH');
  const state = value.purchaseStateContext?.purchaseState;
  check(state !== 'PENDING', 'PENDING', 409);
  check(state !== 'CANCELLED', 'REVOKED', 409);
  check(state === 'PURCHASED', 'UNAVAILABLE', 503);
  const offer = items[0].productOfferDetails;
  check(offer?.quantity === 1 && !offer.rentOfferDetails, 'PRODUCT_MISMATCH');
  check(offer.refundableQuantity !== 0, 'REVOKED', 409);
  check([CONSUMED, UNCONSUMED].includes(offer.consumptionState), 'UNAVAILABLE', 503);
  return offer.consumptionState;
}

export class Billing {
  constructor(ledger, play, { allowTest = false } = {}) {
    // Test credits and already-consumed receipts must never cross environments.
    const mode = allowTest ? 'test' : 'live';
    const bound = ledger.billingMode ?? ledger.meta('billingMode');
    if (bound === undefined) ledger.setMeta('billingMode', mode);
    else check(bound === mode, 'UNAVAILABLE', 503);
    this.ledger = ledger;
    this.play = play;
    this.allowTest = allowTest;
    this.inflight = new Map();
  }

  async purchase(owner, input) {
    fields(input, ['productId', 'purchaseToken']);
    const { productId, purchaseToken } = input;
    productMinutes(productId);
    check(typeof purchaseToken === 'string' && /^[a-zA-Z0-9._~:+=/-]{8,4096}$/.test(purchaseToken));
    const key = sha256(purchaseToken);
    const running = this.inflight.get(key);
    if (running) {
      check(running.owner === owner, 'ACCOUNT_MISMATCH', 403);
      check(running.productId === productId, 'PRODUCT_MISMATCH');
      return running.result;
    }
    const result = this.claim(owner, productId, purchaseToken);
    this.inflight.set(key, { owner, productId, result });
    try { return await result; }
    finally { this.inflight.delete(key); }
  }

  async claim(owner, product, token) {
    const existing = await this.ledger.purchase(owner, product, token);
    if (existing?.token === null) return this.ledger.account(owner);
    let consumption;
    try {
      consumption = verify(await this.play.read(token), owner, product, this.allowTest);
    } catch (error) {
      if (existing && error.code === 'REVOKED') await this.ledger.revoke(token);
      throw error;
    }
    // Never import a consumed purchase into a fresh ledger. After a lost consume
    // response an existing encrypted receipt allows precisely this recovery.
    check(existing || consumption === UNCONSUMED, 'CONFLICT', 409);
    await this.ledger.grant(owner, product, token);
    if (consumption === UNCONSUMED) {
      try { await this.play.consume(product, token); }
      catch {
        // Grant and durable retry record are already committed. No second credit.
        return this.ledger.account(owner);
      }
    }
    await this.ledger.consumed(token);
    return this.ledger.account(owner);
  }

  async ready() {
    const synced = Number(await this.ledger.meta('voidCursor'));
    const age = this.ledger.now() - synced;
    return Number.isSafeInteger(synced) && synced > 0 && age >= 0 && age < 60 * MINUTE;
  }

  async reconcile() {
    const until = this.ledger.now();
    const stored = await this.ledger.meta('voidCursor');
    const cursor = Number(stored);
    // Google's voided purchase feed is limited to 30 days. A longer gap
    // requires operator review, not an automatic reset of the high-water mark.
    check(stored === undefined || (Number.isSafeInteger(cursor) && cursor > 0
      && cursor <= until && until - cursor < 29 * DAY), 'UNAVAILABLE', 503);
    const since = stored === undefined ? until - 29 * DAY : cursor - 5 * MINUTE;
    let page;
    const seen = new Set();
    do {
      const response = await this.play.voided(since, until, page);
      check(response && Array.isArray(response.voidedPurchases ?? []), 'UNAVAILABLE', 503);
      for (const item of response.voidedPurchases ?? []) {
        check(typeof item.purchaseToken === 'string' && item.purchaseToken, 'UNAVAILABLE', 503);
        await this.ledger.revoke(item.purchaseToken);
      }
      page = response.tokenPagination?.nextPageToken;
      check(!page || (typeof page === 'string' && !seen.has(page)), 'UNAVAILABLE', 503);
      seen.add(page);
    } while (page);
    await this.ledger.setMeta('voidCursor', until);

    for (const row of await this.ledger.pending()) {
      try {
        await this.purchase(row.owner, { productId: row.product, purchaseToken: row.token });
      } catch (error) {
        // A pending receipt remains encrypted for a later retry. Do not log SDK errors or tokens.
        if (!(error instanceof TimeError)) throw error;
      }
    }
  }
}
