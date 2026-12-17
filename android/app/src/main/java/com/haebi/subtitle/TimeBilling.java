package com.haebi.subtitle;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import com.android.billingclient.api.AccountIdentifiers;
import com.android.billingclient.api.BillingClient;
import com.android.billingclient.api.BillingClientStateListener;
import com.android.billingclient.api.BillingFlowParams;
import com.android.billingclient.api.BillingResult;
import com.android.billingclient.api.PendingPurchasesParams;
import com.android.billingclient.api.ProductDetails;
import com.android.billingclient.api.Purchase;
import com.android.billingclient.api.QueryProductDetailsParams;
import com.android.billingclient.api.QueryPurchasesParams;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** INAPP only. The time server, never the device, grants minutes and consumes purchases. */
final class TimeBilling {
    private static final String PREFIX = "subtitle_minutes_";
    private static final String UNAVAILABLE = "Google Play 결제 정보를 불러오지 못했어요. 다시 확인해 주세요.";
    private final Activity activity;
    private final BillingClient play;
    private final Runnable changed;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Consumer<Inventory> query;
    private Consumer<Inventory> purchase;
    private Inventory launched;
    private boolean closed;

    static String productId(int minutes) {
        if (minutes < 30 || minutes > 180 || minutes % 10 != 0) return null;
        return PREFIX + (minutes < 100 ? "0" : "") + minutes;
    }

    static int minutes(String id) {
        if (id == null || !id.startsWith(PREFIX)) return 0;
        for (int value = 30; value <= 180; value += 10) if (id.equals(productId(value))) return value;
        return 0;
    }

    static boolean validPrice(int minutes, String currency, long micros) {
        return productId(minutes) != null && micros > 0 && currency != null && currency.matches("[A-Z]{3}")
                && (!"KRW".equals(currency) || micros == minutes * 50_000_000L);
    }

    private static final class Offer {
        final ProductDetails product;
        final String token;
        final String price;

        Offer(ProductDetails product, ProductDetails.OneTimePurchaseOfferDetails option) {
            this.product = product;
            token = option.getOfferToken();
            price = option.getFormattedPrice();
        }
    }

    static final class Inventory {
        final String owner;
        final Map<String, String> receipts = new LinkedHashMap<>();
        private final Map<Integer, Offer> offers = new TreeMap<>();
        boolean pending;
        String message = "";

        Inventory(String owner) { this.owner = owner; }

        void add(List<String> products, int quantity, String account, int state, String token) {
            if (products.stream().noneMatch(id -> minutes(id) != 0)) return;
            if (!owner.equals(account)) {
                pending = true;
                message = "다른 계정에 연결된 결제가 있어요. 구매할 때 사용한 Google 계정으로 로그인해 주세요.";
            } else if (products.size() != 1 || quantity != 1) {
                pending = true;
                message = "충전 상품이나 수량을 확인할 수 없어요. Google Play 구매 내역을 확인해 주세요.";
            } else if (state == Purchase.PurchaseState.PURCHASED && token != null && !token.isEmpty()) {
                receipts.put(token, products.get(0));
            } else {
                pending = true;
                message = "Google Play 결제 대기 중이에요. 승인 후 시간을 다시 확인해 주세요.";
            }
        }

        private void collect(List<Purchase> purchases) {
            for (Purchase item : purchases) {
                AccountIdentifiers ids = item.getAccountIdentifiers();
                add(item.getProducts(), item.getQuantity(), ids == null ? null : ids.getObfuscatedAccountId(),
                        item.getPurchaseState(), item.getPurchaseToken());
            }
        }

        boolean canBuy() { return !pending && receipts.isEmpty() && message.isEmpty(); }

        private void addProduct(ProductDetails product) {
            int value = minutes(product.getProductId());
            if (value == 0 || !BillingClient.ProductType.INAPP.equals(product.getProductType())) return;
            List<ProductDetails.OneTimePurchaseOfferDetails> options = product.getOneTimePurchaseOfferDetailsList();
            if (options == null || options.isEmpty()) {
                options = Collections.singletonList(product.getOneTimePurchaseOfferDetails());
            }
            for (ProductDetails.OneTimePurchaseOfferDetails option : options) {
                if (option == null || option.getOfferId() != null || option.getPreorderDetails() != null
                        || option.getRentalDetails() != null || option.getFormattedPrice().isEmpty()
                        || !validPrice(value, option.getPriceCurrencyCode(), option.getPriceAmountMicros())) continue;
                offers.put(value, new Offer(product, option));
                return;
            }
        }

        JSONArray prices() {
            JSONArray output = new JSONArray();
            try {
                for (Map.Entry<Integer, Offer> entry : offers.entrySet()) {
                    output.put(new JSONObject().put("minutes", entry.getKey()).put("price", entry.getValue().price));
                }
            } catch (JSONException ignored) { return new JSONArray(); }
            return output;
        }
    }

    TimeBilling(Activity activity, Runnable changed) {
        this.activity = activity;
        this.changed = changed;
        play = BillingClient.newBuilder(activity)
                .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
                .enableAutoServiceReconnection()
                .setListener((result, items) -> activity.runOnUiThread(() -> updated(result, items))).build();
    }

    private static boolean ok(BillingResult result) {
        return result.getResponseCode() == BillingClient.BillingResponseCode.OK;
    }

