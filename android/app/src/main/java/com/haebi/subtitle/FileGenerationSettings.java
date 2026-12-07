package com.haebi.subtitle;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.function.Predicate;

/** Defaults for new file jobs. Existing job snapshots and cloud credentials live elsewhere. */
final class FileGenerationSettings {
    static final String UNSET = "unset", LOCAL = "local", PERSONAL = "personal";
    private static final String MODE = "mode", MODEL = "model";

    private final SharedPreferences preferences;
    private final String language;
    private final OfflineModelInstaller installer;

    FileGenerationSettings(Context context) {
        preferences = context.getSharedPreferences("file_generation", Context.MODE_PRIVATE);
        language = context.getResources().getConfiguration().getLocales().get(0).getLanguage();
        installer = new OfflineModelInstaller(context);
    }

    JSONObject status(JSONObject cloud) throws JSONException {
        String mode = preferences.getString(MODE, null);
        if (mode == null) {
            mode = initialMode(cloud.optString("cloudMode"), cloud.optBoolean("hasPersonalKey"));
            persist(MODE, mode);
        }
        OfflineModelCatalog.Spec model = model();
        return new JSONObject().put("mode", mode).put("model", model == null ? JSONObject.NULL :
                new JSONObject().put("id", model.id).put("label", model.title).put("language", model.language)
                        .put("installed", installer.installedModel(model) != null));
    }

    void setMode(String mode) {
        if (!LOCAL.equals(mode) && !PERSONAL.equals(mode))
            throw new IllegalArgumentException("자막 생성 방식을 선택해 주세요.");
        persist(MODE, mode);
    }

    OfflineModelCatalog.Spec model() {
        return chooseModel(preferences.getString(MODEL, ""), language, model -> installer.installedModel(model) != null);
    }

    OfflineModelCatalog.Spec requireInstalledModel() {
        OfflineModelCatalog.Spec model = model();
        if (model == null || installer.installedModel(model) == null)
            throw new IllegalArgumentException("영상에서 말하는 언어의 모델을 먼저 다운로드해 주세요.");
        return model;
    }

    void selectModel(OfflineModelCatalog.Spec model) { persist(MODEL, model.id); }

    private void persist(String key, String value) {
        if (!value.equals(preferences.getString(key, null)) && !preferences.edit().putString(key, value).commit())
            throw new IllegalArgumentException("자막 생성 설정을 저장하지 못했습니다. 다시 시도해 주세요.");
    }

    static String initialMode(String activeCloudMode, boolean hasPersonalKey) {
        return PERSONAL.equals(activeCloudMode) && hasPersonalKey ? PERSONAL : UNSET;
    }

    static OfflineModelCatalog.Spec chooseModel(String id, String language, Predicate<OfflineModelCatalog.Spec> installed) {
        OfflineModelCatalog.Spec recommended = null;
        OfflineModelCatalog.Spec installedFallback = null;
        for (OfflineModelCatalog.Spec model : OfflineModelCatalog.MODELS) {
            if (model.id.equals(id)) return model;
            if (model.language.equals(language)) recommended = model;
            if (installed.test(model) && (installedFallback == null || model.language.equals(language))) installedFallback = model;
        }
        return installedFallback == null ? recommended : installedFallback;
    }

    static void requireCloudMode(String requested, String active) {
        if (requested.isEmpty() || requested.equals(active)) return;
        if (PERSONAL.equals(requested)) throw new IllegalArgumentException("설정에서 개인 OpenAI API 연결을 사용해 주세요.");
        if (CloudAccess.RELAY.equals(requested)) throw new IllegalArgumentException("설정에서 테스트 서버를 연결해 주세요.");
        throw new IllegalArgumentException("클라우드 연결 방식을 확인해 주세요.");
    }
}
