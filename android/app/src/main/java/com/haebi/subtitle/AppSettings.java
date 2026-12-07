package com.haebi.subtitle;

import org.json.JSONException;
import org.json.JSONObject;

/** Only global defaults are migrated. Persisted jobs keep their original model until explicitly changed. */
final class AppSettings {
    static final String DEFAULT_TRANSLATION_MODEL = "gpt-6-luna";
    static final String DEFAULT_TRANSCRIPTION_MODEL = "whisper-1";
    static final long TEXT_TRANSCRIPTION_CHUNK_MS = 30_000L;
    static final String LOCAL = "local";
    static final String PERSONAL = "personal";
    static final String NONE = "none";
    static long chunkMs(String model) { return "gpt-transcribe".equals(model) ? TEXT_TRANSCRIPTION_CHUNK_MS : JobStore.CHUNK_MS; }
    static String transcriptionModel(JSONObject settings) {
        String model = settings.optString("sttModel", DEFAULT_TRANSCRIPTION_MODEL).trim();
        if (!model.equals("whisper-1") && !model.equals("gpt-transcribe") && !model.equals("gpt-4o-transcribe-diarize"))
            throw new IllegalArgumentException("지원하지 않는 음성 인식 모델입니다.");
        return model;
    }
    private AppSettings() {}

    static String transcriptionEngine(JSONObject settings) {
        String engine = settings.optString("transcriptionEngine", PERSONAL);
        if (!LOCAL.equals(engine) && !PERSONAL.equals(engine)) {
            throw new IllegalArgumentException("음성 인식 방식을 확인해 주세요.");
        }
        return engine;
    }

    static String translationEngine(JSONObject settings) {
        String engine = settings.optString("translationEngine", settings.optBoolean("translate", true) ? PERSONAL : NONE);
        if (!LOCAL.equals(engine) && !PERSONAL.equals(engine) && !NONE.equals(engine)) {
            throw new IllegalArgumentException("번역 방식을 확인해 주세요.");
        }
        return engine;
    }

    static boolean requiresCloud(JSONObject settings) {
        return PERSONAL.equals(transcriptionEngine(settings)) || PERSONAL.equals(translationEngine(settings));
    }

    static boolean supportsLocalTranslation(String source, String target) {
        return !source.equals(target) && source.matches("ko|en|ja") && target.matches("ko|en|ja");
    }

    static void requireCloudTranscription(JSONObject settings) {
        if (!PERSONAL.equals(transcriptionEngine(settings))) {
            throw new IllegalArgumentException("기기 음성 인식은 로컬 AI에서 시작해 주세요.");
        }
    }

    static JSONObject checked(JSONObject settings) throws JSONException {
        String source = settings.optString("sourceLanguage", "auto");
        String target = settings.optString("targetLanguage", "ko");
        String model = settings.optString("translationModel", DEFAULT_TRANSLATION_MODEL).trim();
        if (!source.matches("auto|[a-z]{2,3}") || !target.matches("[a-z]{2,3}") || !model.matches("[A-Za-z0-9_.:-]{1,100}"))
            throw new IllegalArgumentException("언어와 번역 모델 설정을 확인해 주세요.");
        String translation = translationEngine(settings);
        if (LOCAL.equals(translation) && !supportsLocalTranslation(source, target)) {
            throw new IllegalArgumentException("기기 번역을 사용하려면 한국어, 영어, 일본어 중 서로 다른 두 언어를 선택해 주세요.");
        }
        JSONObject checked = new JSONObject().put("sourceLanguage", source).put("targetLanguage", target)
                .put("sttModel", transcriptionModel(settings)).put("translationModel", model)
                .put("translate", !NONE.equals(translation));
        // Old clients still update their translate checkbox without writing engine fields.
        if (settings.has("translationEngine")) checked.put("translationEngine", translation);
        if (settings.has("transcriptionEngine")) checked.put("transcriptionEngine", transcriptionEngine(settings));
        CloudJobDestination.copy(settings, checked);
        return checked;
    }

    static JSONObject upgrade(JSONObject settings) throws JSONException {
        JSONObject result = checked(settings);
        if ("gpt-5.5".equals(result.getString("translationModel")))
            result.put("translationModel", DEFAULT_TRANSLATION_MODEL);
        return result;
    }
}
