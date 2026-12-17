import { randomBytes } from 'node:crypto';
import { LedgerCipher } from './cipher.mjs';
import { HOLD_MS, RESULT_MS } from './ledger.mjs';
import { check, MAX_RESULT, productMinutes, sha256, TimeError } from './policy.mjs';

const DAY = 86_400_000;
const BLOCK = 640 * 1024;
const RETRY = 60_000;
const heldOrder = (owner, expiry) => owner + '/' + String(expiry).padStart(16, '0');
const emptyAccount = () => ({ available: 0, held: 0, history: [] });

function requireJob(snapshot) {
  check(snapshot.exists, 'NOT_FOUND', 404);
  return snapshot.data();
}

function publicJob({ owner, jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage,
  chunks, nextIndex, expires, state }) {
  return { owner, jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage,
    chunks, nextIndex, expires, state };
}

function verifyPurchase(row, owner, product) {
  if (!row) return;
  check(!row.revoked, 'REVOKED', 409);
  check(row.owner === owner, 'ACCOUNT_MISMATCH', 403);
  check(row.product === product, 'PRODUCT_MISMATCH');
  return row;
}

function clearResult(job) {
  // The per-job key is retired atomically with access. Physical removal of
  // potentially hundreds of encrypted blocks can then resume after a crash.
  return { ...job, expires: 0, heldOrder: null, claim: null, wrapped: null, needsPurge: job.nextIndex > 0 };
}

// Only database operations and local crypto run in transaction callbacks.
// Firestore can replay every callback on write contention.
export class FirestoreLedger extends LedgerCipher {
  constructor(db, key, now = Date.now) {
    super(key);
    this.db = db;
    this.now = now;
  }

  async initialize(allowTest, { provision = false } = {}) {
    check(typeof allowTest === 'boolean', 'UNAVAILABLE', 503);
    const root = this.db.collection('subtitleTime').doc('v1');
    const billingMode = allowTest ? 'test' : 'live';
    await this.db.runTransaction(async tx => {
      const record = (await tx.get(root)).data();
      if (record) {
        check(record.billingMode === billingMode, 'UNAVAILABLE', 503);
        check(this.decode('keyCheck', record.keyCheck) === 'subtitle-time-v1', 'UNAVAILABLE', 503);
        return;
      }
      check(allowTest || provision === true, 'UNAVAILABLE', 503);
      // Deleting a Firestore parent does not remove its subcollections.
      for (const name of ['accounts', 'receipts', 'jobs', 'provider']) {
        check((await tx.get(root.collection(name).limit(1))).empty, 'UNAVAILABLE', 503);
      }
      tx.create(root, { billingMode, keyCheck: this.seal('keyCheck', 'subtitle-time-v1') });
    });
    this.root = root;
    this.billingMode = billingMode;
    return this;
  }

  decode(context, value) {
    try { return this.open(context, value); }
    catch { throw new TimeError('UNAVAILABLE', 503); }
  }

  async meta(name) {
    return (await this.root.get()).data()?.[name];
  }

  async setMeta(name, value) {
    check(name === 'voidCursor' && Number.isSafeInteger(Number(value)) && Number(value) > 0, 'UNAVAILABLE', 503);
    await this.db.runTransaction(async tx => {
      const row = (await tx.get(this.root)).data();
      check(row, 'UNAVAILABLE', 503);
      if (row.voidCursor === undefined || Number(row.voidCursor) < Number(value)) {
        tx.update(this.root, { voidCursor: String(value) });
      }
    });
  }

  wallet(owner) { return this.root.collection('accounts').doc(owner); }
  receipt(digest) { return this.root.collection('receipts').doc(digest); }
  jobRef(owner, jobId) { return this.root.collection('jobs').doc(sha256(owner + '/' + jobId)); }

  // A single indexed range supports both newest-first refund recovery and
  // account-scoped expiry without scanning completed jobs or other accounts.
  holds(owner, until = Number.MAX_SAFE_INTEGER) {
    return this.root.collection('jobs').where('heldOrder', '>=', heldOrder(owner, 0))
      .where('heldOrder', '<=', heldOrder(owner, until));
  }

  async account(owner) {
    const { available, held, history } = (await this.wallet(owner).get()).data() ?? emptyAccount();
    return { accountId: owner, availableMinutes: Math.max(0, available),
      refundOffsetMinutes: Math.max(0, -available), heldMinutes: held, history };
  }

