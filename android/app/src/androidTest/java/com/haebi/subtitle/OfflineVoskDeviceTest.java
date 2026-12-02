package com.haebi.subtitle;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import static org.junit.Assert.*;

/** No network, API key, or downloaded AI model is required to verify offline screen entry. */
@RunWith(AndroidJUnit4.class)
public class OfflineVoskDeviceTest {
    @Test public void offlineModelScreenStartsWithoutInstallingOrCallingCloudAI() {
        try (ActivityScenario<OfflineVoskActivity> screen = ActivityScenario.launch(OfflineVoskActivity.class)) {
            screen.onActivity(activity -> {
                View root = activity.findViewById(android.R.id.content);
                assertTrue(hasText(root, "독립 로컬 AI 자막"));
                assertTrue(hasText(root, "선택 모델 다운로드·설치"));
                assertTrue(hasText(root, "영상·오디오 파일 선택"));
                assertTrue(hasText(root, "오프라인 인식은 최대 60분"));
                Button start = findButton(root, "오프라인 음성 인식 시작");
                assertNotNull(start);
                assertFalse(start.isEnabled());
            });
        }
    }

    @Test public void importedOfflineCaptionsCanKeepTheirOriginalMediaUri() throws Exception {
        try (JobStore store = new JobStore(ApplicationProvider.getApplicationContext())) {
            org.json.JSONArray cues = new org.json.JSONArray()
                    .put(new org.json.JSONObject().put("start", 0.5).put("end", 1.7)
                            .put("original", "오프라인 영상 자막").put("translated", "")
                            .put("timingAccuracy", "word"));
            OfflineModelCatalog.Spec model = OfflineModelCatalog.byId("vosk-model-small-ko-0.22");
            String id = store.importOfflineCues("선택한 영상", cues, "content://fixture/offline-file", model, 12_000L);
            try {
                assertEquals("completed", store.get(id).getString("status"));
                assertEquals("content://fixture/offline-file", store.get(id).getString("uri"));
                assertEquals(12_000L, store.get(id).getLong("durationMs"));
                org.json.JSONObject settings = store.get(id).getJSONObject("settings");
                assertEquals("ko", settings.getString("sourceLanguage"));
                assertEquals("vosk-model-small-ko-0.22", settings.getString("_offlineModelId"));
                assertFalse(settings.getBoolean("translate"));
                assertEquals("오프라인 영상 자막", store.cues(id).getJSONObject(0).getString("original"));
            } finally { store.deleteCompleted(id); }
        }
    }

    @Test public void settingsOpensModelManagementWithoutExposingFileActions() {
        Context context = ApplicationProvider.getApplicationContext();
        Intent intent = new Intent(context, OfflineVoskActivity.class)
                .putExtra(OfflineVoskActivity.EXTRA_ENTRY, OfflineVoskActivity.ENTRY_MODELS);
        try (ActivityScenario<OfflineVoskActivity> screen = ActivityScenario.launch(intent)) {
            screen.onActivity(activity -> {
                View root = activity.findViewById(android.R.id.content);
                assertTrue(hasText(root, "로컬 AI 모델 관리"));
                assertTrue(findButton(root, "모델 다운로드").isShown());
                assertFalse(findButton(root, "영상·오디오 파일 선택").isShown());
                assertFalse(findButton(root, "오프라인 음성 인식 시작").isShown());
            });
        }
    }

    @Test public void recreationPreservesPreparedFileAndUnsavedCompletedCaptions() {
        try (ActivityScenario<OfflineVoskActivity> screen = ActivityScenario.launch(OfflineVoskActivity.class)) {
            screen.onActivity(activity -> {
                // Seed the completed transcription boundary without a network model download.
                try {
                    Uri source = Uri.parse("content://fixture/local-rotation");
                    OfflineModelCatalog.Spec model = OfflineModelCatalog.MODELS[0];
                    JSONArray cues = new JSONArray().put(new JSONObject().put("original", "회전 후 보존된 자막"));
                    Class<?> type = Class.forName(OfflineVoskActivity.class.getName() + "$LocalResult");
                    Constructor<?> constructor = type.getDeclaredConstructor(Uri.class, String.class, long.class,
                            OfflineModelCatalog.Spec.class, JSONArray.class);
                    constructor.setAccessible(true);
                    setActivityField(activity, "sourceUri", source);
                    setActivityField(activity, "sourceName", "회전 확인.mp4");
                    setActivityField(activity, "sourceDurationMs", 12_000L);
                    setActivityField(activity, "result", constructor.newInstance(source, "회전 확인.mp4", 12_000L, model, cues));
                } catch (Exception error) { throw new AssertionError(error); }
            });
            screen.recreate();
            screen.onActivity(activity -> {
                View root = activity.findViewById(android.R.id.content);
                assertTrue(hasText(root, "회전 확인.mp4 · 00:00:12"));
                assertTrue(hasText(root, "회전 후 보존된 자막"));
                assertTrue(findButton(root, "자막 저장 및 편집").isEnabled());
                try {
                    Method completion = OfflineVoskActivity.class.getDeclaredMethod("transcriptionFailed", String.class);
                    completion.setAccessible(true);
                    completion.invoke(activity, "새 인식을 중단했습니다.");
                } catch (ReflectiveOperationException error) { throw new AssertionError(error); }
                assertTrue(hasText(root, "회전 후 보존된 자막"));
                assertTrue(hasText(root, "새 인식을 중단했습니다."));
                assertTrue(findButton(root, "자막 저장 및 편집").isEnabled());
            });
        }
    }

    private static void setActivityField(OfflineVoskActivity activity, String name, Object value) throws ReflectiveOperationException {
        Field field = OfflineVoskActivity.class.getDeclaredField(name);
        field.setAccessible(true);
        field.set(activity, value);
    }

    @Test public void importedCaptionsRejectNonDocumentFileSchemes() throws Exception {
        try (JobStore store = new JobStore(androidx.test.core.app.ApplicationProvider.getApplicationContext())) {
            org.json.JSONArray cues = new org.json.JSONArray()
                    .put(new org.json.JSONObject().put("start", 0).put("end", 1)
                            .put("original", "sample").put("translated", ""));
            assertThrows(IllegalArgumentException.class,
                    () -> store.importCues("not allowed", cues, "file:///sdcard/private.mp4"));
        }
    }

    private static boolean hasText(View view, String needle) {
        if (view instanceof TextView && String.valueOf(((TextView) view).getText()).contains(needle)) return true;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) if (hasText(group.getChildAt(i), needle)) return true;
        }
        return false;
    }

    private static Button findButton(View view, String needle) {
        if (view instanceof Button && String.valueOf(((Button) view).getText()).contains(needle)) return (Button) view;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) {
                Button found = findButton(group.getChildAt(i), needle);
                if (found != null) return found;
            }
        }
        return null;
    }
}
