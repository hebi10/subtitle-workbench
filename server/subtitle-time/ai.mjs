import { TRANSLATION_FORMAT, TRANSLATION_INSTRUCTIONS, translationResponse } from '../review-relay/validation.mjs';
import { CHUNK_MS, check, TimeError } from './policy.mjs';

const OPENAI = 'https://api.openai.com/v1';
const PCM_PER_MS = 32; // mono, 16 kHz signed 16-bit little endian
const WAV_HEADER = 44;
const SEGMENTER = new Intl.Segmenter('und', { granularity: 'grapheme' });

// gpt-transcribe returns text, not word alignments. Keep offsets absolute and
// label the weighted sentence estimates so the editor can expose their limits.
function estimate(text, offset, duration) {
  const parts = [];
  let current = '';
  let size = 0;
  for (const { segment } of SEGMENTER.segment(text)) {
    current += segment;
    size++;
    if (/[.!?。！？؟।\n]/u.test(segment) || (size >= 35 && /\s/u.test(segment)) || size >= 46) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      size = 0;
    }
  }
  if (current.trim()) parts.push(current.trim());
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  let passed = 0;
  return parts.map(original => {
    const start = offset + Math.round(duration * passed / total);
    passed += original.length;
    const end = offset + Math.round(duration * passed / total);
    check(end > start, 'AI_FAILED', 502);
    return { start: start / 1000, end: end / 1000, original, translated: '', timingAccuracy: 'estimated' };
  });
}

// Shared by the M4A processor and the operator's pinned PCM fixture. The
// Android service below exposes only file() and text(), never this PCM input.
export function openAiWav({ key, request, onUsage }) {
  check(typeof key === 'string' && key && typeof request === 'function', 'UNAVAILABLE', 503);

  async function send(path, body, signal) {
    const headers = { Authorization: 'Bearer ' + key };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    try {
      const response = await request(OPENAI + path, {
        method: 'POST', headers, body, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]),
      });
      const checkLanguage = (response.status === 400 || response.status === 422) &&
        body instanceof FormData && body.has('languages[]');
      if (!response.ok && !checkLanguage) {
        await response.body?.cancel();
        throw new TimeError('AI_FAILED', 502);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        check(size <= 1024 * 1024, 'AI_FAILED', 502);
        chunks.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (checkLanguage) {
        if (/^languages?(?:\[\d*\]|\.\d+)?$/.test(data?.error?.param)) {
          throw new TimeError('UNSUPPORTED_LANGUAGE', 422);
        }
        throw new TimeError('AI_FAILED', 502);
      }
      if (onUsage) {
        const usage = data?.usage;
        const number = value => Number.isFinite(value) ? value : null;
        onUsage(path, path === '/audio/transcriptions'
          ? { seconds: usage?.type === 'duration' ? number(usage.seconds) : null }
          : { inputTokens: number(usage?.input_tokens), outputTokens: number(usage?.output_tokens),
              cachedTokens: number(usage?.input_tokens_details?.cached_tokens) });
      }
      return data;
    } catch (error) {
      if (error instanceof TimeError && error.code === 'UNSUPPORTED_LANGUAGE') throw error;
      throw new TimeError('AI_FAILED', 502);
    }
  }

  async function text(job, cues, signal) {
    const out = [];
    for (let cursor = 0; cursor < cues.length;) {
      signal.throwIfAborted();
      const batch = [];
      let size = 0;
      while (cursor < cues.length && batch.length < 60 && size + cues[cursor].original.length <= 3200) {
        const cue = cues[cursor++];
        size += cue.original.length;
        batch.push(cue);
      }
      check(batch.length > 0, 'AI_FAILED', 502);
      const subtitles = batch.map((cue, id) => ({ id, text: cue.original }));
      const response = await send('/responses', JSON.stringify({
        model: 'gpt-6-luna', store: false, max_output_tokens: 8192,
        reasoning: { effort: 'low' }, text: { verbosity: 'low', format: TRANSLATION_FORMAT },
        instructions: TRANSLATION_INSTRUCTIONS, input: JSON.stringify({ targetLanguage: job.targetLanguage, subtitles }),
      }), signal);
      try {
        const validated = translationResponse(response, batch.length);
        const { translations } = JSON.parse(validated.output_text);
        const byId = new Map(translations.map(item => [item.id, item.translated.trim()]));
        batch.forEach((cue, id) => {
          const translated = byId.get(id);
          check(translated && translated !== '[번역 불가]', 'AI_FAILED', 502);
          out.push({ ...cue, translated });
        });
      } catch {
        throw new TimeError('AI_FAILED', 502);
      }
    }
    return out;
  }

  async function transcribe(job, audio, offset, duration, signal) {
    const form = new FormData();
    form.set('file', new Blob([audio], { type: 'audio/wav' }), 'part.wav');
    form.set('model', 'gpt-transcribe');
    form.set('response_format', 'json');
    // Script (Hans/Hant) is a writing choice, not a spoken regional locale.
    // Preserve explicit ISO 639-3 and regional hints. Only auto omits the hint.
    const source = job.sourceLanguage;
    if (source !== 'auto') {
      form.set('languages[]', ['zh-Hans', 'zh-Hant'].includes(source) ? 'zh' : source.toLowerCase());
    }
    const response = await send('/audio/transcriptions', form, signal);
    check(typeof response?.text === 'string' && response.text.length <= 4096, 'AI_FAILED', 502);
    const cues = estimate(response.text, offset, duration);
    return job.targetLanguage && cues.length ? text(job, cues, signal) : cues;
  }

  return { text, transcribe };
}

export function openAi({ key, normalize, request }) {
  check(typeof normalize === 'function', 'UNAVAILABLE', 503);
  const { text, transcribe } = openAiWav({ key, request });

  async function file(job, index, bytes, signal) {
    const offset = index * CHUNK_MS;
    const duration = Math.min(CHUNK_MS, job.durationMs - offset);
    check(duration > 0 && bytes.toString('ascii', 4, 8) === 'ftyp');
    let audio;
    try {
      ({ audio } = await normalize(new File([bytes], 'part.m4a', { type: 'audio/mp4' }), duration / 1000, signal));
    } catch (error) {
      if (error?.status >= 500) throw new TimeError('UNAVAILABLE', 503);
      throw new TimeError('INVALID_REQUEST', 422);
    }
    // Match decoded PCM, allowing only AAC frame padding. Never forward that
    // padding or accept a caller-supplied duration as the sole source of truth.
    const actual = (audio.length - WAV_HEADER) / PCM_PER_MS;
    check(actual > 0 && Math.abs(actual - duration) <= 200);
    if (actual > duration) {
      audio = audio.subarray(0, WAV_HEADER + duration * PCM_PER_MS);
      audio.writeUInt32LE(audio.length - 8, 4);
      audio.writeUInt32LE(audio.length - WAV_HEADER, 40);
    }
    if (!audio.subarray(WAV_HEADER).some(sample => sample !== 0)) return [];
    return transcribe(job, audio, offset, duration, signal);
  }

  return { text, file };
}
