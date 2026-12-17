import { check, fields, sha256, TimeError, validateId, validateIndex, validateStart } from './policy.mjs';

function status({ state, nextIndex }) {
  return { state, nextIndex };
}

export class Workbench {
  constructor({ ledger, billing, ai, dailyMinutes, perAccountMinutes = dailyMinutes }) {
    check([dailyMinutes, perAccountMinutes].every(n => Number.isSafeInteger(n) && n > 0), 'UNAVAILABLE', 503);
    this.ledger = ledger;
    this.billing = billing;
    this.ai = ai;
    this.dailyMinutes = dailyMinutes;
    this.perAccountMinutes = perAccountMinutes;
    this.active = new Map();
  }

  async run(owner, action, body) {
    check(typeof owner === 'string' && /^[a-f0-9]{64}$/.test(owner), 'AUTH_REQUIRED', 401);
    await this.ledger.sweep(owner);
    if (action === 'account' || action === 'purchase') {
      if (action === 'purchase') {
        check(await this.billing.ready(), 'UNAVAILABLE', 503);
        return { ...await this.billing.purchase(owner, body), salesEnabled: await this.billing.ready() };
      }
      fields(body, []);
      return { ...await this.ledger.account(owner), salesEnabled: await this.billing.ready() };
    }
    check(['start', 'chunk', 'result', 'cancel'].includes(action), 'NOT_FOUND', 404);
    validateId(body?.jobId);
    const { jobId, index } = body;
    if (action === 'start') {
      if (Object.keys(body).length === 1) return status(await this.ledger.job(owner, jobId));
      check(await this.billing.ready(), 'UNAVAILABLE', 503);
      const input = validateStart(body);
      const job = await this.ledger.start(owner, input);
      if (job.kind === 'file' || job.state !== 'held') return status(job);
      return this.process(job, 0, job.digest, signal => this.ai.text(job, input.cues, signal));
    }
    if (action === 'cancel') {
      fields(body, ['jobId']);
      const job = await this.ledger.release(owner, jobId);
      this.active.get(owner + jobId)?.controller.abort();
      return status(job);
    }
    validateIndex(index);
    if (action === 'result') {
      fields(body, ['jobId', 'index']);
      return this.ledger.result(owner, jobId, index);
    }
    fields(body, ['jobId', 'index', 'audio']);
    const job = await this.ledger.job(owner, jobId);
    check(job.kind === 'file');
    check(job.state !== 'released' && job.expires > this.ledger.now(), 'EXPIRED', 409);
    check(index < job.chunks && index <= job.nextIndex, 'CONFLICT', 409);
    check(typeof body.audio === 'string' && body.audio.length > 0);
    const bytes = Buffer.from(body.audio, 'base64');
    check(bytes.toString('base64') === body.audio);
    const digest = sha256(bytes);
    if (index < job.nextIndex) {
      check(await this.ledger.partDigest(owner, jobId, index) === digest, 'CONFLICT', 409);
      return status(job);
    }
    return this.process(job, index, digest, signal => this.ai.file(job, index, bytes, signal));
  }

  async process(job, index, digest, work) {
    const { owner, jobId } = job;
    const key = owner + jobId;
    const pending = this.active.get(key);
    if (pending) {
      check(pending.digest === digest && pending.index === index, 'CONFLICT', 409);
      return pending.result;
    }
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(Math.max(1, job.expires - this.ledger.now()));
    const result = this.finish(job, index, digest, AbortSignal.any([controller.signal, deadline]), work);
    this.active.set(key, { controller, digest, index, result });
    try { return await result; }
    finally { this.active.delete(key); }
  }

  async finish(job, index, digest, signal, work) {
    const { owner, jobId } = job;
    let reserved = false;
    try {
      await this.ledger.reserveProvider(owner, job.kind === 'file' ? 30 : job.minutes * 60,
        this.dailyMinutes, this.perAccountMinutes, { jobId, index, digest });
      reserved = true;
      const cues = await work(signal);
      check(!signal.aborted, 'EXPIRED', 409);
      return status(await this.ledger.storePart(owner, jobId, index, digest, cues));
    } catch (error) {
      // A conflicting instance must never release the request that owns the claim.
      if (reserved || error.code === 'RATE_LIMITED') await this.ledger.release(owner, jobId, { index, digest });
      if (signal.aborted) throw new TimeError('EXPIRED', 409);
      if (error instanceof TimeError) throw error;
      throw new TimeError('AI_FAILED', 502);
    }
  }
}
