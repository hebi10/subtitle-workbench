package com.haebi.subtitle;

import android.content.ClipData;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;

import org.json.JSONObject;

import java.util.UUID;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

/** Deterministic file intake checks used by the existing Android media state matrix. */
final class FileDraftShareChecks {
    private FileDraftShareChecks() { }

    static void verify(Context context, Uri video) throws Exception {
        Intent share = new Intent(Intent.ACTION_SEND).setType("video/mp4").setPackage(context.getPackageName())
                .putExtra(Intent.EXTRA_STREAM, video).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        ResolveInfo target = context.getPackageManager().resolveActivity(share, PackageManager.MATCH_DEFAULT_ONLY);
        assertNotNull(target);
        assertEquals(MainActivity.class.getName(), target.activityInfo.name);
        assertEquals(video, FileDraftMedia.sharedVideo(share));

        Intent clipOnly = new Intent(Intent.ACTION_SEND).setType("video/mp4");
        clipOnly.setClipData(ClipData.newRawUri("동영상", video));
        assertEquals(video, FileDraftMedia.sharedVideo(clipOnly));

        Intent link = new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, "https://example.test/video.mp4");
        Intent multiple = new Intent(Intent.ACTION_SEND_MULTIPLE).setType("video/mp4");
        Intent localPath = new Intent(Intent.ACTION_SEND).setType("video/mp4")
                .putExtra(Intent.EXTRA_STREAM, Uri.parse("file:///sdcard/Movies/clip.mp4"));
        assertThrows(IllegalArgumentException.class, () -> FileDraftMedia.sharedVideo(link));
        assertThrows(IllegalArgumentException.class, () -> FileDraftMedia.sharedVideo(multiple));
        assertThrows(IllegalArgumentException.class, () -> FileDraftMedia.sharedVideo(localPath));

        verifyDraftChoices(context, video);

        try (JobStore store = new JobStore(context)) {
            String id = store.createPrepared(video.toString(), "ui09a-native-draft-admission", 1000, new JSONObject());
            try {
                assertEquals("ready", store.get(id).getString("stage"));
                assertTrue(MainActivity.queueFileDraft(store, id));
                assertEquals("queued", store.get(id).getString("status"));
                assertFalse(MainActivity.queueFileDraft(store, id));
            } finally {
                // Remove only this unused synthetic job before MainActivity can recover the queue.
                String[] args = {id};
                store.getWritableDatabase().delete("chunks", "job_id=?", args);
                store.getWritableDatabase().delete("jobs", "id=?", args);
            }
        }
    }

    private static void verifyDraftChoices(Context context, Uri video) throws Exception {
        String isolatedName = "qa_file_draft_" + UUID.randomUUID();
        Context isolated = new ContextWrapper(context) {
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return super.getSharedPreferences(isolatedName, mode);
            }
        };
        SharedPreferences preferences = isolated.getSharedPreferences(isolatedName, Context.MODE_PRIVATE);
        FileDraft first = new FileDraft("first", video.toString(), "테스트 영상", 1000, true);
        FileDraft second = new FileDraft("second", video.toString(), "다른 테스트 영상", 1000, true);
        JSONObject choices = new JSONObject().put("mode", "local").put("translation", "personal")
                .put("source", "ko").put("target", "ja").put("unrelated", "ignored");
        try {
            assertTrue(preferences.edit().putString("selection", first.storage().toString()).commit());
            FileDraftMedia writer = new FileDraftMedia(isolated);
            assertTrue(writer.saveChoices(first.id, choices, false));
            FileDraftMedia restored = new FileDraftMedia(isolated);
            JSONObject bridged = ((JSONObject) restored.bridge()).getJSONObject("choices");
            assertEquals("local", bridged.getString("mode"));
            assertEquals("personal", bridged.getString("translation"));
            assertEquals("ko", bridged.getString("source"));
            assertEquals("ja", bridged.getString("target"));
            assertFalse(bridged.has("unrelated"));

            assertTrue(preferences.edit().putString("selection", second.storage().toString()).commit());
            assertFalse(writer.saveChoices(first.id, choices, false));
            assertFalse(((JSONObject) restored.bridge()).has("choices"));
            assertThrows(IllegalArgumentException.class,
                    () -> writer.saveChoices(second.id, new JSONObject(choices.toString()).put("translation", "local"), false));
            assertTrue(writer.saveChoices(second.id, choices, false));
            restored.clear(second.id);
            assertEquals(JSONObject.NULL, writer.bridge());
            assertFalse(writer.saveChoices(second.id, choices, false));
        } finally {
            preferences.edit().clear().commit();
        }
    }
}
