import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FirestoreLedger } from '../firestore-ledger.mjs';
import { HOLD_MS, RESULT_MS } from '../ledger.mjs';
import { MAX_RESULT, sha256, validateStart } from '../policy.mjs';
import { Workbench } from '../service.mjs';

// Only the Admin SDK surface used by the ledger. Concurrent transactions see
// immutable snapshots, replaying on conflicts. No credentials or sockets.
class Reference {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.filters = [];
  }
  collection(name) { return new Reference(this.db, this.path + '/' + name); }
  doc(name) { return new Reference(this.db, this.path + '/' + name); }
  where(field, op, value) {
    this.filters.push(data => {
      const actual = data[field];
      return { '==': actual === value, '<': actual < value, '<=': actual <= value,
        '>': actual > value, '>=': actual >= value }[op];
    });
    return this;
  }
  orderBy(field, direction = 'asc') { this.sort = { field, direction }; return this; }
  limit(n) { this.max = n; return this; }
  select() { this.idsOnly = true; return this; }
  async get(rows = this.db.rows) {
    if (this.path.split('/').length % 2 === 0) {
      return { ref: this, exists: rows.has(this.path), data: () => structuredClone(rows.get(this.path)) };
    }
    let matches = [...rows].filter(([path, data]) => path.startsWith(this.path + '/')
      && !path.slice(this.path.length + 1).includes('/') && this.filters.every(matches => matches(data)));
    if (this.sort) {
      const { field, direction } = this.sort;
      matches.sort(([, a], [, b]) => (a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0)
        * (direction === 'desc' ? -1 : 1));
    }
    const docs = matches.slice(0, this.max).map(([path, data]) => ({
      ref: new Reference(this.db, path), data: () => this.idsOnly ? {} : structuredClone(data),
    }));
    return { docs, empty: !docs.length, size: docs.length };
  }
}

class MemoryStore {
  rows = new Map();
  collection(name) { return new Reference(this, name); }
  batch() {
    const writes = [];
    return {
      writes,
      create: (ref, data) => writes.push({ op: 'create', ref, data }),
      set: (ref, data) => writes.push({ op: 'set', ref, data }),
      update: (ref, data) => writes.push({ op: 'update', ref, data }),
      delete: ref => writes.push({ op: 'delete', ref }),
      commit: async () => {
        assert.ok(writes.length <= 500);
        if (!writes.length) return;
        const next = new Map(this.rows);
        for (const { op, ref, data } of writes) {
          if (op === 'delete') {
            if (this.failCleanup) throw new Error('Cleanup interrupted');
            next.delete(ref.path);
          } else {
            if (op === 'create') assert.ok(!next.has(ref.path));
            if (op === 'update') assert.ok(next.has(ref.path));
            next.set(ref.path, structuredClone(op === 'update' ? { ...next.get(ref.path), ...data } : data));
          }
        }
        this.rows = next;
      },
    };
  }
  async runTransaction(change) {
    for (let retry = 0; retry < 10; retry++) {
      const rows = this.rows;
      const tx = this.batch();
      tx.get = ref => {
        assert.equal(tx.writes.length, 0, 'Firestore requires all reads before writes');
        return ref.get(rows);
      };
      const result = await change(tx);
      if (rows !== this.rows) continue;
      await tx.commit();
      return result;
    }
    assert.fail('Too many retries');
  }
}

const owner = sha256('account A');
const other = sha256('account B');
const product = 'subtitle_minutes_030';
const token = 'fixture-receipt';
const jobId = '9682efef-6698-4d25-8c97-124bb1d2b37d';
const secondId = '9682efef-6698-4d25-8c97-124bb1d2b37e';
const file = { jobId, fingerprint: sha256('media'), kind: 'file', durationMs: 30_000, minutes: 1,
  sourceLanguage: 'auto', targetLanguage: 'ko' };
const first = { jobId, index: 0, digest: sha256('sample') };
const sample = [{ start: 0, end: 1, original: 'sensitive sample', translated: '번역' }];

