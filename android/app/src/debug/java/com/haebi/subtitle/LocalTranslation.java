package com.haebi.subtitle;

import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.common.model.DownloadConditions;
import com.google.mlkit.common.model.RemoteModelManager;
import com.google.mlkit.nl.translate.TranslateLanguage;
import com.google.mlkit.nl.translate.TranslateRemoteModel;
import com.google.mlkit.nl.translate.Translation;
import com.google.mlkit.nl.translate.Translator;
import com.google.mlkit.nl.translate.TranslatorOptions;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Runs subtitle text through installed models. Downloads require an explicit preparation action. */
final class LocalTranslation implements AutoCloseable {
    private final Translator translator;

    private LocalTranslation(JSONObject settings) {
        translator = Translation.getClient(options(settings));
    }

    static Task<Void> download(JSONObject settings) {
        Translator client = Translation.getClient(options(settings));
        try {
            return client.downloadModelIfNeeded(new DownloadConditions.Builder().requireWifi().build())
                    .addOnCompleteListener(result -> client.close());
        } catch (RuntimeException error) {
            client.close();
            throw error;
        }
    }

    static Task<Boolean> isReady(JSONObject settings) {
        requirePair(settings);
        RemoteModelManager manager = RemoteModelManager.getInstance();
        List<Task<Boolean>> checks = new ArrayList<>(2);
        for (String language : new String[]{settings.optString("sourceLanguage"), settings.optString("targetLanguage")}) {
            if (!TranslateLanguage.ENGLISH.equals(language)) {
                checks.add(manager.isModelDownloaded(new TranslateRemoteModel.Builder(language).build()));
            }
        }
        return Tasks.<Boolean>whenAllSuccess(checks).continueWith(Runnable::run, results ->
                results.getResult().stream().allMatch(Boolean.TRUE::equals));
    }

    static LocalTranslation open(JSONObject settings, OpenAiClient.Cancellation token) throws IOException {
        if (!await(isReady(settings), token)) {
            throw new IOException("기기 번역 언어 모델이 필요합니다. 언어 모델을 다운로드한 뒤 번역을 다시 시도해 주세요.");
        }
        return new LocalTranslation(settings);
    }

    JSONArray translate(JSONArray batch, OpenAiClient.Cancellation token) throws IOException, JSONException {
        JSONArray translated = new JSONArray();
        for (int i = 0; i < batch.length(); i++) {
            token.check();
            JSONObject cue = new JSONObject(batch.getJSONObject(i).toString());
            String result = await(translator.translate(cue.getString("original")), token);
            if (result == null || result.trim().isEmpty()) {
                throw new IOException("번역 결과가 비어 있습니다. 원문 자막은 유지됩니다.");
            }
            translated.put(cue.put("translated", result));
        }
        return translated;
    }

    @Override public void close() { translator.close(); }

    private static TranslatorOptions options(JSONObject settings) {
        requirePair(settings);
        return new TranslatorOptions.Builder().setSourceLanguage(settings.optString("sourceLanguage"))
                .setTargetLanguage(settings.optString("targetLanguage")).build();
    }

    private static void requirePair(JSONObject settings) {
        if (!AppSettings.supportsLocalTranslation(settings.optString("sourceLanguage"), settings.optString("targetLanguage"))) {
            throw new IllegalArgumentException("기기 번역은 한국어, 영어, 일본어 중 서로 다른 두 언어를 선택해 주세요.");
        }
    }

    private static <T> T await(Task<T> task, OpenAiClient.Cancellation token) throws IOException {
        for (int second = 0; second < 60; second++) {
            token.check();
            try { return Tasks.await(task, 1, TimeUnit.SECONDS); }
            catch (TimeoutException stillWorking) { /* Check whether the user paused before waiting again. */ }
            catch (ExecutionException error) { throw new IOException("기기 번역을 처리하지 못했습니다. 언어 모델을 확인해 주세요."); }
            catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new java.io.InterruptedIOException(); }
        }
        throw new IOException("기기 번역이 응답하지 않습니다. 번역을 다시 시도해 주세요.");
    }
}
