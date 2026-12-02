import { cleanCueText, sortSubtitles } from './core.js';

const TIME_LINE_SEPARATOR = /\s+-->\s+/;
const CUE_TIME_TAG_PATTERN = /<\d{1,2}:\d{2}:\d{2}[,.]\d{3}>/g;
const HTML_TAG_PATTERN = /<\/?[^>]+>/g;

export function parseSrt(text) {
  return parseCueBlocks(text);
}

export function parseVtt(text) {
  return parseCueBlocks(text, { skipHeaders: true });
}

export function parseJsonSubtitles(text) {
  const data = JSON.parse(String(text ?? ''));
  return sortSubtitles(readJsonSubtitles(data));
}

export function parseSubtitleFileText(text, fileName = '') {
  const extension = String(fileName).toLowerCase().split('.').pop();
  const content = String(text ?? '').replace(/^\uFEFF/, '').trimStart();

  let subtitles;
  if (extension === 'srt') {
    subtitles = parseSrt(content);
  } else if (extension === 'vtt' || content.startsWith('WEBVTT')) {
    subtitles = parseVtt(content);
  } else if (extension === 'json' || content.startsWith('[') || content.startsWith('{')) {
    try {
      subtitles = parseJsonSubtitles(content);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('JSON 자막 형식을 확인한 뒤 파일을 다시 선택해 주세요.');
    }
  } else {
    throw new Error('지원하지 않는 자막 파일 형식입니다. SRT, VTT, JSON 파일을 선택해 주세요.');
  }

  if (subtitles.length === 0) {
    throw new Error('읽을 수 있는 자막이 없습니다. 자막 내용과 시작·종료 시간을 확인한 뒤 다시 선택해 주세요.');
  }
  return subtitles;
}

// Build once per edit/import, then find the earliest active cue in O(log n), including overlapping intervals.
export function createSubtitleLookup(subtitles) {
  const entries = (subtitles ?? []).flatMap((subtitle, index) => {
    if (!subtitle || subtitle.start == null || subtitle.end == null) return [];
    const start = Number(subtitle.start), end = Number(subtitle.end);
    return Number.isFinite(start) && Number.isFinite(end) && end > start
      ? [{ subtitle, index, start, end }] : [];
  }).sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  const maxEnds = [];
  let maxEnd = -Infinity;
  for (const entry of entries) {
    maxEnd = Math.max(maxEnd, entry.end);
    maxEnds.push(maxEnd);
  }
  return {
    at(currentTime, offsetSeconds = 0) {
      const time = Number(currentTime) - Number(offsetSeconds);
      if (!Number.isFinite(time)) return null;
      let low = 0, high = entries.length;
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2);
        if (maxEnds[mid] > time) high = mid;
        else low = mid + 1;
      }
      const entry = entries[low];
      return entry && entry.start <= time ? { subtitle: entry.subtitle, index: entry.index } : null;
    },
  };
}

export function findActiveSubtitle(subtitles, currentTime, offsetSeconds = 0) {
  return createSubtitleLookup(subtitles).at(currentTime, offsetSeconds)?.subtitle ?? null;
}

export function formatSubtitleForMode(subtitle, mode = 'translated') {
  if (!subtitle) {
    return { primary: '', secondary: '' };
  }

  const original = cleanCueText(subtitle.original ?? subtitle.text);
  const candidate = cleanCueText(subtitle.translated);
  const translated = subtitle.status === 'failed' || ['[번역 실패]', '[번역 불가]'].includes(candidate) ? '' : candidate;

  if (mode === 'original') {
    return {
      primary: original || translated,
      secondary: '',
    };
  }

  if (mode === 'both') {
    const primary = translated || original;
    const secondary = translated && original && translated !== original ? original : '';
    return { primary, secondary };
  }

  return {
    primary: translated || original,
    secondary: '',
  };
}

function parseCueBlocks(text, options = {}) {
  const blocks = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/);
  const subtitles = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0 || shouldSkipVttBlock(lines, options)) {
      continue;
    }

    const timeLineIndex = lines.findIndex((line) => TIME_LINE_SEPARATOR.test(line));
    if (timeLineIndex < 0) {
      continue;
    }

    const timing = parseTimingLine(lines[timeLineIndex]);
    if (!timing) {
      continue;
    }

    const textLines = lines.slice(timeLineIndex + 1);
    const original = normalizeCueText(textLines.join('\n'));
    if (!original) {
      continue;
    }

    subtitles.push({
      start: timing.start,
      end: timing.end,
      original,
      translated: '',
    });
  }

  return sortSubtitles(subtitles);
}

