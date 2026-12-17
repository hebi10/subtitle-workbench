package com.haebi.subtitle;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class PaidSettingsTest {
    private static final String OWNER = "a".repeat(64);

    @Test public void singleRoundingPerSourceAndMinimumCreditAreSeparate() {
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.minutes(0));
        assertEquals(1, PaidSettings.minutes(1));
        assertEquals(1, PaidSettings.minutes(60_000));
        assertEquals(2, PaidSettings.minutes(60_001));
        assertEquals(13, PaidSettings.minutes(750_000));
        assertEquals(180, PaidSettings.minutes(10_800_000));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.minutes(10_800_001));
    }

    @Test public void onlyTheQuotedAccountAndSupportedLanguagesReachTheServer() throws Exception {
        JSONObject untrusted = new JSONObject().put("_relayOrigin", "ignored").put("transcriptionEngine", "local")
                .put("sourceLanguage", "yue").put("targetLanguage", "zh-TW").put("translate", true);
        JSONObject saved = PaidSettings.job(untrusted, OWNER, 750_000, 13, false);
        assertTrue(PaidSettings.isPaid(saved));
        assertFalse(saved.has("_relayOrigin"));
        assertEquals("zh-TW", saved.getString("targetLanguage"));
        assertEquals("paid", saved.getString("translationEngine"));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.job(untrusted, OWNER, 750_000, 12, false));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.job(untrusted, "", 750_000, 13, false));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.defaults(untrusted.put("targetLanguage", "xxx")));
        assertFalse(PaidSettings.defaults(new JSONObject()).getBoolean("translate"));
        assertFalse(PaidSettings.allowed("setKey"));
        assertFalse(PaidSettings.allowed("openOfflineModel"));
        assertFalse(PaidSettings.allowed("openCloudLive"));
        assertFalse(PaidSettings.allowed("pickVideo"));
        assertTrue(PaidSettings.allowed("importCues"));
        assertTrue(PaidSettings.allowed("export"));
    }

    @Test public void textQuoteUsesLatestEndAndPreservesOriginalMetadata() throws Exception {
        JSONArray cues = new JSONArray("[{\"start\":60,\"end\":60.01,\"id\":9,\"speaker\":\"A\",\"original\":\"Hello\",\"translated\":\"앞\"},{\"start\":2,\"end\":3,\"original\":\"End\"}]");
        assertEquals(60_010L, PaidSettings.duration(cues));
        JSONArray wire = PaidSettings.source(cues);
        assertFalse(wire.getJSONObject(0).has("speaker"));
        assertFalse(wire.getJSONObject(0).has("translated"));
        wire.getJSONObject(0).put("translated","안녕");
        wire.getJSONObject(1).put("translated","끝");
        JSONArray result = PaidSettings.merge(cues, wire);
        assertEquals("앞", cues.getJSONObject(0).getString("translated"));
        assertEquals("안녕", result.getJSONObject(0).getString("translated"));
        assertEquals(9, result.getJSONObject(0).getInt("id"));
        assertEquals("A", result.getJSONObject(0).getString("speaker"));
        wire.getJSONObject(0).put("end",61);
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.merge(cues, wire));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.duration(new JSONArray()));
        cues.getJSONObject(0).put("original", "a".repeat(1025));
        assertThrows(IllegalArgumentException.class, () -> PaidSettings.duration(cues));
    }
}
