package com.haebi.subtitle;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import androidx.credentials.ClearCredentialStateRequest;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.ClearCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BiConsumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** UI-thread coordinator. Only the credential-free snapshot is accessible to the bridge. */
final class TimeAccount {
    private static final String UNCONFIGURED = "시간 충전 서비스를 준비 중이에요. 자막 가져오기와 편집은 계속 이용할 수 있어요.";
    private static final String SUPPORT = "asdlkj0104@gmail.com";
    // Process memory only. An in-progress service may outlive its Activity.
    private static volatile TimeApi session;
    private final Activity activity;
    private final Runnable changed;
    private final String origin;
    private final String clientId;
    private final TimeBilling billing;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final CancellationSignal cancellation = new CancellationSignal();
    private volatile String cached;
    private volatile boolean working;
    private BiConsumer<Object, String> callback;
    private JSONObject wallet = new JSONObject();
    private JSONArray products = new JSONArray();
    private String message = "";
    private boolean pending;
    private boolean stale;
    private int receiptRevision;
    private boolean refreshAgain;
    private boolean closed;

    TimeAccount(Activity activity) { this(activity, () -> {}); }

    TimeAccount(Activity activity, Runnable changed) {
        this.activity = activity;
        this.changed = changed;
        origin = activity.getString(R.string.subtitle_time_origin);
        clientId = activity.getString(R.string.subtitle_time_client_id);
        billing = TimeApi.validOrigin(origin) && !clientId.isEmpty() ? new TimeBilling(activity, () -> {
            if (working) refreshAgain = true;
            else onResume();
        }) : null;
        if (billing == null) message = UNCONFIGURED;
        cache();
    }

    static TimeApi requireApi(Context context, String expectedAccountId) throws TimeApi.Failure {
        TimeApi active = session;
        if (active == null || !active.active()) throw new TimeApi.Failure("AUTH_REQUIRED", 0);
        if (expectedAccountId != null && !expectedAccountId.isEmpty() && !active.accountId.equals(expectedAccountId)) {
            throw new TimeApi.Failure("ACCOUNT_MISMATCH", 0);
        }
        return active;
    }

    boolean busy() { return working; }

    private void cache() {
        TimeApi active = session;
        boolean signedIn = active != null && active.active() && active.accountId.equals(wallet.opt("accountId"));
        try {
            cached = new JSONObject().put("configured", billing != null).put("busy", working)
                    .put("signedIn", signedIn).put("accountId", signedIn ? active.accountId : "")
                    .put("availableMinutes", signedIn ? wallet.getInt("availableMinutes") : 0)
                    .put("refundOffsetMinutes", signedIn ? wallet.getInt("refundOffsetMinutes") : 0)
                    .put("receiptRevision", signedIn ? receiptRevision : 0)
                    .put("heldMinutes", signedIn ? wallet.getInt("heldMinutes") : 0)
                    .put("history", signedIn ? wallet.getJSONArray("history") : new JSONArray())
                    .put("salesEnabled", signedIn && wallet.optBoolean("salesEnabled"))
                    .put("products", signedIn && !stale && wallet.optBoolean("salesEnabled") ? products : new JSONArray())
                    .put("pending", signedIn && pending)
                    .put("stale", signedIn && stale)
                    .put("message", message).toString();
        } catch (JSONException ignored) { cached = "{}"; }
    }

    JSONObject snapshot() {
        return visibleSnapshot(cached, session);
    }

    static JSONObject visibleSnapshot(String cached, TimeApi active) {
        try {
            JSONObject result = new JSONObject(cached);
            if (result.optBoolean("signedIn") && (active == null || !active.active()
                    || !active.accountId.equals(result.optString("accountId")))) {
                result.put("signedIn", false).put("accountId", "").put("availableMinutes", 0)
                        .put("refundOffsetMinutes", 0).put("receiptRevision", 0)
                        .put("heldMinutes", 0).put("history", new JSONArray()).put("pending", false)
                        .put("products", new JSONArray()).put("stale", false).put("message", "Google 계정으로 다시 로그인해 주세요.");
            }
            return result;
        } catch (JSONException ignored) { return new JSONObject(); }
    }

