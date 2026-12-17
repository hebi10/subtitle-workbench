package com.haebi.subtitle;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** The WebView may propose a quote, but it cannot select a server, key, model or price. */
final class PaidSettings {
    static final boolean ENABLED = !(BuildConfig.DEBUG && BuildConfig.LEGACY_REGRESSION);
    private static final Set<String> LANGUAGES = new HashSet<>(Arrays.asList(BuildConfig.TIME_LANGUAGES.split(" ")));
    private PaidSettings() {}

    static boolean allowed(String method) {
        switch (method) {
            case "status": case "playUpdate": case "timeCheckUpdate": case "timeSheet":
            case "setAdScreen": case "openAdPrivacyOptions": case "openPrivacyPolicy":
            case "getSubscriptionOptions": case "restoreSubscription": case "buySubscription": case "manageSubscription":
            case "getSettings": case "setSettings": case "clearKey": case "clearReviewRelay": case "timeClearModels":
            case "timeLogin": case "timeRefresh": case "timeBuy": case "timeLogout": case "timeDelete":
            case "pickFileDraft": case "pickVideoFolder": case "searchVideoFolder":
            case "selectFolderFileDraft": case "selectRecentFileDraft": case "saveFileDraftChoices":
            case "startFileDraft": case "timeTranslate": case "timeCancel": case "resume": case "pause":
            case "cancelPrepared": case "loadJob": case "saveCues": case "deleteJob":
            case "importSubtitles": case "importCues": case "export":
            case "closeInlinePreview": case "openInlinePreview": case "preview": return true;
            default: return false;
        }
    }

    static boolean isPaid(JSONObject settings) {
        return settings != null && "paid".equals(settings.optString("transcriptionEngine"));
    }

    static int minutes(long durationMs) {
        if (durationMs <= 0 || durationMs > JobStore.MAX_DURATION_MS)
            throw new IllegalArgumentException("길이를 확인할 수 있는 180분 이내의 파일을 선택해 주세요.");
        return (int) ((durationMs + 59_999L) / 60_000L);
    }

    static boolean supported(String source, String target) {
        return ("auto".equals(source) || LANGUAGES.contains(source)) && LANGUAGES.contains(target);
    }

    static JSONObject defaults(JSONObject input) throws JSONException {
        String source = input.optString("sourceLanguage", "auto");
        String target = input.optString("targetLanguage", "ko");
        boolean translate = input.optBoolean("translate", false);
        if (!supported(source, target)) throw new IllegalArgumentException("목록에서 지원하는 언어를 선택해 주세요.");
        return new JSONObject().put("sourceLanguage", source).put("targetLanguage", target)
                .put("translate", translate).put("translationEngine", translate ? "paid" : "none")
                .put("transcriptionEngine", "paid").put("sttModel", "gpt-transcribe");
    }

    static JSONObject job(JSONObject input, String owner, long durationMs, int quoted, boolean text) throws JSONException {
        if (!owner.matches("[a-f0-9]{64}")) throw new IllegalArgumentException("Google 계정으로 로그인해 주세요.");
        if (minutes(durationMs) != quoted) throw new IllegalArgumentException("예상 시간이 달라졌습니다. 사용할 시간을 다시 확인해 주세요.");
        JSONObject settings = defaults(input);
        if (text && !settings.getBoolean("translate")) throw new IllegalArgumentException("번역할 언어를 선택해 주세요.");
        return settings.put("accountId", owner).put("minutes", quoted).put("kind", text ? "text" : "file");
    }

    static long duration(JSONArray cues) throws JSONException {
        double end = 0;
        int size = 0;
        for (int i = 0; i < cues.length(); i++) {
            JSONObject cue = cues.getJSONObject(i);
            String line = cue.getString("original");
            if (line.trim().isEmpty() || line.length() > 1024 || !(cue.getDouble("start") >= 0)
                    || !(cue.getDouble("end") > cue.getDouble("start")))
                throw new IllegalArgumentException("자막 시간과 원문을 확인해 주세요. 한 줄에 최대 1,024자까지 번역할 수 있습니다.");
            end = Math.max(end, cue.getDouble("end"));
            size += line.length();
        }
        long duration = (long) Math.ceil(end * 1000 - 1e-7);
        int count = minutes(duration);
        if (cues.length() > count * 120 || size > count * 1200)
            throw new IllegalArgumentException("자막 분량이 많아 이용 시간을 계산할 수 없습니다. 파일을 나눠 주세요.");
        return duration;
    }

    static JSONArray source(JSONArray cues) throws JSONException {
        JSONArray wire = new JSONArray();
        for (int i = 0; i < cues.length(); i++) {
            JSONObject cue = cues.getJSONObject(i);
            wire.put(new JSONObject().put("start", cue.getDouble("start")).put("end", cue.getDouble("end"))
                    .put("original", cue.getString("original")));
        }
        return wire;
    }

    static JSONArray merge(JSONArray local, JSONArray translated) throws JSONException {
        String mismatch = "번역된 자막과 원본이 일치하지 않습니다. 같은 작업에서 결과를 다시 확인해 주세요.";
        if (local.length() != translated.length()) throw new IllegalArgumentException(mismatch);
        JSONArray output = new JSONArray();
        for (int i = 0; i < local.length(); i++) {
            JSONObject original = local.getJSONObject(i), item = translated.getJSONObject(i);
            if (original.getDouble("start") != item.getDouble("start") || original.getDouble("end") != item.getDouble("end")
                    || !original.getString("original").equals(item.getString("original")) || item.optString("translated").trim().isEmpty())
                throw new IllegalArgumentException(mismatch);
            output.put(new JSONObject(original.toString()).put("translated", item.getString("translated")).put("status", "success"));
        }
        return output;
    }
}
