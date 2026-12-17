// Explicit operator check. No download, account, ledger, or microphone access.
// node server/subtitle-time/speech-check.mjs --live /path/to/test.wav
// https://raw.githubusercontent.com/alphacep/vosk-api/4ab9821510b488efb7740094714a130bd3545e90/python/example/test.wav
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { openAiWav } from './ai.mjs';

const SAMPLE_BYTES = 265914;
const SAMPLE_SHA256 = 'dcfea5712c43a43ba7ae8083afb39d36993e5a69c46e88b68aaa72b65cb615bb';
// Three number sequences from the Vosk example grammar. This checks digit
// order, not general translation quality or word-level alignment.
const EXPECTED = '100019021001803';
const DIGITS = new Map('zero one two three four five six seven eight nine'.split(' ').map((word, i) => [word, String(i)]));
DIGITS.set('oh', '0');
DIGITS.set('o', '0');
DIGITS.set('공', '0');
for (const [i, word] of [...'영일이삼사오육칠팔구'].entries()) DIGITS.set(word, String(i));

export function checkSample(audio) {
  if (audio.length !== SAMPLE_BYTES || createHash('sha256').update(audio).digest('hex') !== SAMPLE_SHA256)
    throw new Error('Unexpected sample');
  // The known fixture is 16 kHz mono signed PCM16. Skip optional RIFF metadata.
  for (let p = 12; p + 8 <= audio.length;) {
    const bytes = audio.readUInt32LE(p + 4);
    if (audio.toString('ascii', p, p + 4) === 'data' && bytes > 0 && bytes <= 30 * 32000 && p + 8 + bytes <= audio.length)
      return bytes / 32000;
    p += 8 + bytes + bytes % 2;
  }
  throw new Error('Invalid sample');
}

function digits(text) {
  const words = text.normalize('NFKC').toLowerCase().match(/[a-z]+|[가-힣]|\d/g) || [];
  return words.map(word => DIGITS.get(word) ?? (/\d/.test(word) ? word : '')).join('');
}

function edits(value) {
  let row = Array.from({ length: EXPECTED.length + 1 }, (_, i) => i);
  for (const digit of value) {
    const next = [row[0] + 1];
    for (let i = 0; i < EXPECTED.length; i++)
      next.push(Math.min(row[i + 1] + 1, next[i] + 1, row[i] + Number(digit !== EXPECTED[i])));
    row = next;
  }
  return row.at(-1);
}

// 2026-12-17, USD at Standard rates, before taxes or account-specific terms.
// https://developers.openai.com/api/docs/models/gpt-transcribe
// https://developers.openai.com/api/docs/pricing/
const usd = value => Number(value.toFixed(10));
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function report(cues, usage) {
  const source = digits(cues.map(cue => cue.original).join(' '));
  const korean = digits(cues.map(cue => cue.translated).join(' '));
  const audio = usage['/audio/transcriptions'];
  const text = usage['/responses'];
  const seconds = Number.isFinite(audio?.seconds) && audio.seconds > 0 && audio.seconds <= 30 ? audio.seconds : null;
  const inputTokens = count(text?.inputTokens);
  const cachedTokens = count(text?.cachedTokens);
  const outputTokens = count(text?.outputTokens);
  const transcription = seconds === null ? null : usd(seconds * 0.0045 / 60);
  const translation = inputTokens > 0 && cachedTokens !== null && cachedTokens <= inputTokens && outputTokens > 0
    ? usd(((inputTokens - cachedTokens) * 0.10 + cachedTokens * 0.01 + outputTokens * 0.50) / 1_000_000) : null;
  const total = transcription !== null && translation !== null ? usd(transcription + translation) : null;
  return {
    expectedDigits: EXPECTED.length, sourceDigitEdits: edits(source), koreanDigitEdits: edits(korean),
    digitsPreserved: source.length > 0 && source === korean,
    usage: { seconds, inputTokens, cachedTokens, outputTokens },
    estimatedUSD: { transcription, translation, total },
  };
}

export async function speechCheck(args, key, request) {
  if (args.length !== 2 || args[0] !== '--live' || !args[1] || !key || /\s/.test(key))
    throw new Error('Explicit --live, the Vosk WAV path and SUBTITLE_TIME_OPENAI_KEY are required.');
  const file = await open(args[1], 'r');
  let audio;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== SAMPLE_BYTES) throw new Error('Unexpected file');
    audio = await file.readFile();
  } finally { await file.close(); }
  const sampleSeconds = checkSample(audio);
  const usage = {};
  const models = ['gpt-transcribe', 'gpt-6-luna'];
  const client = openAiWav({
    key,
    request(url, options) {
      const model = typeof options.body === 'string' ? JSON.parse(options.body).model : options.body.get('model');
      if (!models.length || model !== models.shift()) throw new Error('Unexpected model or extra request');
      return request(url, options);
    },
    onUsage(path, fields) { usage[path] = fields; },
  });
  const start = Date.now();
  const cues = await client.transcribe({ sourceLanguage: 'en', targetLanguage: 'ko' },
    audio, 0, Math.round(sampleSeconds * 1000), AbortSignal.timeout(150000));
  return { sampleSeconds, elapsedMs: Date.now() - start, ...report(cues, usage) };
}

if (import.meta.main) {
  try {
    const result = await speechCheck(process.argv.slice(2), process.env.SUBTITLE_TIME_OPENAI_KEY, fetch);
    console.log(JSON.stringify(result));
    if (result.sourceDigitEdits || result.koreanDigitEdits || result.estimatedUSD.total === null) process.exitCode = 2;
  } catch {
    console.error('Speech check failed. Verify --live, the pinned WAV, operator key and API access.');
    process.exitCode = 1;
  }
}