    private void publish() {
        cache();
        changed.run();
    }

    void onResume() {
        if (closed || billing == null) return;
        billing.onResume();
        if (!working && session != null) action("timeRefresh", new JSONObject(), (result, error) -> {});
    }

    void action(String method, JSONObject params, BiConsumer<Object, String> reply) {
        if (closed) return;
        if (working) {
            if ("timeRefresh".equals(method)) reply.accept(snapshot(), null);
            else reply.accept(null, "진행 중인 요청이 끝나면 다시 시도해 주세요.");
            return;
        }
        if ("timeDelete".equals(method)) {
            explainDeletion();
            reply.accept(snapshot(), null);
            return;
        }
        if (billing == null) {
            if ("timeRefresh".equals(method)) reply.accept(snapshot(), null);
            else reply.accept(null, UNCONFIGURED);
            return;
        }
        working = true;
        callback = reply;
        message = "";
        publish();
        try {
            switch (method) {
                case "timeLogin":
                    signIn(params.optString("expectedAccountId", ""));
                    break;
                case "timeLogout":
                    signOut();
                    break;
                case "timeRefresh":
                    if (session == null) finish("", null);
                    else refresh(requireApi(activity, ""), 0, "");
                    break;
                case "timeBuy":
                    TimeApi api = requireApi(activity, params.optString("accountId", ""));
                    int minutes = selectedMinutes(params, products);
                    if (pending || stale || minutes == 0 || !wallet.optBoolean("salesEnabled")
                            || !api.accountId.equals(wallet.opt("accountId")) || !sameBalance(params, wallet)
                            || !Integer.valueOf(receiptRevision).equals(params.opt("receiptRevision"))) {
                        finish("", "충전 내역과 가격을 새로고침한 뒤 다시 선택해 주세요.");
                        return;
                    }
                    refresh(api, minutes, params.optString("price", ""));
                    break;
                default: finish("", "지원하지 않는 요청이에요.");
            }
        } catch (TimeApi.Failure failure) {
            finish("", failure.getMessage());
        }
    }

    static boolean sameBalance(JSONObject quote, JSONObject wallet) {
        Object available = wallet.opt("availableMinutes");
        Object offset = wallet.opt("refundOffsetMinutes");
        return !wallet.optString("accountId").isEmpty() && wallet.optString("accountId").equals(quote.opt("accountId"))
                && available instanceof Integer && available.equals(quote.opt("availableMinutes"))
                && offset instanceof Integer && offset.equals(quote.opt("refundOffsetMinutes"));
    }

    static int selectedMinutes(JSONObject params, JSONArray products) {
        int minutes = params.optInt("minutes", 0);
        String price = params.optString("price", "");
        if (!(params.opt("minutes") instanceof Number) || params.optDouble("minutes") != minutes
                || TimeBilling.productId(minutes) == null || price.isEmpty()) return 0;
        for (int i = 0; i < products.length(); i++) {
            JSONObject item = products.optJSONObject(i);
            if (item != null && minutes == item.optInt("minutes") && price.equals(item.opt("price"))) return minutes;
        }
        return 0;
    }