  // Persist immutable audit entries and the signed balance together. Only
  // the latest 50 public summaries belong in the bounded account document.
  record(tx, owner, wallet, changes) {
    const ref = this.wallet(owner);
    for (const [type, reference, minutes, ticket = null] of changes) {
      const event = { type, minutes, createdAt: this.now() };
      tx.create(ref.collection('events').doc(type + '-' + reference), { ...event, reference, ticket });
      if (type === 'hold' || type === 'refund') wallet.available -= minutes;
      else if (type !== 'spend') wallet.available += minutes;
      if (type === 'hold') wallet.held += minutes;
      if (type === 'release' || type === 'spend') wallet.held -= minutes;
      wallet.history.unshift(event);
    }
    wallet.history = wallet.history.slice(0, 50);
    check(wallet.held >= 0 && (!wallet.held || wallet.available >= 0), 'UNAVAILABLE', 503);
    tx.set(ref, wallet);
  }

  async purchase(owner, product, token) {
    return verifyPurchase((await this.receipt(sha256(token)).get()).data(), owner, product);
  }

  async grant(owner, product, token) {
    const digest = sha256(token);
    const ref = this.receipt(digest);
    return this.db.runTransaction(async tx => {
      if (verifyPurchase((await tx.get(ref)).data(), owner, product)) return false;
      const wallet = (await tx.get(this.wallet(owner))).data() ?? emptyAccount();
      tx.create(ref, { digest, owner, product, token: this.seal(digest, token),
        createdAt: this.now(), retryAt: this.now() + RETRY });
      this.record(tx, owner, wallet, [['credit', digest, productMinutes(product)]]);
      return true;
    });
  }

  async consumed(token) {
    const ref = this.receipt(sha256(token));
    await this.db.runTransaction(async tx => {
      if ((await tx.get(ref)).data()?.token) tx.update(ref, { token: null, retryAt: 0 });
    });
  }

  async pending() {
    return this.db.runTransaction(async tx => {
      const due = await tx.get(this.root.collection('receipts').where('retryAt', '>', 0)
        .where('retryAt', '<=', this.now()).orderBy('retryAt').limit(100));
      return due.docs.map(doc => {
        const row = doc.data();
        tx.update(doc.ref, { retryAt: this.now() + RETRY });
        return { ...row, token: this.decode(row.digest, row.token) };
      });
    });
  }

  async revoke(token) {
    const digest = sha256(token);
    const ref = this.receipt(digest);
    await this.db.runTransaction(async tx => {
      const receipt = (await tx.get(ref)).data();
      if (receipt?.revoked) return;
      const voided = { digest, revoked: true, revokedAt: this.now(), token: null, retryAt: 0 };
      if (!receipt) {
        tx.create(ref, voided);
        return;
      }
      const { owner, product } = receipt;
      const wallet = (await tx.get(this.wallet(owner))).data();
      check(wallet, 'UNAVAILABLE', 503);
      const minutes = productMinutes(product);
      const changes = [['refund', digest, minutes]];
      let shortage = minutes - wallet.available;
      if (shortage > 0 && wallet.held > 0) {
        // One hold is at least one minute. At most 180 jobs and their
        // matching release events can be required for any one receipt.
        const held = await tx.get(this.holds(owner).orderBy('heldOrder', 'desc').limit(minutes));
        for (const doc of held.docs) {
          const job = doc.data();
          check(job.state === 'held' && job.owner === owner, 'UNAVAILABLE', 503);
          tx.set(doc.ref, { ...clearResult(job), state: 'released' });
          changes.push(['release', job.jobId, job.minutes]);
          shortage -= job.minutes;
          if (shortage <= 0) break;
        }
      }
      tx.update(ref, voided);
      this.record(tx, owner, wallet, changes);
    });
  }

  async job(owner, jobId) {
    return publicJob(requireJob(await this.jobRef(owner, jobId).get()));
  }

