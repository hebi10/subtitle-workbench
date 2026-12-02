package com.haebi.subtitle;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.BreakIterator;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Microphone turns have estimated timings; they never claim word-level sync. */
final class OnDeviceCueDraft {
    private static final int MAX_LINE_CODE_POINTS = 72;
    private final JSONArray cues = new JSONArray();
    private long lastEndMs;

    int size() { return cues.length(); }

    boolean add(String transcript, long fromMs, long toMs) throws JSONException {
        String text = clean(transcript);
        if (text.isEmpty()) return false;
        if (text.length() > 10000) throw new IllegalArgumentException("한 구간의 자막이 너무 깁니다.");
        long from = Math.max(lastEndMs, Math.max(0, fromMs));
        long end = Math.max(from + 200, toMs);
        append(text, from, end);
        return true;
    }

    int addCloudTranscript(String transcript, Locale language, long fromMs, long toMs) throws JSONException {
        String text = clean(transcript);
        if (text.isEmpty()) return 0;
        long from = Math.max(lastEndMs, Math.max(0, fromMs));
        long duration = toMs - from;
        List<String> lines = lines(text, language);
        if (duration < lines.size()) throw new IllegalArgumentException("녹음 시간이 자막을 나누기에 너무 짧습니다.");

        int totalLength = lines.stream().mapToInt(line -> line.codePointCount(0, line.length())).sum();
        int consumed = 0;
        long start = from;
        for (int i = 0; i < lines.size(); i++) {
            String line = lines.get(i);
            consumed += line.codePointCount(0, line.length());
            long end = from + Math.round(duration * ((double) consumed / totalLength));
            // Reserve at least one millisecond for every remaining SRT cue.
            end = Math.min(toMs - (lines.size() - i - 1), Math.max(start + 1, end));
            append(line, start, end);
            start = end;
        }
        return lines.size();
    }

    private static List<String> lines(String text, Locale language) {
        BreakIterator sentences = BreakIterator.getSentenceInstance(language);
        sentences.setText(text);
        List<String> lines = new ArrayList<>();
        for (int start = sentences.first(), end = sentences.next(); end != BreakIterator.DONE;
             start = end, end = sentences.next()) {
            String remaining = text.substring(start, end).trim();
            int length = remaining.codePointCount(0, remaining.length());
            while (length > MAX_LINE_CODE_POINTS) {
                int limit = remaining.offsetByCodePoints(0, MAX_LINE_CODE_POINTS);
                int space = remaining.lastIndexOf(' ', limit);
                int split = space >= limit / 2 ? space : limit;
                lines.add(remaining.substring(0, split).trim());
                remaining = remaining.substring(split).trim();
                length = remaining.codePointCount(0, remaining.length());
            }
            if (!remaining.isEmpty()) lines.add(remaining);
        }
        return lines;
    }

    private static String clean(String transcript) {
        return transcript == null ? "" : transcript.replaceAll("[\\s\\p{Z}]+", " ").trim();
    }

    private void append(String text, long from, long end) throws JSONException {
        cues.put(new JSONObject().put("start", from / 1000d).put("end", end / 1000d)
                .put("original", text).put("translated", "").put("status", "transcribed")
                .put("timingAccuracy", "estimated"));
        lastEndMs = end;
    }

    String lastLine() {
        return cues.length() == 0 ? "" : cues.optJSONObject(cues.length() - 1).optString("original");
    }

    JSONArray snapshot() throws JSONException { return new JSONArray(cues.toString()); }
}
