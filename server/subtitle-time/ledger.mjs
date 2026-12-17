import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { check, MAX_RESULT, productMinutes, sha256 } from './policy.mjs';

export const HOLD_MS = 30 * 60_000;
export const RESULT_MS = 24 * 60 * 60_000;

const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA temp_store = MEMORY;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS purchases (
    digest TEXT PRIMARY KEY, owner TEXT NOT NULL, product TEXT NOT NULL,
    token TEXT, createdAt INTEGER NOT NULL, retryAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending ON purchases(retryAt) WHERE token IS NOT NULL;
  CREATE TABLE IF NOT EXISTS voids (digest TEXT PRIMARY KEY, createdAt INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS jobs (
    owner TEXT, jobId TEXT, digest TEXT NOT NULL, kind TEXT NOT NULL, durationMs INTEGER NOT NULL,
    minutes INTEGER NOT NULL, sourceLanguage TEXT NOT NULL, targetLanguage TEXT NOT NULL,
    chunks INTEGER NOT NULL, nextIndex INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('held','completed','released')), PRIMARY KEY(owner,jobId)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS expires ON jobs(expires);
  CREATE TABLE IF NOT EXISTS parts (
    owner TEXT, jobId TEXT, part INTEGER, digest TEXT NOT NULL,
    result TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(owner,jobId,part),
    FOREIGN KEY(owner,jobId) REFERENCES jobs(owner,jobId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, owner TEXT NOT NULL, reference TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('credit','hold','spend','release','refund','adjustment')),
    minutes INTEGER NOT NULL CHECK(minutes > 0), createdAt INTEGER NOT NULL, ticket TEXT,
    UNIQUE(owner,reference,type)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS history ON events(owner,id);
  CREATE TABLE IF NOT EXISTS provider_usage (
    day INTEGER, owner TEXT, seconds INTEGER NOT NULL, PRIMARY KEY(day,owner)
  ) STRICT;
`;

// All transitions are synchronous. No network or decoder runs inside a transaction.
export class Ledger {
  constructor(db, key, now = Date.now, initialize = true) {
    check(Buffer.isBuffer(key) && key.length === 32, 'UNAVAILABLE', 503);
    this.db = db;
    this.key = key;
    this.now = now;
    if (!initialize) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get();
      check(exists && this.meta('keyCheck'), 'UNAVAILABLE', 503);
    }
    db.exec(schema);
    const marker = this.meta('keyCheck');
    if (marker) check(this.open('keyCheck', marker) === 'subtitle-time-v1', 'UNAVAILABLE', 503);
    else this.setMeta('keyCheck', this.seal('keyCheck', 'subtitle-time-v1'));
  }

  transaction(change) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  meta(name) {
    return this.db.prepare('SELECT value FROM metadata WHERE name=?').get(name)?.value;
  }

  setMeta(name, value) {
    this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run(name, String(value));
  }

  seal(context, text) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  open(context, encoded) {
    const bytes = Buffer.from(encoded, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  }

  event(owner, reference, type, minutes, ticket = null) {
    this.db.prepare('INSERT INTO events(owner,reference,type,minutes,createdAt,ticket) VALUES(?,?,?,?,?,?)')
      .run(owner, reference, type, minutes, this.now(), ticket);
  }

  balance(owner) {
    // A spend closes a hold. Only a release returns its minutes to the available balance.
    return this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN type IN ('credit','release','adjustment') THEN minutes
                        WHEN type IN ('hold','refund') THEN -minutes ELSE 0 END),0) AS available,
      COALESCE(SUM(CASE WHEN type='hold' THEN minutes
                        WHEN type IN ('release','spend') THEN -minutes ELSE 0 END),0) AS held
      FROM events WHERE owner=?`).get(owner);
  }

  account(owner) {
    const { available, held } = this.balance(owner);
    const history = this.db.prepare('SELECT type,minutes,createdAt FROM events WHERE owner=? ORDER BY id DESC LIMIT 50')
      .all(owner).map(row => ({ ...row }));
    return { accountId: owner, availableMinutes: Math.max(0, available),
      refundOffsetMinutes: Math.max(0, -available), heldMinutes: held, history };
  }

  purchase(owner, product, token) {
    const digest = sha256(token);
    check(!this.db.prepare('SELECT 1 FROM voids WHERE digest=?').get(digest), 'REVOKED', 409);
    const row = this.db.prepare('SELECT * FROM purchases WHERE digest=?').get(digest);
    if (row) {
      check(row.owner === owner, 'ACCOUNT_MISMATCH', 403);
      check(row.product === product, 'PRODUCT_MISMATCH');
    }
    return row;
  }

  grant(owner, product, token) {
    return this.transaction(() => {
      if (this.purchase(owner, product, token)) return false;
      const digest = sha256(token);
      this.db.prepare('INSERT INTO purchases VALUES(?,?,?,?,?,?)')
        .run(digest, owner, product, this.seal(digest, token), this.now(), this.now() + 60_000);
      this.event(owner, digest, 'credit', productMinutes(product));
      return true;
    });
  }

  consumed(token) {
    this.db.prepare('UPDATE purchases SET token=NULL WHERE digest=?').run(sha256(token));
  }

  pending() {
    return this.transaction(() => {
      const rows = this.db.prepare('SELECT * FROM purchases WHERE token IS NOT NULL AND retryAt<=? ORDER BY retryAt LIMIT 100')
        .all(this.now());
      for (const row of rows) {
        this.db.prepare('UPDATE purchases SET retryAt=? WHERE digest=?').run(this.now() + 60_000, row.digest);
        row.token = this.open(row.digest, row.token);
      }
      return rows;
    });
  }

  revoke(token) {
    this.transaction(() => {
      const digest = sha256(token);
      if (!this.db.prepare('INSERT OR IGNORE INTO voids VALUES(?,?)').run(digest, this.now()).changes) return;
      const purchase = this.db.prepare('SELECT * FROM purchases WHERE digest=?').get(digest);
      if (!purchase) return;
      this.consumed(token);
      const { owner, product } = purchase;
      this.event(owner, digest, 'refund', productMinutes(product));
      // Refunds can arrive after time has been spent. Keep the signed balance and block uncovered work.
      for (const job of this.db.prepare("SELECT * FROM jobs WHERE owner=? AND state='held' ORDER BY expires DESC").all(owner)) {
        if (this.balance(owner).available >= 0) break;
        this.releaseHeld(job);
      }
    });
  }

  job(owner, jobId) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE owner=? AND jobId=?').get(owner, jobId);
    check(row, 'NOT_FOUND', 404);
    return row;
  }

  start(owner, input) {
    return this.transaction(() => {
      const { jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage, chunks } = input;
      const found = this.db.prepare('SELECT * FROM jobs WHERE owner=? AND jobId=?').get(owner, jobId);
      if (found) {
        check(found.digest === digest, 'CONFLICT', 409);
        return found;
      }
      check(this.balance(owner).available >= minutes, 'INSUFFICIENT_MINUTES', 402);
      this.db.prepare(`INSERT INTO jobs(owner,jobId,digest,kind,durationMs,minutes,sourceLanguage,targetLanguage,chunks,expires,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,'held')`).run(owner, jobId, digest, kind, durationMs, minutes, sourceLanguage, targetLanguage,
        chunks, this.now() + HOLD_MS);
      this.event(owner, jobId, 'hold', minutes);
      return this.job(owner, jobId);
    });
  }

  releaseHeld({ owner, jobId, minutes }) {
    const changed = this.db.prepare("UPDATE jobs SET state='released', expires=0 WHERE owner=? AND jobId=? AND state='held'")
      .run(owner, jobId);
    if (!changed.changes) return;
    this.event(owner, jobId, 'release', minutes);
    this.db.prepare('DELETE FROM parts WHERE owner=? AND jobId=?').run(owner, jobId);
  }

  release(owner, jobId) {
    return this.transaction(() => {
      this.releaseHeld(this.job(owner, jobId));
      return this.job(owner, jobId);
    });
  }

  partDigest(owner, jobId, index) {
    return this.db.prepare('SELECT digest FROM parts WHERE owner=? AND jobId=? AND part=?').get(owner, jobId, index)?.digest;
  }

  storePart(owner, jobId, index, digest, cues) {
    return this.transaction(() => {
      const job = this.job(owner, jobId);
      check(job.state === 'held' && job.expires > this.now(), 'EXPIRED', 409);
      check(index === job.nextIndex && index < job.chunks, 'CONFLICT', 409);
      const encoded = JSON.stringify({ cues });
      check(Buffer.byteLength(encoded) <= MAX_RESULT, 'AI_FAILED', 502);
      const result = this.seal([owner, jobId, index].join('/'), encoded);
      this.db.prepare('INSERT INTO parts VALUES(?,?,?,?,?,?)').run(owner, jobId, index, digest, result, cues.length);
      const complete = index + 1 === job.chunks;
      if (complete) {
        check(this.db.prepare('SELECT 1 FROM parts WHERE owner=? AND jobId=? AND count>0').get(owner, jobId), 'NO_SPEECH', 422);
        this.event(owner, jobId, 'spend', job.minutes);
      }
      this.db.prepare('UPDATE jobs SET nextIndex=?,state=?,expires=? WHERE owner=? AND jobId=?')
        .run(index + 1, complete ? 'completed' : 'held', this.now() + (complete ? RESULT_MS : HOLD_MS), owner, jobId);
      return this.job(owner, jobId);
    });
  }

  result(owner, jobId, index) {
    const job = this.job(owner, jobId);
    check(job.state !== 'held', 'NOT_READY', 409);
    check(job.state === 'completed' && job.expires > this.now(), 'EXPIRED', 409);
    check(index < job.chunks);
    const part = this.db.prepare('SELECT result FROM parts WHERE owner=? AND jobId=? AND part=?').get(owner, jobId, index);
    check(part, 'UNAVAILABLE', 503);
    return JSON.parse(this.open([owner, jobId, index].join('/'), part.result));
  }

  sweep() {
    const rows = this.db.prepare('SELECT * FROM jobs WHERE expires>0 AND expires<=?').all(this.now());
    for (const { owner, jobId } of rows) this.transaction(() => {
      const job = this.job(owner, jobId);
      if (!job.expires || job.expires > this.now()) return;
      if (job.state === 'held') return this.releaseHeld(job);
      // Leave the terminal job record to prevent late retries charging again.
      this.db.prepare('DELETE FROM parts WHERE owner=? AND jobId=?').run(owner, jobId);
      this.db.prepare('UPDATE jobs SET expires=0 WHERE owner=? AND jobId=?').run(owner, jobId);
    });
  }

  // Provider attempts cost money even if a user cancels. This circuit breaker
  // is independent of the refundable customer balance and survives a restart.
  reserveProvider(owner, seconds, dailyMinutes, perAccountMinutes) {
    const day = Math.floor(this.now() / 86_400_000);
    this.transaction(() => {
      const totals = this.db.prepare(`SELECT COALESCE(SUM(seconds),0) AS total,
        COALESCE(SUM(CASE WHEN owner=? THEN seconds ELSE 0 END),0) AS personal
        FROM provider_usage WHERE day=?`).get(owner, day);
      check(totals.total + seconds <= dailyMinutes * 60 &&
        totals.personal + seconds <= perAccountMinutes * 60, 'RATE_LIMITED', 429);
      this.db.prepare(`INSERT INTO provider_usage VALUES(?,?,?)
        ON CONFLICT(day,owner) DO UPDATE SET seconds=seconds+excluded.seconds`).run(day, owner, seconds);
      this.db.prepare('DELETE FROM provider_usage WHERE day<?').run(day - 1);
    });
  }

  // Offline, operator-only recovery. There is no corresponding HTTP route.
  compensate(owner, jobId, ticket) {
    check(typeof ticket === 'string' && /^[a-zA-Z0-9-]{3,64}$/.test(ticket));
    return this.transaction(() => {
      const job = this.job(owner, jobId);
      check(job.state === 'completed', 'CONFLICT', 409);
      if (this.db.prepare("SELECT 1 FROM events WHERE owner=? AND reference=? AND type='adjustment'").get(owner, jobId)) return false;
      this.event(owner, jobId, 'adjustment', job.minutes, ticket);
      return true;
    });
  }
}
