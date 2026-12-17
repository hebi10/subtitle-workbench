package com.haebi.subtitle;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class TimeApiTest {
    private static final String ORIGIN = "https://time.example.test";
    private static final String OWNER = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    private static String credential(String nonce, long expiration) throws Exception {
        String payload = new JSONObject().put("sub", "abc").put("aud", "client")
                .put("nonce", nonce).put("exp", expiration).toString();
        return "header." + Base64.getUrlEncoder().withoutPadding()
                .encodeToString(payload.getBytes(StandardCharsets.UTF_8)) + ".signature";
    }

    @Test public void credentialsAreBoundToTheRequestAndTheServerAccount() throws Exception {
        String token = credential("challenge", System.currentTimeMillis() / 1000 + 600);
        TimeApi api = TimeApi.open(ORIGIN, "client", token, "challenge");
        assertEquals(OWNER, api.accountId);
        assertThrows(TimeApi.Failure.class, () -> TimeApi.open(ORIGIN, "client", token, "other"));
        assertThrows(TimeApi.Failure.class, () -> TimeApi.open(ORIGIN, "another-client", token, "challenge"));
        assertThrows(TimeApi.Failure.class, () -> TimeApi.open(ORIGIN, "client", credential("challenge", 1), "challenge"));
        assertThrows(TimeApi.Failure.class, () -> api.wallet(new JSONObject().put("accountId", "other")));
        assertThrows(TimeApi.Failure.class, () -> api.post("../other", new JSONObject()));
        api.invalidate();
        assertThrows(TimeApi.Failure.class, () -> api.post("account", new JSONObject()));
    }

    @Test public void bridgeOnlyGetsValidatedBalancesAndHistory() throws Exception {
        String token = credential("challenge", System.currentTimeMillis() / 1000 + 600);
        TimeApi api = TimeApi.open(ORIGIN, "client", token, "challenge");
        JSONObject credit = new JSONObject().put("type", "credit").put("minutes", 30).put("createdAt", 123L)
                .put("purchaseToken", "omitted");
        JSONObject response = new JSONObject().put("accountId", OWNER).put("availableMinutes", 17).put("refundOffsetMinutes", 0)
                .put("heldMinutes", 0).put("history", new JSONArray().put(credit)).put("token", token);
        JSONObject safe = api.wallet(response);
        assertFalse(safe.getBoolean("salesEnabled"));
        assertTrue(api.wallet(response.put("salesEnabled", true)).getBoolean("salesEnabled"));
        assertEquals(17, safe.getInt("availableMinutes"));
        assertEquals(1, safe.getJSONArray("history").length());
        assertFalse(safe.toString().contains("omitted"));
        assertFalse(safe.toString().contains(token));
        assertThrows(TimeApi.Failure.class, () -> api.wallet(response.put("availableMinutes", -1)));
        assertThrows(TimeApi.Failure.class, () -> api.wallet(response.put("availableMinutes", 0.9)));
    }

    @Test public void refundOffsetsMustBeExplicitNonnegativeAndConsistentWithSpendableTime() throws Exception {
        TimeApi api = TimeApi.open(ORIGIN, "client", credential("challenge", System.currentTimeMillis() / 1000 + 600), "challenge");
        JSONObject response = new JSONObject().put("accountId", OWNER).put("availableMinutes", 0)
                .put("heldMinutes", 0).put("history", new JSONArray()).put("salesEnabled", true);
        assertThrows(TimeApi.Failure.class, () -> api.wallet(response));
        for (Object invalid : new Object[] { "1", -1, 0.5, 4294967326L }) {
            assertThrows(TimeApi.Failure.class, () -> api.wallet(response.put("refundOffsetMinutes", invalid)));
        }
        assertEquals(1, api.wallet(response.put("refundOffsetMinutes", 1)).getInt("refundOffsetMinutes"));
        assertThrows(TimeApi.Failure.class, () -> api.wallet(response.put("availableMinutes", 5)));
    }

    @Test public void onlyHttpsOriginsAndSafeErrorsAreAccepted() throws Exception {
        assertTrue(TimeApi.validOrigin(ORIGIN));
        for (String value : new String[] {"", "http://example.test", ORIGIN + ":123",
                ORIGIN + "/path", ORIGIN + "?query", ORIGIN + "#fragment", "https://me@example.test"}) {
            assertFalse(TimeApi.validOrigin(value));
        }
        TimeApi.Failure known = assertThrows(TimeApi.Failure.class,
                () -> TimeApi.parseResponse(409, "{\"error\":\"INSUFFICIENT_MINUTES\",\"detail\":\"private\"}"));
        assertEquals(409, known.status);
        assertEquals("INSUFFICIENT_MINUTES", known.code);
        assertFalse(known.getMessage().contains("private"));
        TimeApi.Failure language = assertThrows(TimeApi.Failure.class,
                () -> TimeApi.parseResponse(422, "{\"error\":\"UNSUPPORTED_LANGUAGE\",\"detail\":\"private\"}"));
        assertEquals("UNSUPPORTED_LANGUAGE", language.code);
        assertTrue(language.getMessage().contains("자동 감지"));
        assertFalse(language.getMessage().contains("private"));
        TimeApi.Failure unknown = assertThrows(TimeApi.Failure.class,
                () -> TimeApi.parseResponse(503, "{\"error\":\"private\"}"));
        assertFalse(unknown.code.contains("private"));
        assertFalse(unknown.getMessage().contains("private"));
        assertThrows(TimeApi.Failure.class, () -> TimeApi.parseResponse(200, "not JSON"));
    }

    @Test public void textTranslationAndMediaProcessingAllowLongerProviderCalls() throws Exception {
        JSONObject text = new JSONObject().put("kind", "text");
        assertEquals(300, TimeApi.timeoutSeconds("start", text));
        assertEquals(300, TimeApi.timeoutSeconds("chunk", new JSONObject()));
        assertEquals(30, TimeApi.timeoutSeconds("start", new JSONObject().put("kind", "file")));
        assertEquals(30, TimeApi.timeoutSeconds("account", text));
    }
}
