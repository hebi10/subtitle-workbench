package com.haebi.subtitle;

import static org.junit.Assert.*;

import com.android.billingclient.api.Purchase;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

public final class TimeBillingTest {
    @Test public void catalogHasSixteenDistinctOneTimeProductsWithNoSmallTopUp() {
        Set<String> ids = new HashSet<>();
        for (int minutes = 30; minutes <= 180; minutes += 10) {
            String id = TimeBilling.productId(minutes);
            assertTrue(ids.add(id));
            assertEquals(minutes, TimeBilling.minutes(id));
            assertTrue(TimeBilling.validPrice(minutes, "KRW", 50_000_000L * minutes));
        }
        assertEquals(16, ids.size());
        assertEquals("subtitle_minutes_030", TimeBilling.productId(30));
        assertEquals("subtitle_minutes_180", TimeBilling.productId(180));
        for (int invalid : new int[] {0, 10, 20, 31, 190}) assertNull(TimeBilling.productId(invalid));
        assertEquals(0, TimeBilling.minutes("subtitle_minutes_30"));
        assertEquals(0, TimeBilling.minutes("subtitle_remove_ads"));
        assertFalse(TimeBilling.validPrice(30, "KRW", 2_000_000_000L));
        assertFalse(TimeBilling.validPrice(30, "USD", 0));
        assertTrue(TimeBilling.validPrice(30, "USD", 990_000));
    }

    @Test public void onlyCompletedPurchasesForTheSignedInOwnerAreSentForVerification() {
        TimeBilling.Inventory inventory = new TimeBilling.Inventory("owner");
        String product = TimeBilling.productId(40);
        inventory.add(Collections.singletonList("subtitle_remove_ads"), 1, "owner",
                Purchase.PurchaseState.PURCHASED, "subscription");
        assertTrue(inventory.receipts.isEmpty());
        assertFalse(inventory.pending);
        inventory.add(Collections.singletonList(product), 1, "owner", Purchase.PurchaseState.PENDING, "waiting");
        assertTrue(inventory.pending);
        assertTrue(inventory.receipts.isEmpty());
        inventory.add(Collections.singletonList(product), 1, "someoneElse", Purchase.PurchaseState.PURCHASED, "other");
        inventory.add(Collections.singletonList(product), 2, "owner", Purchase.PurchaseState.PURCHASED, "quantity");
        inventory.add(Collections.singletonList(product), 1, null, Purchase.PurchaseState.PURCHASED, "unknown");
        assertTrue(inventory.receipts.isEmpty());
        for (int i = 0; i < 2; i++) {
            inventory.add(Collections.singletonList(product), 1, "owner", Purchase.PurchaseState.PURCHASED, "one");
        }
        assertEquals(Collections.singletonMap("one", product), inventory.receipts);
        assertFalse(inventory.canBuy());
    }

    @Test public void restoringAnEarlierChargeNeverLaunchesAnotherPurchaseOnThatClick() {
        TimeBilling.Inventory inventory = new TimeBilling.Inventory("owner");
        assertTrue(inventory.canBuy());
        inventory.add(Collections.singletonList(TimeBilling.productId(30)), 1, "owner",
                Purchase.PurchaseState.PURCHASED, "already-purchased");
        assertFalse(inventory.pending);
        assertFalse(inventory.canBuy());
        assertEquals(1, inventory.receipts.size());
        TimeBilling.Inventory mismatch = new TimeBilling.Inventory("owner");
        mismatch.add(Collections.singletonList(TimeBilling.productId(30)), 1, "other",
                Purchase.PurchaseState.PURCHASED, "unrelated");
        assertTrue(mismatch.pending);
        assertFalse(mismatch.canBuy());
        assertTrue(mismatch.receipts.isEmpty());
    }
}
