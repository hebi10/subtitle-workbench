package com.haebi.subtitle;

import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class AppSettingsTest {
    @Test public void upgradeReplacesPreviousDefaultButKeepsLanguages() throws Exception {
        JSONObject result = AppSettings.upgrade(new JSONObject().put("translationModel", "gpt-5.5")
                .put("sourceLanguage", "ja").put("targetLanguage", "en").put("translate", false));
        assertEquals("gpt-6-luna", result.getString("translationModel"));
        assertEquals("ja", result.getString("sourceLanguage"));
        assertEquals("en", result.getString("targetLanguage"));
        assertFalse(result.getBoolean("translate"));
    }

    @Test public void upgradePreservesExplicitCustomModelAndExcludesSecrets() throws Exception {
        JSONObject result = AppSettings.upgrade(new JSONObject().put("translationModel", " custom-model ")
                .put("apiKey", "fixture-not-a-secret"));
        assertEquals("custom-model", result.getString("translationModel"));
        assertFalse(result.has("apiKey"));
    }

    @Test public void transcriptionModelsAreValidatedAndControlChunkSize() throws Exception {
        assertEquals("whisper-1", AppSettings.checked(new JSONObject()).getString("sttModel"));
        assertEquals("gpt-transcribe", AppSettings.checked(new JSONObject().put("sttModel", "gpt-transcribe")).getString("sttModel"));
        assertEquals(30000L, AppSettings.chunkMs("gpt-transcribe"));
        assertEquals(JobStore.CHUNK_MS, AppSettings.chunkMs("whisper-1"));
        assertThrows(IllegalArgumentException.class, () -> AppSettings.checked(new JSONObject().put("sttModel", "../unsafe")));
    }


    @Test public void explicitTranslationEngineTakesPrecedenceAndLegacyBooleanSurvives() throws Exception {
        JSONObject enabled = AppSettings.checked(new JSONObject().put("transcriptionEngine", "local")
                .put("translationEngine", "personal").put("translate", false));
        assertTrue(enabled.getBoolean("translate"));
        assertEquals("local", enabled.getString("transcriptionEngine"));
        assertEquals("personal", enabled.getString("translationEngine"));
        assertTrue(AppSettings.requiresCloud(enabled));

        JSONObject disabled = AppSettings.checked(new JSONObject().put("translationEngine", "none").put("translate", true));
        assertFalse(disabled.getBoolean("translate"));
        assertFalse(AppSettings.checked(new JSONObject().put("translate", false)).getBoolean("translate"));
        JSONObject offline = AppSettings.checked(new JSONObject().put("transcriptionEngine", "local")
                .put("translationEngine", "local").put("sourceLanguage", "ko").put("targetLanguage", "ja"));
        assertFalse(AppSettings.requiresCloud(offline));
        assertTrue(offline.getBoolean("translate"));
        assertThrows(IllegalArgumentException.class, () -> AppSettings.checked(new JSONObject().put("translationEngine", "unknown")));
        assertThrows(IllegalArgumentException.class, () -> AppSettings.checked(new JSONObject()
                .put("translationEngine", "local").put("sourceLanguage", "auto").put("targetLanguage", "en")));
    }

    @Test public void ordinaryValidationNeverChangesExistingJobModel() throws Exception {
        assertEquals("gpt-5.5", AppSettings.checked(new JSONObject().put("translationModel", "gpt-5.5"))
                .getString("translationModel"));
        assertEquals("gpt-6-luna", AppSettings.checked(new JSONObject()).getString("translationModel"));
        assertThrows(IllegalArgumentException.class,
                () -> AppSettings.checked(new JSONObject().put("translationModel", "bad\nmodel")));
    }
}