  async start(owner, input) {
    const { jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage, chunks } = input;
    const ref = this.jobRef(owner, jobId);
    return this.db.runTransaction(async tx => {
      const found = (await tx.get(ref)).data();
      if (found) {
        check(found.digest === digest, 'CONFLICT', 409);
        return publicJob(found);
      }
      const wallet = (await tx.get(this.wallet(owner))).data();
      check(wallet && wallet.available >= minutes, 'INSUFFICIENT_MINUTES', 402);
      const expires = this.now() + HOLD_MS;
      const job = { owner, jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage, chunks,
        nextIndex: 0, state: 'held', expires, heldOrder: heldOrder(owner, expires), claim: null, hasSpeech: false,
        wrapped: this.seal(owner + '/' + jobId, randomBytes(32).toString('base64')) };
      tx.create(ref, job);
      this.record(tx, owner, wallet, [['hold', jobId, minutes]]);
      return publicJob(job);
    });
  }

  async releaseHeld(tx, ref, job) {
    const wallet = (await tx.get(this.wallet(job.owner))).data();
    const released = { ...clearResult(job), state: 'released' };
    tx.set(ref, released);
    this.record(tx, job.owner, wallet, [['release', job.jobId, job.minutes]]);
    return publicJob(released);
  }

  async release(owner, jobId, guard) {
    const ref = this.jobRef(owner, jobId);
    return this.db.runTransaction(async tx => {
      const job = requireJob(await tx.get(ref));
      if (job.state !== 'held' || (guard && (guard.index !== job.nextIndex || guard.digest !== job.claim))) {
        return publicJob(job);
      }
      return this.releaseHeld(tx, ref, job);
    });
  }

  async reserveProvider(owner, seconds, dailyMinutes, perAccountMinutes, request) {
    check([seconds, dailyMinutes, perAccountMinutes].every(n => Number.isSafeInteger(n) && n > 0));
    if (request) check(typeof request.digest === 'string' && /^[a-f0-9]{64}$/.test(request.digest));
    const reserved = await this.db.runTransaction(async tx => {
      const day = Math.floor(this.now() / DAY);
      const usage = this.root.collection('provider');
      const global = usage.doc(day + '-total');
      const account = usage.doc(day + '-' + owner);
      const ref = request && this.jobRef(owner, request.jobId);
      const job = request && requireJob(await tx.get(ref));
      if (job) {
        check(job.state !== 'released' && job.expires > this.now(), 'EXPIRED', 409);
        check(job.state === 'held' && !job.claim && request.index === job.nextIndex
          && request.index < job.chunks, 'CONFLICT', 409);
      }
      const total = ((await tx.get(global)).data()?.seconds ?? 0) + seconds;
      const personal = ((await tx.get(account)).data()?.seconds ?? 0) + seconds;
      if (total > dailyMinutes * 60 || personal > perAccountMinutes * 60) {
        if (job) await this.releaseHeld(tx, ref, job);
        return false;
      }
      tx.set(global, { day, seconds: total });
      tx.set(account, { day, seconds: personal });
      if (job) tx.update(ref, { claim: request.digest });
      return true;
    });
    // Throw after committing the release. Attempts are never credited back.
    check(reserved, 'RATE_LIMITED', 429);
  }

  cipher(job) {
    return new LedgerCipher(Buffer.from(this.decode(job.owner + '/' + job.jobId, job.wrapped), 'base64'));
  }

  async partDigest(owner, jobId, index) {
    const job = await this.job(owner, jobId);
    if (!job.expires || job.expires <= this.now()) return;
    return (await this.jobRef(owner, jobId).collection('parts').doc(index + '-0').get()).data()?.digest;
  }

  async storePart(owner, jobId, index, digest, cues) {
    const encoded = JSON.stringify({ cues });
    check(Buffer.byteLength(encoded) <= MAX_RESULT, 'AI_FAILED', 502);
    const ref = this.jobRef(owner, jobId);
    return this.db.runTransaction(async tx => {
      const job = requireJob(await tx.get(ref));
      check(job.state === 'held' && job.expires > this.now(), 'EXPIRED', 409);
      check(job.claim && job.claim === digest && job.nextIndex === index && index < job.chunks, 'CONFLICT', 409);
      const hasSpeech = job.hasSpeech || cues.length > 0;
      const complete = index + 1 === job.chunks;
      check(!complete || hasSpeech, 'NO_SPEECH', 422);
      const wallet = complete && (await tx.get(this.wallet(owner))).data();
      // A 4 MiB plaintext fits one commit but not one document. Authenticate
      // the whole result so missing or rearranged blocks cannot be accepted.
      const bytes = Buffer.from(this.cipher(job).seal([owner, jobId, index].join('/'), encoded), 'base64');
      const blocks = Math.ceil(bytes.length / BLOCK);
      for (let i = 0; i < blocks; i++) {
        const payload = bytes.subarray(i * BLOCK, (i + 1) * BLOCK);
        tx.create(ref.collection('parts').doc(index + '-' + i), { digest, blocks, payload });
      }
      if (complete) this.record(tx, owner, wallet, [['spend', jobId, job.minutes]]);
      const expires = this.now() + (complete ? RESULT_MS : HOLD_MS);
      const next = { ...job, nextIndex: index + 1, hasSpeech, expires, claim: null,
        state: complete ? 'completed' : 'held', heldOrder: complete ? null : heldOrder(owner, expires) };
      tx.set(ref, next);
      return publicJob(next);
    });
  }