function shouldSkipVttBlock(lines, options) {
  if (!options.skipHeaders) {
    return false;
  }

  const first = lines[0]?.toUpperCase() ?? '';
  return (
    first.startsWith('WEBVTT') ||
    first.startsWith('NOTE') ||
    first === 'STYLE' ||
    first === 'REGION'
  );
}

function parseTimingLine(line) {
  const [startText, endTextWithSettings] = String(line).split(TIME_LINE_SEPARATOR);
  const endText = endTextWithSettings?.trim().split(/\s+/)[0];
  const start = roundSeconds(parseTimestampToSeconds(startText));
  const end = roundSeconds(parseTimestampToSeconds(endText));

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return null;
  }

  return { start, end };
}

function parseTimestampToSeconds(value) {
  const timestamp = String(value ?? '').trim().replace(',', '.');
  if (!/^\d+:\d+(?::\d+)?(?:\.\d+)?$/.test(timestamp)) return NaN;

  const parts = timestamp.split(':');
  const seconds = Number(parts.pop());
  const minutes = Number(parts.pop());
  const hasHours = parts.length === 1;
  const hours = hasHours ? Number(parts[0]) : 0;
  if (seconds >= 60 || (hasHours && minutes >= 60)) return NaN;

  return hours * 3600 + minutes * 60 + seconds;
}

function readJsonSubtitles(data) {
  if (Array.isArray(data)) {
    return data.flatMap((item) => readJsonItem(item, 0));
  }

  if (data && typeof data === 'object') {
    if (Array.isArray(data.subtitles)) {
      return readJsonItem(data, 0);
    }

    for (const key of ['items', 'cues', 'segments']) {
      if (Array.isArray(data[key])) {
        return data[key].flatMap((item) => readJsonItem(item, 0));
      }
    }
  }

  return [];
}

function readJsonItem(item, offsetSeconds) {
  if (!item || typeof item !== 'object') {
    return [];
  }

  if (Array.isArray(item.subtitles)) {
    const nextOffset = toNumber(item.startTime ?? item.extractStart ?? item.start, offsetSeconds);
    return item.subtitles.flatMap((subtitle) => readJsonItem(subtitle, nextOffset));
  }

  const normalized = normalizeJsonSubtitle(item, offsetSeconds);
  return normalized ? [normalized] : [];
}

function normalizeJsonSubtitle(subtitle, offsetSeconds) {
  const localStart = toNumber(subtitle.start ?? subtitle.from ?? subtitle.begin, NaN);
  const localEnd = toNumber(subtitle.end ?? subtitle.to ?? subtitle.finish, NaN);

  const start = roundSeconds(offsetSeconds + localStart);
  const end = roundSeconds(offsetSeconds + localEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;

  const originalText = subtitle.original ?? subtitle.text ?? subtitle.content;
  const translatedText = subtitle.translated ?? subtitle.translation;
  const original = typeof originalText === 'string' ? cleanCueText(originalText) : '';
  const translated = typeof translatedText === 'string' ? cleanCueText(translatedText) : '';

  if (!original && !translated) {
    return null;
  }

  return {
    start,
    end,
    original,
    translated,
    ...(subtitle.speaker != null && String(subtitle.speaker).trim() ? { speaker: String(subtitle.speaker).trim() } : {}),
    ...(subtitle.speakerScope != null ? { speakerScope: subtitle.speakerScope } : {}),
    ...(subtitle.timingAccuracy ? { timingAccuracy: subtitle.timingAccuracy } : {}),
  };
}

function normalizeCueText(text) {
  return cleanCueText(
    String(text ?? '')
      .replace(CUE_TIME_TAG_PATTERN, '')
      .replace(HTML_TAG_PATTERN, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>'),
  );
}

function toNumber(value, fallback) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function roundSeconds(value) {
  return Math.round(Number(value) * 1000) / 1000;
}
