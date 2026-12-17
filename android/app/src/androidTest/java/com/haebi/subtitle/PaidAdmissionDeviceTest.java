package com.haebi.subtitle;

import android.content.Context;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import static com.haebi.subtitle.EditorialFullWebViewDeviceTest.*;
import static org.junit.Assert.*;

/** Run with the normal debug variant, without accounts, provider credentials or live billing. */
@RunWith(AndroidJUnit4.class)
public class PaidAdmissionDeviceTest {
    private static final String OWNER = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    @Test public void translationSnapshotsSurviveRestartAndCannotOverwriteEdits() throws Exception {
        Context context = JobStoreTest.isolatedDatabaseContext();
        String id = UUID.randomUUID().toString();
        String source;
        try (JobStore store = new JobStore(context)) {
            JSONArray cues = new JSONArray().put(new JSONObject().put("id", 8).put("start", 0).put("end", 3)
                    .put("original", "Hello").put("translated", "기존"));
            source = store.importCues("a.srt", cues);
            long revision = store.get(source).getLong("updatedAt");
            JSONObject settings = PaidSettings.job(new JSONObject().put("translate", true)
                    .put("targetLanguage", "ar"), OWNER, 3000L, 1, true);
            assertThrows(IllegalArgumentException.class, () -> store.createTranslation(id, source, revision - 1, settings));
            store.createTranslation(id, source, revision, settings);
            cues.getJSONObject(0).put("original", "Revised");
            store.saveEdited(source, cues);
            assertTrue(store.claim(id));
            store.progress(id, "translating", 0, null, "번역");
        }
        try (JobStore store = new JobStore(context)) {
            assertTrue(store.claim(id));
            JSONArray snapshot = store.originalCues(id);
            assertEquals("Hello", snapshot.getJSONObject(0).getString("original"));
            JSONArray response = PaidSettings.source(snapshot);
            response.getJSONObject(0).put("translated", "مرحبا");
            store.saveTranscription(id, 0, new JSONObject(), PaidSettings.merge(snapshot, response), 0);
            store.completeChunk(id, 0);
            store.finishRunning(id, "completed", "");
            assertEquals(1, store.get(id).getInt("cueCount"));
            assertEquals("مرحبا", store.cues(id).getJSONObject(0).getString("translated"));
            assertEquals(8, store.cues(id).getJSONObject(0).getInt("id"));
            assertEquals("기존", store.cues(source).getJSONObject(0).getString("translated"));
            assertEquals("Revised", store.cues(source).getJSONObject(0).getString("original"));
        }
    }

    @Test public void oneQuoteSurvivesQueueAndFinalRelease() throws Exception {
        Context context = JobStoreTest.isolatedDatabaseContext();
        try (JobStore store = new JobStore(context)) {
            JSONObject settings = PaidSettings.job(new JSONObject(), OWNER, 750000L, 13, false);
            String id = store.createPrepared("content://example/video", "video", 750000L, settings);
            assertEquals(25, store.get(id).getInt("totalChunks"));
            assertTrue(MainActivity.queueFileDraft(store, id));
            assertFalse(MainActivity.queueFileDraft(store, id));
            assertThrows(TimeApi.Failure.class, () -> TimeAccount.requireApi(context, OWNER));
            store.markReleased(id, "예약 해제");
            assertEquals(0, store.runnableJobs().length());
            assertTrue(store.get(id).getJSONObject("settings").getBoolean("released"));
            assertEquals(13, store.get(id).getJSONObject("settings").getInt("minutes"));
        }
    }

    @Test public void defaultAppHidesLegacyEnginesButKeepsFreeImportWithoutSignIn() throws Exception {
        assertTrue(PaidSettings.ENABLED);
        try (ActivityScenario<MainActivity> scene = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<WebView> captured = new AtomicReference<>();
            scene.onActivity(activity -> captured.set(findWebView(activity.findViewById(android.R.id.content))));
            WebView web = captured.get();
            assertNotNull(web);
            waitFor(web, "document.body.classList.contains('time-enabled') && !document.body.classList.contains('awaiting-status')");
            evaluate(web, "document.getElementById('navVideo').click()");
            waitFor(web, "document.getElementById('importSubtitles').getClientRects().length > 0");
            screenshot(ApplicationProvider.getApplicationContext(), "time-import");
            assertEquals("true", evaluate(web, "document.getElementById('timeEntry').hidden"
                    + " && !document.getElementById('importSubtitles').disabled"
                    + " && document.getElementById('timeVideoHint').textContent.includes('준비 중')"));
            assertEquals("true", evaluate(web, "['microphoneOptions','offlineOptions','draftLocal','draftPersonal']"
                    + ".every(id => document.getElementById(id).getClientRects().length === 0)"));
            evaluate(web, "document.getElementById('navSettings').click()");
            waitFor(web, "document.getElementById('timeAccount').getClientRects().length > 0");
            screenshot(ApplicationProvider.getApplicationContext(), "time-account");
            assertEquals("true", evaluate(web, "document.getElementById('timeTopUp').hidden"
                    + " && document.getElementById('timeBalance').textContent === '준비 중'"));
            assertEquals("true", evaluate(web, "document.getElementById('apiSettings').hidden && document.getElementById('timeLogin').disabled"));
        }
    }
}