  async result(owner, jobId, index) {
    const ref = this.jobRef(owner, jobId);
    return this.db.runTransaction(async tx => {
      const job = requireJob(await tx.get(ref));
      check(job.state !== 'held', 'NOT_READY', 409);
      check(job.state === 'completed' && job.expires > this.now(), 'EXPIRED', 409);
      check(Number.isSafeInteger(index) && index >= 0 && index < job.chunks);
      const parts = ref.collection('parts');
      const head = (await tx.get(parts.doc(index + '-0'))).data();
      check(Number.isInteger(head?.blocks) && head.blocks > 0
        && head.blocks <= Math.ceil(MAX_RESULT / BLOCK) + 1, 'UNAVAILABLE', 503);
      const payloads = [head.payload];
      for (let i = 1; i < head.blocks; i++) {
        const part = (await tx.get(parts.doc(index + '-' + i))).data();
        check(part?.payload, 'UNAVAILABLE', 503);
        payloads.push(part.payload);
      }
      try {
        const encoded = Buffer.concat(payloads).toString('base64');
        return JSON.parse(this.cipher(job).open([owner, jobId, index].join('/'), encoded));
      } catch { throw new TimeError('UNAVAILABLE', 503); }
    });
  }

  async sweep(owner) {
    const now = this.now();
    for (;;) {
      const query = owner ? this.holds(owner, now) : this.root.collection('jobs')
        .where('expires', '>', 0).where('expires', '<=', now);
      const due = await query.limit(100).get();
      for (const { ref } of due.docs) {
        await this.db.runTransaction(async tx => {
          const job = requireJob(await tx.get(ref));
          if (!job.expires || job.expires > now) return;
          if (job.state === 'held') return this.releaseHeld(tx, ref, job);
          tx.set(ref, clearResult(job));
        });
      }
      if (due.size < 100) break;
    }
    // Request handlers only release their own stale holds. Scheduled runs
    // also retire completed results, reclaim blocks, and trim old limits.
    if (owner) return;
    const cleanup = await this.root.collection('jobs').where('needsPurge', '==', true).limit(100).get();
    for (const { ref } of cleanup.docs) {
      await this.removeAll(ref.collection('parts'), 8);
      const batch = this.db.batch();
      batch.update(ref, { needsPurge: false });
      await batch.commit();
    }
    await this.removeAll(this.root.collection('provider').where('day', '<', Math.floor(now / DAY) - 1), 100);
  }

  async removeAll(query, limit) {
    // Bound deletion commits by bytes as well as document count.
    for (;;) {
      const page = await query.select().limit(limit).get();
      if (!page.size) return;
      const batch = this.db.batch();
      for (const doc of page.docs) batch.delete(doc.ref);
      await batch.commit();
      if (page.size < limit) return;
    }
  }

  async compensate(owner, jobId, ticket) {
    check(typeof ticket === 'string' && /^[a-zA-Z0-9-]{3,64}$/.test(ticket));
    return this.db.runTransaction(async tx => {
      const job = requireJob(await tx.get(this.jobRef(owner, jobId)));
      check(job.state === 'completed', 'CONFLICT', 409);
      const ref = this.wallet(owner);
      if ((await tx.get(ref.collection('events').doc('adjustment-' + jobId))).exists) return false;
      const wallet = (await tx.get(ref)).data();
      this.record(tx, owner, wallet, [['adjustment', jobId, job.minutes, ticket]]);
      return true;
    });
  }
}
