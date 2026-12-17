import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAi } from '../ai.mjs';

const signal = new AbortController().signal;
const m4a = Buffer.from('....ftypM4A ');
const job = { sourceLanguage: 'zh-CN', targetLanguage: 'ko', durationMs: 60_000 };
const pcm = (seconds, fill = 1) => Buffer.alloc(44 + Math.ceil(seconds * 32_000), fill);

function fake({ seconds = 30, fill = 1, malformed = false } = {}) {
  const calls = [];
  const normalize = async () => ({ audio: pcm(seconds, fill) });
  async function request(url, options) {
    calls.push({ url, options });
    if (url.endsWith('transcriptions')) return Response.json({ text: 'Sentence one. Sentence two.' });
    const { subtitles } = JSON.parse(JSON.parse(options.body).input);
    const translations = subtitles.map(({ id, text }) => ({ id: malformed ? 0 : id, translated: '번역 ' + text })).reverse();
    return Response.json({ status: 'completed', output: [{
      type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ translations }) }],
    }] });
  }
  return { calls, ai: openAi({ key: 'test', normalize, request }) };
}

test('transcription is operator-scoped, absolute estimated timestamps and optional translation stay aligned', async () => {
  const { ai, calls } = fake();
  const cues = await ai.file(job, 1, m4a, signal);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(calls[0].options.body.get('model'), 'gpt-transcribe');
  assert.equal(calls[0].options.body.get('languages[]'), 'zh-cn');
  assert.equal(calls[1].url, 'https://api.openai.com/v1/responses');
  const payload = JSON.parse(calls[1].options.body);
  assert.equal(payload.model, 'gpt-6-luna');
  assert.equal(payload.store, false);
  assert.equal(payload.text.format.strict, true);
  assert.equal(JSON.parse(payload.input).targetLanguage, 'ko');
  assert.equal(cues[0].start, 30);
  assert.equal(cues.at(-1).end, 60);
  assert.equal(cues[0].timingAccuracy, 'estimated');
  assert.equal(cues[0].translated, '번역 ' + cues[0].original);
});

test('explicit language hints survive the Android to transcription boundary', async () => {
  const { ai, calls } = fake();
  for (const [sourceLanguage, expected] of [
    ['ko', 'ko'], ['yue', 'yue'], ['cmn', 'cmn'], ['fil', 'fil'], ['ar', 'ar'],
    ['zh-TW', 'zh-tw'], ['zh-HK', 'zh-hk'], ['zh-Hans', 'zh'], ['zh-Hant', 'zh'], ['auto', null],
  ]) {
    await ai.file({ ...job, sourceLanguage, targetLanguage: '' }, 0, m4a, signal);
    assert.equal(calls.at(-1).options.body.get('languages[]'), expected, sourceLanguage);
  }
});

test('duration mismatch is rejected before upstream work, codec padding is trimmed, PCM silence costs no API calls', async () => {
  for (const seconds of [20, 30.201]) {
    const { ai, calls } = fake({ seconds });
    await assert.rejects(ai.file(job, 0, m4a, signal), { code: 'INVALID_REQUEST' });
    assert.equal(calls.length, 0);
  }
  const { ai, calls } = fake({ seconds: 30.125 });
  const cues = await ai.file({ ...job, sourceLanguage: 'auto', targetLanguage: '' }, 0, m4a, signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.body.get('file').size, 44 + 30 * 32_000);
  assert.equal(calls[0].options.body.has('languages[]'), false);
  assert.equal(cues[0].translated, '');
  const silent = fake({ fill: 0 });
  assert.deepEqual(await silent.ai.file(job, 0, m4a, signal), []);
  assert.equal(silent.calls.length, 0);
});

test('translation batches protect original data, order and IDs, incomplete output fails', async () => {
  const cues = Array.from({ length: 125 }, (_, i) => ({ start: i, end: i + 1, original: 'Line ' + i }));
  const { ai, calls } = fake();
  const result = await ai.text(job, cues, signal);
  assert.ok(calls.length > 1);
  assert.equal(result.length, cues.length);
  assert.equal(result[124].translated, '번역 Line 124');
  assert.equal(cues[124].translated, undefined);
  await assert.rejects(fake({ malformed: true }).ai.text(job, cues, signal), { code: 'AI_FAILED' });
});