async function fixture() {
  const db = new MemoryStore();
  let now = 1_800_000_000_000;
  const reopen = () => new FirestoreLedger(db, Buffer.alloc(32, 11), () => now);
  const ledger = reopen();
  const another = reopen();
  await Promise.all([ledger.initialize(true), another.initialize(true)]);
  return { ledger, another, db, reopen, tick: ms => { now += ms; } };
}

test('Firestore binds data key and billing mode and never rewinds a reconciled cursor', async () => {
  const { ledger, another, db, reopen } = await fixture();
  await assert.rejects(new FirestoreLedger(db, Buffer.alloc(32, 12)).initialize(true), { code: 'UNAVAILABLE' });
  await assert.rejects(reopen().initialize(false), { code: 'UNAVAILABLE' });
  assert.equal(await ledger.meta('billingMode'), 'test');
  await Promise.all([ledger.setMeta('voidCursor', ledger.now()), another.setMeta('voidCursor', ledger.now() - 1)]);
  assert.equal(Number(await ledger.meta('voidCursor')), ledger.now());
  const fresh = new FirestoreLedger(new MemoryStore(), Buffer.alloc(32, 12));
  await assert.rejects(fresh.initialize(false), { code: 'UNAVAILABLE' });
  await fresh.initialize(false, { provision: true });
  assert.equal(await fresh.meta('billingMode'), 'live');
});

test('Firestore credits and leases a pending receipt only once across instances', async () => {
  const { ledger, another, db, tick } = await fixture();
  const grants = await Promise.all([ledger.grant(owner, product, token), another.grant(owner, product, token)]);
  assert.deepEqual(grants.sort(), [false, true]);
  assert.ok(!JSON.stringify([...db.rows]).includes(token));
  await assert.rejects(another.grant(other, product, token), { code: 'ACCOUNT_MISMATCH' });
  await assert.rejects(ledger.purchase(owner, 'subtitle_minutes_040', token), { code: 'PRODUCT_MISMATCH' });
  assert.deepEqual(await ledger.pending(), []);
  tick(60_000);
  const leased = (await Promise.all([ledger.pending(), another.pending()])).flat();
  assert.equal(leased.length, 1);
  assert.equal(leased[0].token, token);
  tick(60_000);
  assert.equal((await another.pending()).length, 1);
  await ledger.consumed(token);
  tick(60_000);
  assert.deepEqual(await another.pending(), []);
  assert.equal((await ledger.purchase(owner, product, token)).token, null);
  assert.equal((await ledger.account(owner)).availableMinutes, 30);
  assert.equal((await another.account(other)).availableMinutes, 0);
});

test('Firestore serializes competing holds, scopes expiry, and keeps released IDs terminal', async () => {
  const { ledger, another, tick } = await fixture();
  const input = validateStart({ ...file, durationMs: 1_200_000, minutes: 20 });
  await ledger.grant(owner, product, token);
  const attempts = await Promise.allSettled([ledger.start(owner, input),
    another.start(owner, { ...input, jobId: secondId })]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(a => a.status === 'rejected').reason.code, 'INSUFFICIENT_MINUTES');
  const winner = attempts.find(a => a.status === 'fulfilled').value;
  await assert.rejects(ledger.start(owner, { ...winner, digest: sha256('changed') }), { code: 'CONFLICT' });
  await assert.rejects(ledger.job(other, winner.jobId), { code: 'NOT_FOUND' });
  tick(HOLD_MS);
  await ledger.sweep(other);
  assert.equal((await ledger.account(owner)).heldMinutes, 20);
  await Promise.all([ledger.sweep(owner), another.sweep()]);
  assert.equal((await ledger.start(owner, winner)).state, 'released');
  const account = await ledger.account(owner);
  assert.equal(account.availableMinutes, 30);
  assert.deepEqual(account.history.map(e => e.type), ['release', 'hold', 'credit']);
});