    // Query unconsumed purchases even when no new products are offered in this region.
    void query(String owner, Consumer<Inventory> callback) {
        if (closed) return;
        Inventory inventory = new Inventory(owner);
        query = callback;
        handler.postDelayed(() -> finishQuery(callback, inventory, false), 25000);
        if (play.isReady()) {
            queryPurchases(inventory, callback);
            return;
        }
        play.startConnection(new BillingClientStateListener() {
            @Override public void onBillingSetupFinished(BillingResult result) {
                activity.runOnUiThread(() -> {
                    if (query != callback) return;
                    if (ok(result)) queryPurchases(inventory, callback);
                    else finishQuery(callback, inventory, false);
                });
            }

            @Override public void onBillingServiceDisconnected() {
                activity.runOnUiThread(() -> finishQuery(callback, inventory, false));
            }
        });
    }

    private void queryPurchases(Inventory inventory, Consumer<Inventory> callback) {
        QueryPurchasesParams params = QueryPurchasesParams.newBuilder()
                .setProductType(BillingClient.ProductType.INAPP).build();
        play.queryPurchasesAsync(params, (result, items) -> activity.runOnUiThread(() -> {
            if (query != callback) return;
            if (!ok(result)) { finishQuery(callback, inventory, false); return; }
            inventory.collect(items);
            List<QueryProductDetailsParams.Product> products = new ArrayList<>();
            for (int value = 30; value <= 180; value += 10) {
                products.add(QueryProductDetailsParams.Product.newBuilder().setProductId(productId(value))
                        .setProductType(BillingClient.ProductType.INAPP).build());
            }
            QueryProductDetailsParams catalog = QueryProductDetailsParams.newBuilder().setProductList(products).build();
            play.queryProductDetailsAsync(catalog, (status, details) -> activity.runOnUiThread(() -> {
                if (query != callback) return;
                if (ok(status)) {
                    for (ProductDetails product : details.getProductDetailsList()) inventory.addProduct(product);
                }
                finishQuery(callback, inventory, !inventory.offers.isEmpty());
            }));
        }));
    }

    private void finishQuery(Consumer<Inventory> callback, Inventory inventory, boolean ready) {
        if (query != callback) return;
        query = null;
        handler.removeCallbacksAndMessages(null);
        if (!ready && inventory.message.isEmpty()) inventory.message = UNAVAILABLE;
        callback.accept(inventory);
    }

    void launch(Inventory inventory, int minutes, String price, Consumer<Inventory> callback) {
        Offer offer = inventory.offers.get(minutes);
        if (purchase != null || closed || !play.isReady() || !activity.hasWindowFocus()
                || !inventory.canBuy() || activity.isFinishing() || activity.isDestroyed()) {
            inventory.message = UNAVAILABLE;
            callback.accept(inventory);
            return;
        }
        if (offer == null || !offer.price.equals(price)) {
            inventory.message = "충전 상품이나 가격이 변경됐어요. 현재 가격을 확인한 뒤 다시 선택해 주세요.";
            callback.accept(inventory);
            return;
        }
        purchase = callback;
        launched = inventory;
        BillingResult result;
        try {
            BillingFlowParams.ProductDetailsParams.Builder item = BillingFlowParams.ProductDetailsParams.newBuilder()
                    .setProductDetails(offer.product);
            if (offer.token != null && !offer.token.isEmpty()) item.setOfferToken(offer.token);
            BillingFlowParams flow = BillingFlowParams.newBuilder().setObfuscatedAccountId(inventory.owner)
                    .setProductDetailsParamsList(Collections.singletonList(item.build())).build();
            result = play.launchBillingFlow(activity, flow);
        } catch (RuntimeException error) {
            if (purchase == callback) {
                clearFlow();
                inventory.message = UNAVAILABLE;
                callback.accept(inventory);
            }
            return;
        }
        if (!ok(result)) updated(result, null);
        else if (purchase == callback) handler.postDelayed(this::recover, 300000);
    }

    private void updated(BillingResult result, List<Purchase> items) {
        if (closed) return;
        if (items != null && !items.isEmpty() && items.stream().flatMap(p -> p.getProducts().stream())
                .noneMatch(id -> minutes(id) != 0)) return;
        if (purchase == null) {
            if (ok(result) && items != null && !items.isEmpty()) changed.run();
            return;
        }
        if (result.getResponseCode() == BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED
                || (ok(result) && (items == null || items.isEmpty()))) {
            recover();
            return;
        }
        Inventory inventory = launched;
        Consumer<Inventory> callback = purchase;
        clearFlow();
        if (ok(result) && items != null) inventory.collect(items);
        else inventory.message = result.getResponseCode() == BillingClient.BillingResponseCode.USER_CANCELED
                ? "충전을 취소했어요." : "결제를 마치지 못했어요. Google Play 구매 내역을 다시 확인해 주세요.";
        callback.accept(inventory);
    }

    // The Play sheet can return without a listener callback. Restore instead of relaunching.
    void onResume() {
        if (purchase != null) handler.postDelayed(this::recover, 2000);
    }

    private void recover() {
        if (purchase == null) return;
        String owner = launched.owner;
        Consumer<Inventory> callback = purchase;
        clearFlow();
        query(owner, inventory -> {
            if (inventory.canBuy()) inventory.message = "결제 내역을 확인하지 못했어요. 잠시 후 다시 확인해 주세요.";
            callback.accept(inventory);
        });
    }

    private void clearFlow() {
        handler.removeCallbacksAndMessages(null);
        purchase = null;
        launched = null;
    }

    void close() {
        closed = true;
        query = null;
        clearFlow();
        play.endConnection();
    }
}
