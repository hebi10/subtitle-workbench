import test from 'node:test';
import assert from 'node:assert/strict';
import { openAi, openAiWav } from '../ai.mjs';
import { checkSample, report, speechCheck } from '../speech-check.mjs';

const words = 'One zero zero zero one. Nine oh two one oh. 01803.';
const digits = '일공공공일 구영이일영 ０１８０３';

test('speech check requires explicit opt-in, an operator key and the pinned Vosk recording', async () => {
  let calls = 0;
  const request = () => { calls++; };
  const file = import.meta.filename;
  await assert.rejects(speechCheck([file], 'fixture', request));
  await assert.rejects(speechCheck(['--live', file], '', request));
  await assert.rejects(speechCheck(['--live', file], 'fixture', request));
  assert.throws(() => checkSample(Buffer.alloc(265914)));
  assert.equal(calls, 0);
});

test('only the prepared audio path uses WAV, the Android endpoint still rejects WAV uploads', async () => {
  const requests = [];
  const usage = {};
  async function request(url, options) {
    requests.push(url);
    if (url.endsWith('transcriptions')) {
      assert.equal(options.body.get('languages[]'), 'en');
      assert.equal(options.body.get('file').type, 'audio/wav');
      return Response.json({ text: words, usage: { type: 'duration', seconds: 8.5, raw: 'private' } });
    }
    const payload = JSON.parse(options.body);
    assert.equal(payload.store, false);
    const { subtitles, targetLanguage } = JSON.parse(payload.input);
    assert.equal(targetLanguage, 'ko');
    const translations = subtitles.map(({ id }) => ({ id, translated: digits.split(' ')[id] }));
    return Response.json({ status: 'completed', output_text: JSON.stringify({ translations }),
      usage: { input_tokens: 1500, output_tokens: 50, input_tokens_details: { cached_tokens: 1000 } } });
  }
  const audio = Buffer.from('RIFF....WAVE');
  const job = { sourceLanguage: 'en', targetLanguage: 'ko', durationMs: 8500 };
  const signal = new AbortController().signal;
  const ai = openAi({ key: 'fixture', request, normalize: assert.fail });
  await assert.rejects(ai.file(job, 0, audio, signal), { code: 'INVALID_REQUEST' });
  const wav = openAiWav({ key: 'fixture', request, onUsage: (path, fields) => { usage[path] = fields; } });
  const cues = await wav.transcribe(job, audio, 0, 8500, signal);
  assert.deepEqual(requests, ['https://api.openai.com/v1/audio/transcriptions', 'https://api.openai.com/v1/responses']);
  assert.deepEqual(usage['/audio/transcriptions'], { seconds: 8.5 });
  assert.deepEqual(usage['/responses'], { inputTokens: 1500, outputTokens: 50, cachedTokens: 1000 });
  const summary = report(cues, usage);
  assert.equal(summary.sourceDigitEdits, 0);
  assert.equal(summary.koreanDigitEdits, 0);
  assert.equal(summary.digitsPreserved, true);
  assert.equal(summary.estimatedUSD.transcription, 0.0006375);
  assert.equal(summary.estimatedUSD.translation, 0.000085);
  assert.equal(summary.estimatedUSD.total, 0.0007225);
  assert.doesNotMatch(JSON.stringify(summary), /private|One zero|일공공|fixture/);
});

test('wrong or empty numbers fail independently of usage, missing billing data stays unknown', () => {
  const summary = report([{ original: words, translated: '10001-90210-01830' }], {
    '/audio/transcriptions': { seconds: null },
    '/responses': { inputTokens: 2, outputTokens: 1, cachedTokens: 3 },
  });
  assert.equal(summary.sourceDigitEdits, 0);
  assert.equal(summary.koreanDigitEdits, 2);
  assert.equal(summary.digitsPreserved, false);
  assert.deepEqual(summary.estimatedUSD, { transcription: null, translation: null, total: null });
  assert.equal(report([], {}).digitsPreserved, false);
  assert.equal(report([{ original: 'one', translated: '일' }], {}).sourceDigitEdits, 14);
});