test('Firestore reserves one AI call per chunk, renewing a hold only on progress', async () => {
  const { ledger, another, tick } = await fixture();
  await ledger.grant(owner, product, token);
  await ledger.start(owner, validateStart({ ...file, durationMs: 60_000 }));
  await assert.rejects(ledger.storePart(owner, jobId, 0, first.digest, sample), { code: 'CONFLICT' });
  const competing = await Promise.allSettled([ledger, another].map(value =>
    value.reserveProvider(owner, 30, 1, 1, first)));
  assert.equal(competing.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(competing.find(a => a.status === 'rejected').reason.code, 'CONFLICT');
  tick(HOLD_MS - 1);
  await ledger.storePart(owner, jobId, 0, first.digest, sample);
  tick(10);
  await ledger.sweep(owner);
  await assert.rejects(ledger.result(owner, jobId, 0), { code: 'NOT_READY' });
  assert.equal(await ledger.partDigest(owner, jobId, 0), first.digest);
  await assert.rejects(ledger.reserveProvider(owner, 30, 1, 1, first), { code: 'CONFLICT' });
  const last = { jobId, index: 1, digest: sha256('next') };
  await another.reserveProvider(owner, 30, 1, 1, last);
  await ledger.release(owner, jobId, first);
  await another.storePart(owner, jobId, 1, last.digest, []);
  await assert.rejects(ledger.reserveProvider(owner, 30, 1, 1, last), { code: 'CONFLICT' });
  assert.deepEqual(await ledger.result(owner, jobId, 1), { cues: [] });
  assert.equal((await ledger.account(owner)).heldMinutes, 0);
  assert.equal((await another.release(owner, jobId)).state, 'completed');
});

test('Firestore Workbench never releases the winning worker on cross-instance conflicts', async () => {
  const { ledger, another } = await fixture();
  await ledger.grant(owner, product, token);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let calls = 0;
  const ai = { file() { calls++; started.resolve(); return gate.promise; } };
  const make = db => new Workbench({ ledger: db, ai, dailyMinutes: 1, billing: { ready: () => true } });
  const a = make(ledger);
  const b = make(another);
  await a.run(owner, 'start', file);
  const chunk = { jobId, index: 0, audio: Buffer.from('audio').toString('base64') };
  const running = a.run(owner, 'chunk', chunk);
  await Promise.race([started.promise, running]);
  await assert.rejects(b.run(owner, 'chunk', chunk), { code: 'CONFLICT', status: 409 });
  gate.resolve(sample);
  assert.equal((await running).state, 'completed');
  assert.equal((await b.run(owner, 'chunk', chunk)).state, 'completed');
  assert.equal(calls, 1);
  assert.equal((await another.account(owner)).availableMinutes, 29);
});

test('Firestore account and global caps survive cancellation, silence and a day rollover', async () => {
  const { ledger, another, tick } = await fixture();
  await ledger.grant(owner, product, token);
  await ledger.start(owner, validateStart(file));
  await ledger.reserveProvider(owner, 60, 2, 1, first);
  await assert.rejects(ledger.storePart(owner, jobId, 0, first.digest, []), { code: 'NO_SPEECH' });
  await ledger.release(owner, jobId, first);
  await ledger.start(owner, validateStart({ ...file, jobId: secondId }));
  await assert.rejects(another.reserveProvider(owner, 30, 2, 1, { ...first, jobId: secondId }), { code: 'RATE_LIMITED' });
  assert.equal((await ledger.account(owner)).availableMinutes, 30);
  await another.reserveProvider(other, 60, 2, 1);
  await assert.rejects(ledger.reserveProvider(sha256('third'), 1, 2, 1), { code: 'RATE_LIMITED' });
  tick(86_400_000);
  await another.reserveProvider(owner, 30, 2, 1);
});

test('Firestore voids block late receipts, release uncovered holds and retain spent debt', async () => {
  const { ledger, another, tick } = await fixture();
  await ledger.revoke('too-late');
  await assert.rejects(ledger.grant(owner, product, 'too-late'), { code: 'REVOKED' });
  await ledger.grant(owner, product, token);
  await ledger.start(owner, validateStart(file));
  await ledger.reserveProvider(owner, 30, 5, 5, first);
  await ledger.storePart(owner, jobId, 0, first.digest, sample);
  await ledger.start(owner, validateStart({ ...file, jobId: secondId }));
  await ledger.reserveProvider(owner, 30, 5, 5, { ...first, jobId: secondId });
  await Promise.all([ledger.revoke(token), another.revoke(token)]);
  await assert.rejects(ledger.storePart(owner, secondId, 0, first.digest, sample), { code: 'EXPIRED' });
  await assert.rejects(ledger.grant(owner, product, token), { code: 'REVOKED' });
  const wallet = await another.account(owner);
  assert.equal(wallet.availableMinutes, 0);
  assert.equal(wallet.heldMinutes, 0);
  assert.equal(wallet.refundOffsetMinutes, 1);
  assert.equal(wallet.history.filter(e => e.type === 'refund').length, 1);
  tick(60_000);
  assert.deepEqual(await another.pending(), []);
  await ledger.grant(owner, product, 'replacement');
  assert.equal((await another.account(owner)).availableMinutes, 29);
});

test('Firestore releases only uncovered holds and caps the public history independently of the audit log', async () => {
  const { ledger, db, tick } = await fixture();
  await ledger.grant(owner, product, token);
  await ledger.grant(owner, product, 'second');
  const input = validateStart({ ...file, durationMs: 1_800_000, minutes: 30 });
  await ledger.start(owner, input);
  tick(100);
  await ledger.start(owner, { ...input, jobId: secondId });
  await ledger.revoke(token);
  assert.equal((await ledger.job(owner, jobId)).state, 'held');
  assert.equal((await ledger.job(owner, secondId)).state, 'released');
  assert.equal((await ledger.account(owner)).heldMinutes, 30);
  for (let i = 0; i < 45; i++) await ledger.grant(owner, product, 'fixture-' + i);
  assert.equal((await ledger.account(owner)).history.length, 50);
  assert.equal([...db.rows.keys()].filter(path => path.includes('/events/')).length, 51);
});

test('Firestore recovers split encrypted results and retries interrupted cleanup without a second charge', async () => {
  const { ledger, db, reopen, tick } = await fixture();
  const cues = [{ ...sample[0], translated: '자'.repeat(800_000) }];
  await ledger.grant(owner, product, token);
  const input = validateStart(file);
  await ledger.start(owner, input);
  await ledger.reserveProvider(owner, 30, 5, 5, first);
  await assert.rejects(ledger.storePart(owner, jobId, 0, first.digest, [{ original: 'x'.repeat(MAX_RESULT) }]),
    { code: 'AI_FAILED' });
  await ledger.storePart(owner, jobId, 0, first.digest, cues);
  const pieces = [...db.rows.values()].filter(v => v.payload);
  assert.ok(pieces.length > 1);
  for (const part of pieces) {
    assert.ok(part.payload.byteLength < 1024 * 1024);
    assert.ok(!Buffer.from(part.payload).includes(sample[0].original));
  }
  const again = reopen();
  await again.initialize(true);
  assert.deepEqual(await again.result(owner, jobId, 0), { cues });
  await assert.rejects(again.result(other, jobId, 0), { code: 'NOT_FOUND' });
  pieces[1].payload[0] ^= 1;
  await assert.rejects(again.result(owner, jobId, 0), { code: 'UNAVAILABLE' });
  tick(RESULT_MS);
  db.failCleanup = true;
  await assert.rejects(ledger.sweep(), /Cleanup interrupted/);
  await assert.rejects(again.result(owner, jobId, 0), { code: 'EXPIRED' });
  db.failCleanup = false;
  await ledger.sweep();
  assert.ok(![...db.rows.values()].some(v => v.payload));
  assert.equal((await again.start(owner, input)).state, 'completed');
  assert.equal(await ledger.compensate(owner, jobId, 'ticket-1'), true);
  assert.equal(await again.compensate(owner, jobId, 'ticket-2'), false);
  assert.equal((await ledger.account(owner)).availableMinutes, 30);
});
