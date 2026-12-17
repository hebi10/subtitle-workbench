package com.haebi.subtitle;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class TimeAccountTest {
    @Test public void onlyAdvertisedPricesAndIntegerSelectionsCanLaunchPlay() throws Exception {
        JSONArray products = new JSONArray().put(new JSONObject().put("minutes", 30).put("price", "₩1,500"));
        JSONObject selection = new JSONObject().put("minutes", 30).put("price", "₩1,500");
        assertEquals(30, TimeAccount.selectedMinutes(selection, products));
        assertEquals(0, TimeAccount.selectedMinutes(selection, new JSONArray()));
        assertEquals(0, TimeAccount.selectedMinutes(selection.put("price", "₩2,000"), products));
        selection.put("price", "₩1,500");
        for (Object invalid : new Object[] { "30", 30.5, 10, 0, 40, 190, 4294967326L }) {
            assertEquals(0, TimeAccount.selectedMinutes(selection.put("minutes", invalid), products));
        }
    }

    @Test public void changingOnlyTheRefundOffsetRequiresAnewConfirmation() throws Exception {
        JSONObject quote = new JSONObject().put("accountId", "same").put("availableMinutes", 0).put("refundOffsetMinutes", 2);
        JSONObject wallet = new JSONObject(quote.toString());
        assertTrue(TimeAccount.sameBalance(quote, wallet));
        assertFalse(TimeAccount.sameBalance(quote, wallet.put("refundOffsetMinutes", 1)));
        assertFalse(TimeAccount.sameBalance(quote, wallet.put("refundOffsetMinutes", "2")));
        assertFalse(TimeAccount.sameBalance(quote, wallet.put("refundOffsetMinutes", 2).put("accountId", "other")));
        assertFalse(TimeAccount.sameBalance(quote, new JSONObject()));
    }

    @Test public void oldSnapshotCannotLeakAcrossLogoutOrAccountSwitch() throws Exception {
        String data = new JSONObject().put("sub", "a").put("aud", "web").put("nonce", "request")
                .put("exp", System.currentTimeMillis() / 1000 + 600).toString();
        String token = "header." + Base64.getUrlEncoder().withoutPadding()
                .encodeToString(data.getBytes(StandardCharsets.UTF_8)) + ".signature";
        TimeApi api = TimeApi.open("https://time.example.test", "web", token, "request");
        JSONObject cache = new JSONObject().put("signedIn", true).put("accountId", api.accountId)
                .put("pending", true).put("availableMinutes", 20).put("heldMinutes", 10)
                .put("refundOffsetMinutes", 2).put("receiptRevision", 3)
                .put("history", new JSONArray().put("old event")).put("products", new JSONArray().put("old price"));
        assertTrue(TimeAccount.visibleSnapshot(cache.toString(), api).getBoolean("signedIn"));
        assertFalse(TimeAccount.visibleSnapshot(cache.toString(), null).getBoolean("signedIn"));
        assertFalse(TimeAccount.visibleSnapshot(cache.put("accountId", "another").toString(), api).getBoolean("signedIn"));
        api.invalidate();
        JSONObject hidden = TimeAccount.visibleSnapshot(cache.put("accountId", api.accountId).toString(), api);
        assertFalse(hidden.getBoolean("signedIn"));
        assertEquals("", hidden.getString("accountId"));
        assertEquals(0, hidden.getInt("availableMinutes"));
        assertEquals(0, hidden.getInt("refundOffsetMinutes"));
        assertEquals(0, hidden.getInt("receiptRevision"));
        assertEquals(0, hidden.getInt("heldMinutes"));
        assertFalse(hidden.getBoolean("pending"));
        assertEquals(0, hidden.getJSONArray("history").length());
        assertEquals(0, hidden.getJSONArray("products").length());
    }
}
