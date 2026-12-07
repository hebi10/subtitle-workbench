package com.haebi.subtitle;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class FileDraftTest {
    @Test public void draftRoundTripKeepsVideoWhileBridgeDoesNotDiscloseUri() throws Exception {
        FileDraft original = new FileDraft("draft-1", "content://photos/private-video", "첫 영상.mp4", 123_000L, false);
        FileDraft restored = FileDraft.fromStorage(new JSONObject(original.storage().toString()));

        assertEquals("content://photos/private-video", restored.uri);
        assertEquals("draft-1", restored.bridge(true).getString("id"));
        assertEquals("첫 영상.mp4", restored.bridge(true).getString("name"));
        assertEquals(123_000L, restored.bridge(true).getLong("durationMs"));
        assertFalse(restored.bridge(true).has("uri"));
        assertFalse(restored.bridge(true).getBoolean("needsReselect"));
        assertTrue(restored.bridge(true).getBoolean("requiresCopy"));
        assertTrue(restored.bridge(false).getBoolean("needsReselect"));
        assertFalse(restored.bridge(false).getBoolean("requiresCopy"));
    }

    @Test public void persistedSelectionNeverPromptsForACopy() throws Exception {
        FileDraft durable = new FileDraft("draft-2", "content://docs/saved-video", "영상.mp4", 10_000L, true);

        assertFalse(durable.bridge(true).getBoolean("requiresCopy"));
        assertTrue(durable.bridge(false).getBoolean("needsReselect"));
    }
}