    private void signIn(String expected) {
        String nonce = UUID.randomUUID().toString();
        try {
            GetCredentialRequest request = new GetCredentialRequest.Builder().addCredentialOption(
                    new GetSignInWithGoogleOption.Builder(clientId).setNonce(nonce).build()).build();
            CredentialManager.create(activity).getCredentialAsync(activity, request, cancellation, activity::runOnUiThread,
                    new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                        @Override public void onResult(GetCredentialResponse response) {
                            if (closed) return;
                            try {
                                Credential credential = response.getCredential();
                                if (!(credential instanceof CustomCredential)
                                        || !GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) {
                                    finish("", "Google 계정 정보를 확인할 수 없어요.");
                                    return;
                                }
                                String token = GoogleIdTokenCredential.createFrom(credential.getData()).getIdToken();
                                TimeApi candidate = TimeApi.open(origin, clientId, token, nonce);
                                if (!expected.isEmpty() && !candidate.accountId.equals(expected)) {
                                    candidate.invalidate();
                                    finish("", "작업을 시작한 Google 계정으로 다시 로그인해 주세요.");
                                    return;
                                }
                                refresh(candidate, 0, "");
                            } catch (Exception ignored) {
                                finish("", "Google 로그인 정보를 확인하지 못했어요. 다시 로그인해 주세요.");
                            }
                        }
                        @Override public void onError(GetCredentialException error) {
                            if (error instanceof GetCredentialCancellationException) finish("로그인을 취소했어요.", null);
                            else if (error instanceof NoCredentialException) finish("", "기기에서 Google 계정을 추가해 주세요.");
                            else finish("", "Google 로그인에 실패했어요. 계정과 네트워크를 확인해 주세요.");
                        }
                    });
        } catch (RuntimeException ignored) {
            finish("", "Google 로그인을 시작할 수 없어요. Google Play 서비스를 확인해 주세요.");
        }
    }

    private void signOut() {
        TimeApi previous = session;
        session = null;
        if (previous != null) previous.invalidate();
        resetWallet();
        publish();
        try {
            CredentialManager.create(activity).clearCredentialStateAsync(new ClearCredentialStateRequest(),
                    cancellation, activity::runOnUiThread, new CredentialManagerCallback<Void, ClearCredentialException>() {
                        @Override public void onResult(Void result) { finish("로그아웃했어요.", null); }
                        @Override public void onError(ClearCredentialException error) {
                            finish("로그아웃했어요. 다시 로그인할 때 Google 계정을 확인해 주세요.", null);
                        }
                    });
        } catch (RuntimeException ignored) { finish("로그아웃했어요.", null); }
    }

    private void resetWallet() {
        wallet = new JSONObject();
        receiptRevision = 0;
        products = new JSONArray();
        pending = false;
        stale = false;
    }

    // A purchase always rechecks the server, Play inventory and displayed price before launch.
    private void refresh(TimeApi api, int buyMinutes, String price) {
        TimeApi previous = session;
        io.execute(() -> {
            try {
                JSONObject latest = api.wallet(api.post("account", new JSONObject()));
                main.post(() -> acceptAccount(previous, api, latest, buyMinutes, price));
            } catch (TimeApi.Failure failure) {
                main.post(() -> {
                    if (closed) return;
                    if (session == api) stale = true;
                    else api.invalidate();
                    finish("", failure.getMessage());
                });
            }
        });
    }

    private void acceptAccount(TimeApi previous, TimeApi api, JSONObject latest, int buyMinutes, String price) {
        if (closed) return;
        if (session != previous || !api.active()) {
            finish("", "Google 계정으로 다시 로그인해 주세요.");
            return;
        }
        if (previous != api) {
            if (previous != null) previous.invalidate();
            resetWallet();
            session = api;
        }
        boolean balanceChanged = !sameBalance(wallet, latest);
        wallet = latest;
        stale = false;
        if (!wallet.optBoolean("salesEnabled")) {
            products = new JSONArray();
            finish("결제 내역 점검 중입니다. 충전과 새 작업은 잠시 기다려 주세요.", null);
            return;
        }
        publish();
        billing.query(api.accountId, inventory -> {
            if (closed) return;
            if (session != api || !api.active()) { finish("", "Google 계정으로 다시 로그인해 주세요."); return; }
            products = inventory.prices();
            if (buyMinutes == 0 || !inventory.canBuy() || refreshAgain) {
                reconcile(api, inventory);
            } else if (balanceChanged) {
                finish("잔액이 바뀌었어요. 남은 시간을 확인한 뒤 다시 선택해 주세요.", null);
            } else {
                billing.launch(inventory, buyMinutes, price, result -> reconcile(api, result));
            }
        });
    }

    private void reconcile(TimeApi api, TimeBilling.Inventory inventory) {
        if (closed) return;
        if (session != api || !api.active()) { finish("", "Google 계정으로 다시 로그인해 주세요."); return; }
        pending = inventory.pending || !inventory.receipts.isEmpty();
        products = inventory.prices();
        if (inventory.receipts.isEmpty()) { finish(inventory.message, null); return; }
        message = "구매 내역을 확인하고 있어요.";
        publish();
        io.execute(() -> {
            JSONObject latest = null;
            String error = "";
            for (Map.Entry<String, String> item : inventory.receipts.entrySet()) {
                try {
                    JSONObject body = new JSONObject().put("productId", item.getValue()).put("purchaseToken", item.getKey());
                    latest = api.wallet(api.post("purchase", body));
                } catch (TimeApi.Failure failure) {
                    error = failure.getMessage();
                } catch (JSONException ignored) {
                    error = "구매 정보를 확인할 수 없어요.";
                }
            }
            JSONObject confirmed = latest;
            String problem = error;
            main.post(() -> {
                if (closed) return;
                if (session != api) { finish("", "Google 계정으로 다시 로그인해 주세요."); return; }
                if (confirmed != null) {
                    wallet = confirmed;
                    // The spendable balance may stay at zero after a refund. Only a verified
                    // receipt can signal that a purchase was reconciled, never a balance change.
                    receiptRevision++;
                }
                stale = !problem.isEmpty();
                pending = inventory.pending || stale;
                if (stale) finish("", problem + " 다시 결제하지 말고 구매 내역을 새로고침해 주세요.");
                else finish(inventory.pending ? inventory.message : "충전 내역을 확인했어요.", null);
            });
        });
    }

    private void finish(String info, String error) {
        if (closed) return;
        working = false;
        BiConsumer<Object, String> reply = callback;
        callback = null;
        message = error == null ? info : error;
        if (session != null && !session.active()) {
            session = null;
            resetWallet();
            if (message.isEmpty()) message = "Google 계정으로 다시 로그인해 주세요.";
        }
        publish();
        if (reply != null) reply.accept(error == null ? snapshot() : null, error);
        if (refreshAgain) {
            refreshAgain = false;
            onResume();
        }
    }

    private void explainDeletion() {
        new AlertDialog.Builder(activity).setTitle("계정 삭제 요청")
                .setMessage("로그인한 Google 계정의 이메일로 " + SUPPORT + "에 자막라인 계정 삭제를 요청해 주세요. "
                        + "잔여 시간과 결제 내역은 본인 확인 후 처리 방법을 안내해 드립니다. "
                        + "기기에 저장한 자막은 직접 관리할 수 있어요. 비밀번호, 결제 정보, 음성이나 자막은 보내지 마세요.")
                .setNegativeButton("닫기", null)
                .setPositiveButton("이메일 작성", (dialog, which) -> {
                    Intent intent = new Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:" + SUPPORT))
                            .putExtra(Intent.EXTRA_SUBJECT, "자막라인 계정 삭제 요청");
                    try { activity.startActivity(intent); }
                    catch (ActivityNotFoundException | SecurityException ignored) {
                        message = "메일 앱에서 " + SUPPORT + " 주소로 계정 삭제를 요청해 주세요.";
                        publish();
                    }
                }).show();
    }

    void close() {
        closed = true;
        cancellation.cancel();
        callback = null;
        main.removeCallbacksAndMessages(null);
        if (billing != null) billing.close();
        io.shutdownNow();
    }
}
