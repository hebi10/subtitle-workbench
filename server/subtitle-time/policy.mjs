import { createHash } from 'node:crypto';
import languages from './languages.json' with { type: 'json' };

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const CHUNK_MS = 30_000;
export const MAX_BODY = 2 * 1024 * 1024;
export const MAX_RESULT = 4 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const LANGUAGES = new Set(languages);
const PRODUCTS = new Map(Array.from({ length: 16 }, (_, index) => {
  const minutes = 30 + index * 10;
  return ['subtitle_minutes_' + String(minutes).padStart(3, '0'), minutes];
}));

export class TimeError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function check(ok, code = 'INVALID_REQUEST', status = 400) {
  if (!ok) throw new TimeError(code, status);
}

export function fields(object, allowed) {
  check(object && typeof object === 'object' && !Array.isArray(object));
  check(Object.keys(object).every(key => allowed.includes(key)));
}

export function productMinutes(product) {
  check(PRODUCTS.has(product), 'PRODUCT_MISMATCH');
  return PRODUCTS.get(product);
}

export function validateId(jobId) {
  check(typeof jobId === 'string' && UUID.test(jobId));
}

export function validateIndex(index) {
  check(Number.isSafeInteger(index) && index >= 0 && index < 360);
}

function validateCues(cues, durationMs, minutes) {
  check(Array.isArray(cues) && cues.length > 0 && cues.length <= minutes * 120);
  let total = 0;
  let maxEnd = 0;
  const normalized = cues.map(cue => {
    fields(cue, ['start', 'end', 'original']);
    const { start, end, original } = cue;
    check(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start);
    check(typeof original === 'string' && original.trim() && original.length <= 1024);
    total += original.length;
    maxEnd = Math.max(maxEnd, end);
    return { start, end, original };
  });
  // Bound work by purchased minutes even if a caller compresses caption timestamps.
  check(total <= minutes * 1200 && Math.ceil(maxEnd * 1000 - 1e-7) === durationMs);
  return normalized;
}

export function validateStart(body) {
  fields(body, ['jobId', 'kind', 'fingerprint', 'durationMs', 'minutes', 'sourceLanguage', 'targetLanguage', 'cues']);
  const { jobId, kind, fingerprint, durationMs, minutes, sourceLanguage, targetLanguage } = body;
  validateId(jobId);
  check(kind === 'file' || kind === 'text');
  check(typeof fingerprint === 'string' && HEX.test(fingerprint));
  check(Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= 180 * 60_000);
  check(minutes === Math.ceil(durationMs / 60_000));
  check(sourceLanguage === 'auto' || LANGUAGES.has(sourceLanguage));
  check(LANGUAGES.has(targetLanguage) || (targetLanguage === '' && kind === 'file'));
  check(kind === 'text' || body.cues === undefined);
  const cues = kind === 'text' ? validateCues(body.cues, durationMs, minutes) : undefined;
  const digest = sha256(JSON.stringify([kind, fingerprint, durationMs, sourceLanguage, targetLanguage, cues]));
  const chunks = kind === 'file' ? Math.ceil(durationMs / CHUNK_MS) : 1;
  return { jobId, kind, digest, durationMs, minutes, sourceLanguage, targetLanguage, chunks, cues };
}
