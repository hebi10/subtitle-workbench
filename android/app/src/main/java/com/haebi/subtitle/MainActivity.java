package com.haebi.subtitle;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import android.provider.OpenableColumns;
import android.database.Cursor;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Only packaged, trusted HTML can send bridge messages. Keys never return to JavaScript. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final int PICK_VIDEO = 101, EXPORT = 102, IMPORT = 103, ON_DEVICE_STT = 105, CLOUD_LIVE = 106, OFFLINE_VOSK = 107;
    private static final int PICK_FILE_DRAFT = 108, PICK_VIDEO_FOLDER = 109;
    private static final int MAX_TEXT_BYTES = 8 * 1024 * 1024;
    private static final String SHARE_HANDLED = "draftShareHandled";
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService connectionIo = Executors.newSingleThreadExecutor();
    private volatile OpenAiClient.Cancellation connectionCancellation;
    private WebView web;
    private InlinePreviewPanel inlinePreview;
    private boolean resumed;
    private boolean editorScreen;
    private MonetizationController monetization;
    private TimeAccount timeAccount;
    private volatile boolean timeSheetOpen;
    private long walletRevision;
    private boolean oldKey, oldRelay, oldModels;
    private JobStore store;
    private SecretStore secrets;
    private CloudAccessStore cloud;
    private FileGenerationSettings fileGeneration;
    private String pendingId;
    private PendingDocument documents;
    private FileDraftMedia draftMedia;
    private VideoFolder videoFolder;
    private String shareError = "";
    private volatile boolean launchShareHandled;
    private boolean startingFileDraft;
    private AlertDialog keyDialog;
    private CancellationSignal copyingDraft;
    private volatile boolean destroyed;
    private String pendingOnDeviceJobId;
    private String pendingCaptionMode;
    private boolean offlineScreenOpen, offlineScreenReturned, openFileGenerationSettings;
    private SubtitlePlayUpdate playUpdate;
    private boolean playPageReady;
    private volatile boolean handlingFileShare;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        store = new JobStore(this);
        io.execute(store::fillMissingCueCounts);
        secrets = new SecretStore(this);
        cloud = new CloudAccessStore(this);
        if (PaidSettings.ENABLED) io.execute(() -> {
            oldKey = secrets.hasKey();
            oldRelay = cloud.hasRelayCode();
            oldModels = hasLegacyModels();
        });
        fileGeneration = new FileGenerationSettings(this);
        documents = new PendingDocument(getFilesDir());
        draftMedia = new FileDraftMedia(this);
        videoFolder = new VideoFolder(this);
        web = new WebView(this);
        // Resize the WebView viewport itself: its own padding does not move CSS position:fixed bars.
        android.widget.FrameLayout root = new android.widget.FrameLayout(this);
        android.widget.LinearLayout content = new android.widget.LinearLayout(this);
        content.setOrientation(android.widget.LinearLayout.VERTICAL);
        root.addView(content, new android.widget.FrameLayout.LayoutParams(-1, -1));
        inlinePreview = new InlinePreviewPanel(this, content);
        content.addView(web, new android.widget.LinearLayout.LayoutParams(-1, 0, 1f));
        android.widget.FrameLayout adSlot = new android.widget.FrameLayout(this);
        content.addView(adSlot, new android.widget.LinearLayout.LayoutParams(-1, -2));
        setContentView(root);
        monetization = new MonetizationController(this, adSlot, this::emitSubscriptionState);
        if (PaidSettings.ENABLED) timeAccount = new TimeAccount(this, () -> {
            if (destroyed || timeAccount == null) return;
            monetization.setTimeScreen(timeSheetOpen || timeAccount.busy());
            emit("timeChanged", "");
        });
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setTextZoom(Math.round(100f * getResources().getConfiguration().fontScale));
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setDomStorageEnabled(false);
        web.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isInternal(request.getUrl());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (!isInternal(request.getUrl())) return blocked();
                WebResourceResponse result = loader.shouldInterceptRequest(request.getUrl());
                return result == null ? blocked() : result;
            }
        });
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            android.widget.TextView error = new android.widget.TextView(this);
            error.setText("Android System WebView를 업데이트한 뒤 앱을 다시 열어 주세요.");
            error.setPadding(32, 64, 32, 32);
            setContentView(error);
            return;
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) WebViewCompat.addWebMessageListener(web, "Native", Collections.singleton(ORIGIN),
                (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                    if (!isMainFrame || !ORIGIN.equals(sourceOrigin.toString())) return;
                    String data = message.getData();
                    if (data == null || data.length() > MAX_TEXT_BYTES) return;
                    io.execute(() -> dispatch(data));
                });
        playUpdate = new SubtitlePlayUpdate(this, state, this::canPresentPlayUpdate,
                this::checkPlayUpdateWebIdle, this::publishPlayUpdate);
        web.loadUrl(ORIGIN + "/assets/web/index.html");
        io.execute(() -> { try { draftMedia.collectExpiredCopies(store); } catch (RuntimeException ignored) { } });
        launchShareHandled = state != null && state.getBoolean(SHARE_HANDLED);
        if (!launchShareHandled) receiveFileShare(getIntent());
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean(SHARE_HANDLED, launchShareHandled);
        if (playUpdate != null) playUpdate.save(state);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (FileDraftMedia.isShare(intent)) receiveFileShare(intent);
        else setIntent(intent);
    }

    private void receiveFileShare(Intent intent) {
        if (!FileDraftMedia.isShare(intent)) return;
        // A recreated Activity must not reopen a completed ACTION_SEND delivery.
        launchShareHandled = false;
        handlingFileShare = true;
        publishPlayUpdate();
        setIntent(new Intent(Intent.ACTION_MAIN));
        io.execute(() -> {
            try {
                draftMedia.select(FileDraftMedia.sharedVideo(intent), true);
                shareError = "";
                emit("fileDraftChanged", "");
            } catch (Exception error) {
                shareError = error instanceof IllegalArgumentException && !FileDraftMedia.UNREADABLE.equals(error.getMessage())
                        ? error.getMessage() : FileDraftMedia.INVALID_SHARE;
                emit("fileDraftShareError", shareError);
            } finally {
                launchShareHandled = true;
                handlingFileShare = false;
                runOnUiThread(this::publishPlayUpdate);
            }
        });
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (web != null) web.onResume();
        if (timeAccount != null) timeAccount.onResume();
        if (monetization != null) monetization.resume();
        if (pendingOnDeviceJobId != null && web != null) {
            String savedId = pendingOnDeviceJobId;
            String mode = pendingCaptionMode == null ? "온디바이스" : pendingCaptionMode;
            pendingOnDeviceJobId = null;
            pendingCaptionMode = null;
            web.evaluateJavascript("window.onDeviceCaptionSaved && window.onDeviceCaptionSaved(" + JSONObject.quote(savedId) + ", " + JSONObject.quote(mode) + ")", null);
        }
        if (offlineScreenReturned) {
            offlineScreenReturned = false;
            emit(openFileGenerationSettings ? "openFileGenerationSettings" : "fileGenerationChanged", "");
            openFileGenerationSettings = false;
        }
        // This is a visible, user-initiated launch, including after a force-stop or reboot.
        try { JobService.recover(this); } catch (Exception ignored) { /* Jobs remain persisted for Resume. */ }
        if (playUpdate != null) playUpdate.onResume();
    }

    private boolean isTrustedPlayPage() {
        return !destroyed && web != null && (ORIGIN + "/assets/web/index.html").equals(web.getUrl());
    }

    private boolean canPresentPlayUpdate() {
        return isTrustedPlayPage() && playPageReady && resumed && hasWindowFocus() && !editorScreen
                && !timeSheetOpen && (timeAccount == null || !timeAccount.busy())
                && (monetization == null || !monetization.paymentActive())
                && !handlingFileShare && !startingFileDraft && pendingId == null && copyingDraft == null
                && keyDialog == null && !offlineScreenOpen && !offlineScreenReturned
                && (inlinePreview == null || !inlinePreview.isOpen()) && !JobService.hasActiveWork();
    }

    private void checkPlayUpdateWebIdle(Consumer<Boolean> done) {
        if (!canPresentPlayUpdate()) {
            done.accept(false);
            return;
        }
        web.evaluateJavascript("window.canConfirmPlayUpdate && window.canConfirmPlayUpdate()",
                value -> done.accept(isTrustedPlayPage() && "true".equals(value)));
    }

    private void publishPlayUpdate() {
        if (!playPageReady || !isTrustedPlayPage() || playUpdate == null) return;
        try {
            JSONObject value = new JSONObject().put("action", playUpdate.prompt())
                    .put("busy", playUpdate.isBusy()).put("failed", playUpdate.hasFailed());
            web.evaluateJavascript("window.androidPlayUpdate && window.androidPlayUpdate(" + value + ")", null);
        } catch (org.json.JSONException ignored) { }
    }

    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        publishPlayUpdate();
    }

    private static boolean isInternal(Uri uri) {
        return "https".equals(uri.getScheme()) && "appassets.androidplatform.net".equals(uri.getHost())
                && uri.getPort() == -1 && uri.getPath() != null && uri.getPath().startsWith("/assets/");
    }

    @Override public void onBackPressed() { handleBack(); }

    private void handleBack() {
        if (inlinePreview != null && inlinePreview.isOpen()) { inlinePreview.close(); return; }
        web.evaluateJavascript("window.handleNativeBack ? window.handleNativeBack() : false", result -> {
            if (!"true".equals(result)) finish();
        });
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", Collections.emptyMap(),
                new ByteArrayInputStream(new byte[0]));
    }

    private void dispatch(String text) {
        String id = "";
        try {
            JSONObject request = new JSONObject(text);
            id = request.getString("id");
            String method = request.getString("method");
            JSONObject params = request.optJSONObject("params");
            if (params == null) params = new JSONObject();
            if (PaidSettings.ENABLED) {
                if (!PaidSettings.allowed(method)) throw new IllegalArgumentException("새 AI 작업은 이용 시간으로만 시작할 수 있습니다.");
                if (params.has("jobId")) requireVisibleJob(params.getString("jobId"));
                if ("buySubscription".equals(method) && (timeSheetOpen || timeAccount.busy()))
                    throw new IllegalArgumentException("진행 중인 요청이 끝난 후 다시 시도해 주세요.");
            } else if (method.startsWith("time")) throw new IllegalArgumentException("이 빌드에서는 충전을 사용할 수 없습니다.");
            Object result;
            switch (method) {
                case "timeSheet":
                    timeSheetOpen = params.getBoolean("open");
                    runOnUiThread(() -> { if (!destroyed) monetization.setTimeScreen(timeSheetOpen || timeAccount.busy()); });
                    result = true; break;
                case "timeCheckUpdate":
                    String versionRequest = id;
                    runOnUiThread(() -> {
                        try {
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + getPackageName())));
                            reply(versionRequest, true, null);
                        } catch (RuntimeException ignored) { reply(versionRequest, null, "Google Play를 열 수 없습니다."); }
                    });
                    return;
                case "timeLogin": case "timeLogout": case "timeRefresh": case "timeBuy": case "timeDelete":
                    if (!"timeRefresh".equals(method) && (startingFileDraft || JobService.hasActiveWork()
                            || store.runnableJobs().length() > 0))
                        throw new IllegalArgumentException("작업이 끝나거나 일시정지된 뒤 다시 시도해 주세요.");
                    String timeRequest = id;
                    JSONObject timeParams = params;
                    runOnUiThread(() -> {
                        if (destroyed) return;
                        if (monetization.paymentActive()) { reply(timeRequest, null, "기존 결제 완료 후 다시 시도해 주세요."); return; }
                        timeAccount.action(method, timeParams, (value, error) -> reply(timeRequest, value, error));
                    });
                    return;
                case "timeTranslate":
                    result = startTranslation(params); break;
                case "timeCancel":
                    result = cancelTimeJob(params.getString("jobId")); break;
                case "timeClearModels":
                    requireIdleForKeyChange();
                    if (!params.optBoolean("confirmed")) throw new IllegalArgumentException("모델 삭제를 확인해 주세요.");
                    OfflineModelInstaller installer = new OfflineModelInstaller(this);
                    try {
                        for (OfflineModelCatalog.Spec model : OfflineModelCatalog.MODELS) installer.delete(model);
                    } finally { oldModels = hasLegacyModels(); }
                    result = true; break;
                case "playUpdate":
                    String updateOperation = params.optString("operation");
                    String updateAction = params.optString("action");
                    String updateRequestId = id;
                    runOnUiThread(() -> {
                        if (!isTrustedPlayPage() || playUpdate == null) return;
                        if ("ready".equals(updateOperation)) playPageReady = true;
                        else if (playPageReady && "dismiss".equals(updateOperation)) playUpdate.dismiss(updateAction);
                        else if (playPageReady && "confirm".equals(updateOperation)) playUpdate.confirm(updateAction);
                        publishPlayUpdate();
                        reply(updateRequestId, true, null);
                    });
                    return;
                case "status":
                    if (PaidSettings.ENABLED) {
                        JSONObject account = timeAccount.snapshot();
                        long revision = JobService.WALLET_REVISION.get();
                        if (revision != walletRevision && account.optBoolean("signedIn") && !timeAccount.busy()) {
                            walletRevision = revision;
                            runOnUiThread(() -> {
                                if (!destroyed) timeAccount.action("timeRefresh", new JSONObject(), (value, error) -> {});
                            });
                        }
                        result = new JSONObject().put("paidEnabled", true).put("timeAccount", account)
                                .put("versionName", BuildConfig.VERSION_NAME).put("jobs", visibleJobs(account.optString("accountId")))
                                .put("hasPersonalKey", oldKey).put("hasOldRelay", oldRelay).put("hasOldModels", oldModels)
                                .put("fileGeneration", new JSONObject().put("mode", "paid"))
                                .put("settings", readSettings()).put("maxDurationMs", JobStore.MAX_DURATION_MS)
                                .put("fileDraft", draftMedia.bridge()).put("fileDraftShareError", shareError);
                        shareError = "";
                        break;
                    }
                    JSONObject cloudStatus = cloud.status();
                    result = cloudStatus.put("fileGeneration", fileGeneration.status(cloudStatus)).put("jobs", store.list())
                            .put("settings", readSettings()).put("keyCheck", readConnectionCheck()).put("maxDurationMs", JobStore.MAX_DURATION_MS)
                            .put("fileDraft", draftMedia.bridge()).put("fileDraftShareError", shareError)
                            .put("localTranslationTrial", localTranslationTrial());
                    shareError = "";
                    break;
                case "setFileGenerationMode":
                    fileGeneration.setMode(params.optString("mode"));
                    result = fileGeneration.status(cloud.status()); break;
                case "setAdScreen":
                    String adScreen = params.optString("screen", "");
                    runOnUiThread(() -> {
                        if (destroyed) return;
                        editorScreen = "editor".equals(adScreen);
                        if (!editorScreen && inlinePreview != null) inlinePreview.close();
                        if (monetization != null) monetization.setScreen(adScreen);
                    });
                    result = true; break;
                case "getSubscriptionOptions": case "restoreSubscription": case "buySubscription": case "manageSubscription":
                    String billingRequestId = id;
                    String billingPlan = params.optString("plan", "");
                    runOnUiThread(() -> {
                        if (destroyed || monetization == null) return;
                        switch (method) {
                            case "getSubscriptionOptions": monetization.querySubscriptionOptions(options -> reply(billingRequestId, options, null)); break;
                            case "restoreSubscription": monetization.restoreSubscription(options -> reply(billingRequestId, options, null)); break;
                            case "buySubscription": monetization.buySubscription(billingPlan, launched -> reply(billingRequestId, launched, null)); break;
                            case "manageSubscription": reply(billingRequestId, monetization.manageSubscription(), null); break;
                        }
                    });
                    return;
                case "openAdPrivacyOptions":
                    String privacyRequestId = id;
                    runOnUiThread(() -> {
                        if (destroyed || monetization == null) return;
                        reply(privacyRequestId, monetization.showPrivacyOptions(), null);
                    });
                    return;
                case "getSettings": result = readSettings(); break;
                case "setSettings":
                    JSONObject options = PaidSettings.ENABLED ? PaidSettings.defaults(params.getJSONObject("settings"))
                            : checkedSettings(params.getJSONObject("settings"));
                    if (!getSharedPreferences("app_settings", MODE_PRIVATE).edit().putString("settings", options.toString()).remove("keyCheck").commit())
                        throw new IllegalStateException("설정을 저장할 수 없습니다.");
                    result = options; break;
                case "setKey":
                    savePersonalKey(params.getString("key"));
                    result = cloud.status(); break;
                case "registerPersonalKey":
                    openPersonalKeyDialog(id, checkedSettings(params.getJSONObject("settings"))); return;
                case "checkPersonalFileKey":
                    checkConnection(id, checkedSettings(params.getJSONObject("settings")), CloudAccess.personal(secrets.getKey()));
                    return;
                case "clearKey":
                    requireIdleForKeyChange();
                    invalidateConnectionCheck();
                    secrets.clearKey();
                    if (PaidSettings.ENABLED) { oldKey = secrets.hasKey(); result = !oldKey; break; }
                    result = cloud.status(); break;
                case "setReviewRelay":
                    requireIdleForKeyChange();
                    invalidateConnectionCheck();
                    cloud.setRelay(params.getString("url"), params.optString("code", ""));
                    result = cloud.status(); break;
                case "usePersonalApi":
                    requireIdleForKeyChange();
                    invalidateConnectionCheck();
                    cloud.usePersonal();
                    result = cloud.status(); break;
                case "clearReviewRelay":
                    requireIdleForKeyChange();
                    invalidateConnectionCheck();
                    cloud.clearRelay();
                    if (PaidSettings.ENABLED) { oldRelay = cloud.hasRelayCode(); result = !oldRelay; break; }
                    result = cloud.status(); break;
                case "checkConnection":
                    checkConnection(id, checkedSettings(params.has("settings") ? params.getJSONObject("settings") : readSettings()));
                    return;
                case "openApiKeyPage":
                    runOnUiThread(() -> {
                        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://platform.openai.com/api-keys"))); }
                        catch (Exception error) { emitError("API 키 발급 페이지를 열 수 없습니다. 브라우저에서 platform.openai.com을 열어 주세요."); }
                    });
                    result = true; break;
                case "openPrivacyPolicy":
                    runOnUiThread(() -> {
                        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://hebi10.github.io/subtitle-workbench/privacy-policy.html"))); }
                        catch (Exception error) { emitError("개인정보처리방침을 열 수 없습니다. 브라우저에서 hebi10.github.io/subtitle-workbench/privacy-policy.html을 열어 주세요."); }
                    });
                    result = true; break;
                case "pickFileDraft":
                    String pickerKind = params.optString("kind");
                    if (!"file".equals(pickerKind) && !"video".equals(pickerKind))
                        throw new IllegalArgumentException("영상 선택 방법을 확인해 주세요.");
                    boolean videoOnly = "video".equals(pickerKind);
                    startDraftPicker(id, PICK_FILE_DRAFT, FileDraftMedia.picker(videoOnly), FileDraftMedia.documents(videoOnly));
                    return;
                case "pickVideoFolder":
                    startDraftPicker(id, PICK_VIDEO_FOLDER, VideoFolder.picker(), null); return;
                case "searchVideoFolder":
                    result = videoFolder.list(params.optString("query", "")); break;
                case "selectFolderFileDraft":
                    FileDraft folderFile = draftMedia.select(videoFolder.requireVisible(params.getString("id")), true);
                    result = new JSONObject().put("fileDraft", folderFile.bridge(true)); break;
                case "selectRecentFileDraft":
                    String recentUri = store.get(params.getString("jobId")).optString("uri");
                    if (recentUri.isEmpty()) throw new IllegalArgumentException("원본 영상이 있는 작업을 선택해 주세요.");
                    result = new JSONObject().put("fileDraft", draftMedia.select(Uri.parse(recentUri), false).bridge(true)); break;
                case "checkLocalTranslation":
                    checkLocalTranslation(id, trialSettings(params.getJSONObject("settings"))); return;
                case "prepareLocalTranslation":
                    prepareLocalTranslation(id, trialSettings(params.getJSONObject("settings"))); return;
                case "saveFileDraftChoices":
                    if (PaidSettings.ENABLED && !"paid".equals(params.getJSONObject("choices").optString("mode")))
                        throw new IllegalArgumentException("이용 시간으로 진행할 작업을 선택해 주세요.");
                    result = draftMedia.saveChoices(params.getString("draftId"), params.getJSONObject("choices"),
                            localTranslationTrial());
                    break;
                case "startFileDraft":
                    startFileDraft(id, params); return;
                case "pickVideo":
                    FileGenerationSettings.requireCloudMode(params.optString("cloudMode"), cloud.mode());
                    CloudAccess selected = cloud.current();
                    String replacementId = params.optString("replaceJobId", "");
                    if (!replacementId.isEmpty()) {
                        store.requirePrepared(replacementId);
                        CloudJobDestination.requireMatch(store.get(replacementId).getJSONObject("settings"), selected);
                    }
                    JSONObject videoSettings = checkedSettings(params.has("settings") ? params.getJSONObject("settings") : readSettings());
                    CloudJobDestination.pin(videoSettings, selected);
                    startPicker(id, PICK_VIDEO, videoSettings, null, null, null, replacementId); return;
                case "updatePreparedSettings":
                    CloudJobDestination.requireMatch(store.get(params.getString("jobId")).getJSONObject("settings"), cloud.current());
                    result = store.updatePreparedSettings(params.getString("jobId"), params.getJSONObject("settings")); break;
                case "cancelPrepared":
                    result = store.cancelPrepared(params.getString("jobId")); break;
                case "resume":
                    String resumeId = params.getString("jobId");
                    JSONObject resumeJob = store.get(resumeId);
                    if (PaidSettings.ENABLED) {
                        requireTimeApi(resumeJob);
                        if (params.has("translationModel")) throw new IllegalArgumentException("작업의 번역 설정은 바꿀 수 없습니다.");
                    } else if (resumeJob.optBoolean("requiresCloud", true))
                        CloudJobDestination.requireMatch(resumeJob.getJSONObject("settings"), cloud.current());
                    if (queueResume(store, resumeId, params.has("translationModel") ? params.getString("translationModel") : null)) {
                        String requestId = id;
                        runOnUiThread(() -> {
                            // A queued bridge request may outlive this Activity. Keep the durable
                            // queue for next launch instead of starting with a destroyed UI executor.
                            if (destroyed) return;
                            try { JobService.start(this, resumeId); reply(requestId, true, null); }
                            catch (Exception error) {
                                io.execute(() -> {
                                    synchronized (JobStore.WORKER_LOCK) {
                                        if (!JobService.isWorking(resumeId) && "queued".equals(store.get(resumeId).optString("status")))
                                            store.setStatus(resumeId, "paused", "백그라운드 작업을 시작하지 못했습니다. 앱에서 다시 이어해 주세요.");
                                    }
                                    reply(requestId, null, "백그라운드 작업을 시작하지 못했습니다. 앱에서 다시 이어해 주세요.");
                                });
                            }
                        });
                        return;
                    }
                    result = true; break;
                case "pause": JobService.pause(this, params.getString("jobId")); result = true; break;
                case "loadJob": result = jobPayload(params.getString("jobId")); break;
                case "saveCues": {
                    String editedJobId = params.getString("jobId");
                    JSONArray editedCues = checkedCues(params.getJSONArray("cues"));
                    store.saveEdited(editedJobId, editedCues);
                    // Saving is authoritative. Preview refresh is best effort and may never invalidate a committed save.
                    long previewSession = inlinePreview == null ? -1 : inlinePreview.sessionFor(editedJobId);
                    if (previewSession >= 0) {
                        try {
                            PreviewCueIndex savedIndex = new PreviewCueIndex(editedCues);
                            runOnUiThread(() -> { if (!destroyed) inlinePreview.updateCues(editedJobId, previewSession, savedIndex); });
                        } catch (RuntimeException ignored) {
                            runOnUiThread(() -> { if (!destroyed) inlinePreview.cueRefreshFailed(editedJobId, previewSession); });
                        }
                    }
                    result = true; break;
                }
                case "deleteJob":
                    store.deleteCompleted(params.getString("jobId"));
                    result = true; break;
                case "importSubtitles": startPicker(id, IMPORT, null, null, null, null, null); return;
                case "openOfflineModel": openOffline(id, "", null); return;
                case "openLocalModelManager": openOffline(id, OfflineVoskActivity.ENTRY_MODELS, null); return;
                case "pickLocalVideo": openOffline(id, OfflineVoskActivity.ENTRY_FILE, fileGeneration.requireInstalledModel()); return;
                case "openCloudLive":
                    String cloudRequestId = id;
                    runOnUiThread(() -> {
                        try {
                            startActivityForResult(new Intent(this, CloudLiveRecognitionActivity.class), CLOUD_LIVE);
                            reply(cloudRequestId, true, null);
                        } catch (RuntimeException error) {
                            reply(cloudRequestId, null, "GPT 실시간 인식 화면을 열 수 없습니다.");
                        }
                    });
                    return;
                case "openOnDevice":
                    String onDeviceRequestId = id;
                    runOnUiThread(() -> {
                        try {
                            startActivityForResult(new Intent(this, OnDeviceRecognitionActivity.class), ON_DEVICE_STT);
                            reply(onDeviceRequestId, true, null);
                        } catch (RuntimeException error) {
                            reply(onDeviceRequestId, null, "기기의 온디바이스 자막 화면을 열 수 없습니다.");
                        }
                    });
                    return;
                case "importCues":
                    String importedId = store.importCues(params.optString("name", "자막"), checkedCues(params.getJSONArray("cues")));
                    result = jobPayload(importedId); break;
                case "export":
                    String body = params.getString("text");
                    if (body.getBytes(StandardCharsets.UTF_8).length > MAX_TEXT_BYTES) throw new IllegalArgumentException("내보내기 용량을 초과했습니다.");
                    startPicker(id, EXPORT, null, body, params.optString("name", "subtitles.srt"), params.optString("mime", "text/plain"), null); return;
                case "closeInlinePreview":
                    runOnUiThread(() -> { if (!destroyed && inlinePreview != null) inlinePreview.close(); });
                    result = true; break;
                case "openInlinePreview": {
                    String inlineRequestId = id;
                    String inlineJobId = params.getString("jobId");
                    long generation = inlinePreview.generation();
                    JSONObject item = store.get(inlineJobId);
                    Uri media = Uri.parse(item.optString("uri", ""));
                    if (!"completed".equals(item.optString("status")) || !"content".equals(media.getScheme()))
                        throw new IllegalArgumentException("완료된 원본 영상 연결 작업에서만 함께 볼 수 있습니다. 기존 미리보기를 이용해 주세요.");
                    PreviewCueIndex index = new PreviewCueIndex(store.cues(inlineJobId));
                    long startMs = Math.max(0L, params.optLong("positionMs", 0L));
                    runOnUiThread(() -> {
                        if (destroyed || !resumed || !editorScreen || generation != inlinePreview.generation()) {
                            reply(inlineRequestId, null, "편집 화면에서 영상 함께 보기를 다시 선택해 주세요.");
                            return;
                        }
                        try {
                            if (!inlinePreview.open(inlineJobId, media, startMs, index)) {
                                reply(inlineRequestId, null, "편집 공간이 부족합니다. 키보드를 닫거나 전체 화면 미리보기를 이용해 주세요.");
                                return;
                            }
                            reply(inlineRequestId, true, null);
                        } catch (RuntimeException error) {
                            inlinePreview.close();
                            reply(inlineRequestId, null, "영상을 열 수 없습니다. 원본 파일을 확인해 주세요.");
                        }
                    });
                    return;
                }
                case "preview":
                    JSONObject job = store.get(params.getString("jobId"));
                    if (job.optString("uri").isEmpty()) throw new IllegalArgumentException("가져온 자막에는 연결된 영상이 없습니다.");
                    Intent preview = new Intent(this, PreviewActivity.class);
                    preview.putExtra("uri", job.getString("uri"));
                    preview.putExtra("jobId", job.getString("id"));
                    preview.putExtra("positionMs", Math.max(0, params.optLong("positionMs", 0)));
                    runOnUiThread(() -> startActivity(preview));
                    result = true; break;
                default: throw new IllegalArgumentException("지원하지 않는 요청입니다.");
            }
            reply(id, result, null);
        } catch (Exception exception) {
            // Never forward raw network/credential/provider exceptions across the bridge.
            reply(id, null, exception instanceof IllegalArgumentException ? exception.getMessage() : "요청을 처리하지 못했습니다. 작업 상태를 확인하고 다시 시도해 주세요.");
        }
    }

    private boolean hasLegacyModels() {
        OfflineModelInstaller installer = new OfflineModelInstaller(this);
        for (OfflineModelCatalog.Spec model : OfflineModelCatalog.MODELS)
            if (installer.hasLocalData(model)) return true;
        return false;
    }

    private JSONArray visibleJobs(String owner) throws Exception {
        JSONArray all = store.list(), visible = new JSONArray();
        for (int i = 0; i < all.length(); i++) {
            JSONObject job = all.getJSONObject(i);
            JSONObject settings = job.getJSONObject("settings");
            if (!PaidSettings.isPaid(settings) || (!owner.isEmpty() && owner.equals(settings.optString("accountId"))))
                visible.put(job);
        }
        return visible;
    }

    private void requireVisibleJob(String id) throws Exception {
        JSONObject settings = store.get(id).getJSONObject("settings");
        if (PaidSettings.isPaid(settings) && !settings.getString("accountId").equals(timeAccount.snapshot().optString("accountId")))
            throw new IllegalArgumentException("이 작업을 만든 Google 계정으로 로그인해 주세요.");
    }

    private TimeApi requireTimeApi(JSONObject job) throws Exception {
        JSONObject settings = job.getJSONObject("settings");
        if (!PaidSettings.isPaid(settings) || settings.optBoolean("released"))
            throw new IllegalArgumentException("기존 자막은 그대로 보관됩니다. 새 AI 작업은 사용 시간을 확인한 뒤 시작해 주세요.");
        try { return TimeAccount.requireApi(this, settings.getString("accountId")); }
        catch (TimeApi.Failure e) { throw new IllegalArgumentException(e.getMessage()); }
    }

    private void requireQuote(JSONObject settings) throws Exception {
        JSONObject wallet = timeAccount.snapshot();
        if (!PaidSettings.isPaid(settings) || !wallet.optBoolean("signedIn")
                || !wallet.optString("accountId").equals(settings.getString("accountId")))
            throw new IllegalArgumentException("사용 시간을 확인한 Google 계정으로 로그인해 주세요.");
        if (timeAccount.busy() || wallet.optBoolean("stale"))
            throw new IllegalArgumentException("잔액을 다시 확인한 뒤 시작해 주세요.");
        if (!wallet.optBoolean("salesEnabled"))
            throw new IllegalArgumentException("결제 내역을 점검하고 있습니다. 기존 자막은 계속 이용할 수 있습니다.");
        if (wallet.optInt("availableMinutes") < settings.getInt("minutes"))
            throw new IllegalArgumentException("사용 가능한 시간이 부족합니다. 충전 후 다시 시작해 주세요.");
    }

    private JSONObject startTranslation(JSONObject params) throws Exception {
        String sourceId = params.getString("jobId");
        String id = java.util.UUID.fromString(params.getString("requestId")).toString();
        JSONObject settings = PaidSettings.job(new JSONObject().put("translate", true)
                        .put("targetLanguage", params.getString("targetLanguage")), params.optString("accountId"),
                PaidSettings.duration(store.cues(sourceId)), params.optInt("minutes"), true);
        requireQuote(settings);
        synchronized (JobStore.WORKER_LOCK) {
            store.createTranslation(id, sourceId, params.getLong("updatedAt"), settings);
        }
        try { JobService.start(this, id); }
        catch (RuntimeException failure) {
            synchronized (JobStore.WORKER_LOCK) {
                if (!JobService.isWorking(id) && "queued".equals(store.get(id).optString("status")))
                    store.setStatus(id, "paused", "작업 목록에서 번역을 이어해 주세요.");
            }
        }
        return new JSONObject().put("jobId", id);
    }

    private boolean cancelTimeJob(String id) throws Exception {
        JSONObject job = store.get(id);
        if (JobService.isWorking(id) || !("paused".equals(job.getString("status")) || "error".equals(job.getString("status"))))
            throw new IllegalArgumentException("일시정지가 끝난 뒤 취소해 주세요.");
        TimeApi api = requireTimeApi(job);
        try {
            JSONObject status = api.post("cancel", new JSONObject().put("jobId", id));
            if (!"released".equals(status.optString("state")))
                throw new IllegalArgumentException("결과가 이미 저장되었습니다. 이어하기로 결과를 받아 주세요.");
        } catch (TimeApi.Failure failure) {
            if (!"NOT_FOUND".equals(failure.code)) throw new IllegalArgumentException(failure.getMessage());
        }
        store.markReleased(id, "취소된 작업입니다. 이용 시간은 차감되지 않았습니다.");
        return true;
    }

    private JSONObject jobPayload(String id) throws Exception {
        return new JSONObject().put("job", store.get(id)).put("cues", store.cues(id));
    }

    private void openOffline(String id, String entry, OfflineModelCatalog.Spec model) {
        openOffline(id, entry, model, null, null);
    }

    private void openOffline(String id, String entry, OfflineModelCatalog.Spec model, FileDraft draft, JSONObject settings) {
        runOnUiThread(() -> {
            if (destroyed || offlineScreenOpen) {
                if (draft != null) FileDraftMedia.releaseLocal(draft.id);
                if (!destroyed) reply(id, null, "로컬 AI 화면이 이미 열려 있습니다.");
                return;
            }
            try {
                Intent intent = new Intent(this, OfflineVoskActivity.class).putExtra(OfflineVoskActivity.EXTRA_ENTRY, entry);
                if (model != null) intent.putExtra(OfflineVoskActivity.EXTRA_MODEL, model.id);
                if (draft != null) {
                    intent.putExtra(OfflineVoskActivity.EXTRA_DRAFT_ID, draft.id)
                            .putExtra(OfflineVoskActivity.EXTRA_DRAFT_URI, draft.uri)
                            .putExtra(OfflineVoskActivity.EXTRA_DRAFT_NAME, draft.name)
                            .putExtra(OfflineVoskActivity.EXTRA_DRAFT_DURATION, draft.durationMs)
                            .putExtra(OfflineVoskActivity.EXTRA_DRAFT_SETTINGS, settings.toString());
                }
                startActivityForResult(intent, OFFLINE_VOSK);
                offlineScreenOpen = true;
                reply(id, draft == null ? true : new JSONObject().put("local", true), null);
            } catch (Exception error) {
                if (draft != null) FileDraftMedia.releaseLocal(draft.id);
                reply(id, null, "로컬 AI 화면을 열 수 없습니다.");
            }
        });
    }

    static boolean queueFileDraft(JobStore store, String id) {
        synchronized (JobStore.WORKER_LOCK) {
            JSONObject job = store.get(id);
            if (!"paused".equals(job.optString("status")) || !"ready".equals(job.optString("stage"))) return false;
            store.requirePrepared(id);
            return queueResume(store, id, null);
        }
    }

    /** Persist start intent before posting to the UI thread, so key edits cannot race service startup. */
    static boolean queueResume(JobStore store, String id, String model) {
        synchronized (JobStore.WORKER_LOCK) {
            JSONObject job = store.get(id);
            String status = job.optString("status");
            if ("completed".equals(status)) return false;
            if (job.optJSONObject("settings").optBoolean("released"))
                throw new IllegalArgumentException("예약이 해제된 작업은 다시 시작할 수 없습니다.");
            if (JobService.isWorking(id) || "queued".equals(status) || "running".equals(status))
                throw new IllegalArgumentException("작업이 시작되었거나 진행 중인 요청을 정리하고 있습니다. 잠시 기다려 주세요.");
            if (model != null) store.updateTranslationModel(id, model);
            store.setStatus(id, "queued", "");
            return true;
        }
    }

    private JSONObject readSettings() throws Exception {
        SharedPreferences preferences = getSharedPreferences("app_settings", MODE_PRIVATE);
        JSONObject saved = new JSONObject(preferences.getString("settings", "{}"));
        if (PaidSettings.ENABLED) {
            if (!PaidSettings.supported(saved.optString("sourceLanguage", "auto"), saved.optString("targetLanguage", "ko")))
                return PaidSettings.defaults(new JSONObject());
            return PaidSettings.defaults(saved);
        }
        if (preferences.getInt("settingsVersion", 0) < 2) {
            saved = AppSettings.upgrade(saved);
            if (!preferences.edit().putString("settings", saved.toString()).putInt("settingsVersion", 2).remove("keyCheck").commit())
                throw new IllegalStateException("설정을 저장할 수 없습니다.");
        }
        return checkedSettings(saved);
    }

    private static JSONObject checkedSettings(JSONObject settings) throws Exception {
        return AppSettings.checked(settings);
    }

    private Object readConnectionCheck() {
        if (!cloud.isReady()) return JSONObject.NULL;
        try {
            CloudAccess access = cloud.current();
            JSONObject result = new JSONObject(getSharedPreferences("app_settings", MODE_PRIVATE).getString("keyCheck", ""));
            if (!access.mode().equals(result.optString("cloudMode")) || !(access.isRelay() ? access.origin() : "").equals(result.optString("relayOrigin"))) return JSONObject.NULL;
            return result;
        }
        catch (Exception ignored) { return JSONObject.NULL; }
    }

    private void invalidateConnectionCheck() {
        OpenAiClient.Cancellation active = connectionCancellation;
        if (active != null) active.cancel();
        SharedPreferences preferences = getSharedPreferences("app_settings", MODE_PRIVATE);
        if (!preferences.edit().remove("keyCheck").putLong("keyRevision", preferences.getLong("keyRevision", 0) + 1).commit())
            throw new IllegalArgumentException("연결 확인 상태를 저장하지 못했습니다. 다시 시도해 주세요.");
    }

    private void requireIdleForKeyChange() {
        JSONArray jobs = store.list();
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job != null && (JobService.isWorking(job.optString("id")) || "running".equals(job.optString("status")) || "queued".equals(job.optString("status"))))
                throw new IllegalArgumentException("클라우드 연결을 바꾸거나 삭제하려면 진행 중인 작업을 일시정지한 뒤 잠시 기다려 주세요.");
        }
    }

    private void savePersonalKey(String value) {
        requireIdleForKeyChange();
        String key = value.trim();
        if (key.isEmpty() || key.length() > 1024 || key.contains("\n") || key.contains("\r"))
            throw new IllegalArgumentException("유효한 API 키를 입력해 주세요.");
        invalidateConnectionCheck();
        cloud.setPersonalKey(key);
    }

    private void openPersonalKeyDialog(String id, JSONObject settings) {
        runOnUiThread(() -> {
            if (destroyed) return;
            if (keyDialog != null) { reply(id, null, "열려 있는 API 키 입력을 먼저 완료해 주세요."); return; }

            android.widget.EditText input = new android.widget.EditText(this);
            input.setHint("OpenAI API 키");
            input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
            input.setSingleLine(true);
            // Keep the key out of view state, autofill and screen capture.
            input.setSaveEnabled(false);
            input.setImeOptions(android.view.inputmethod.EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
            input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
            android.widget.FrameLayout wrapper = new android.widget.FrameLayout(this);
            int inset = Math.round(24 * getResources().getDisplayMetrics().density);
            wrapper.setPadding(inset, 0, inset, 0);
            wrapper.addView(input, new android.widget.FrameLayout.LayoutParams(-1, -2));
            boolean[] submitted = {false};
            AlertDialog dialog = new AlertDialog.Builder(this)
                    .setTitle("OpenAI API 키 등록")
                    .setMessage("본인의 OpenAI API 키를 이 기기에 암호화해 저장합니다.")
                    .setView(wrapper)
                    .setNegativeButton("취소", null)
                    .setPositiveButton("등록 및 연결 확인", null)
                    .create();
            keyDialog = dialog;
            dialog.setOnDismissListener(event -> {
                input.getText().clear();
                keyDialog = null;
                if (!submitted[0] && !destroyed) reply(id, JSONObject.NULL, null);
            });
            dialog.show();
            if (dialog.getWindow() != null) {
                dialog.getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
                dialog.getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE);
            }
            input.requestFocus();
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
                String key = input.getText().toString().trim();
                if (key.isEmpty()) { input.setError("API 키를 입력해 주세요."); return; }
                submitted[0] = true;
                dialog.dismiss();
                io.execute(() -> {
                    try {
                        savePersonalKey(key);
                        checkConnection(id, settings, CloudAccess.personal(secrets.getKey()));
                    } catch (RuntimeException error) {
                        reply(id, null, error instanceof IllegalArgumentException ? error.getMessage()
                                : "API 키를 저장하지 못했습니다. 다시 시도해 주세요.");
                    }
                });
            });
        });
    }

    private void checkConnection(String requestId, JSONObject settings) {
        checkConnection(requestId, settings, cloud.current());
    }

    private void checkConnection(String requestId, JSONObject settings, CloudAccess access) {
        if (connectionCancellation != null) throw new IllegalArgumentException("API 연결을 확인하고 있습니다. 잠시 기다려 주세요.");
        SharedPreferences preferences = getSharedPreferences("app_settings", MODE_PRIVATE);
        long revision = preferences.getLong("keyRevision", 0);
        String persistedSettings = preferences.getString("settings", "{}");
        OpenAiClient.Cancellation token = new OpenAiClient.Cancellation();
        connectionCancellation = token;
        connectionIo.execute(() -> {
            JSONObject checked = null;
            String failure = null;
            try { checked = new OpenAiClient(access, token).checkConnection(settings); }
            catch (Exception error) {
                failure = token.isCancelled() ? "연결 확인이 취소되었습니다. 다시 확인해 주세요." : connectionError(error, access);
            }
            final JSONObject result = checked;
            final String errorMessage = failure;
            if (destroyed) return;
            try { io.execute(() -> {
                if (connectionCancellation == token) connectionCancellation = null;
                if (destroyed) return;
                boolean unchanged = revision == preferences.getLong("keyRevision", 0)
                        && persistedSettings.equals(preferences.getString("settings", "{}"));
                if (!unchanged || token.isCancelled()) { reply(requestId, null, "클라우드 연결 또는 설정이 바뀌었습니다. 연결을 다시 확인해 주세요."); return; }
                if (result != null) {
                    if (!preferences.edit().putString("keyCheck", result.toString()).commit()) {
                        reply(requestId, null, "연결 확인 결과를 저장하지 못했습니다."); return;
                    }
                } else preferences.edit().remove("keyCheck").apply();
                reply(requestId, result, errorMessage);
            }); } catch (java.util.concurrent.RejectedExecutionException ignored) { }
        });
    }

    private static String connectionError(Exception error, CloudAccess access) {
        if (access.isRelay()) {
            switch (OpenAiClient.failureCode(error)) {
                case "authentication": return "테스트 접근 코드가 유효하지 않습니다. 코드를 다시 입력해 주세요.";
                case "permission": return "테스트 서버의 모델 접근 권한을 확인해 주세요.";
                case "quota": return "테스트 서버의 사용 한도에 도달했습니다.";
                case "server": return "테스트 서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.";
                default: return "테스트 연결을 확인하지 못했습니다. 서버 주소·코드·모델 설정을 확인해 주세요.";
            }
        }
        switch (OpenAiClient.failureCode(error)) {
            case "authentication": return "API 키가 유효하지 않습니다. 키를 다시 입력해 주세요.";
            case "permission": return "이 API 키에 모델 접근 권한이 없습니다. 프로젝트 권한을 확인해 주세요.";
            case "model_unavailable": return "선택한 모델을 사용할 수 없습니다. 모델 이름과 계정 접근 권한을 확인해 주세요.";
            case "quota": return "API 사용 한도 또는 결제 상태를 확인해 주세요.";
            case "rate_limit": return "API 요청이 많습니다. 잠시 뒤 연결을 다시 확인해 주세요.";
            case "network": return "네트워크 연결을 확인한 뒤 다시 시도해 주세요.";
            case "server": return "OpenAI 서버가 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요.";
            default: return "API 연결을 확인하지 못했습니다. 키와 모델 설정을 확인해 주세요.";
        }
    }

    static JSONArray checkedCues(JSONArray cues) throws Exception {
        if (cues.length() > 50000) throw new IllegalArgumentException("자막은 최대 50,000개까지 저장할 수 있습니다.");
        JSONArray checked = new JSONArray();
        for (int i = 0; i < cues.length(); i++) {
            JSONObject cue = cues.getJSONObject(i);
            double start = cue.getDouble("start"), end = cue.getDouble("end");
            if (!Double.isFinite(start) || !Double.isFinite(end) || start < 0 || end <= start)
                throw new IllegalArgumentException("자막 시작·종료 시간을 확인해 주세요.");
            String original = cue.optString("original", ""), translated = cue.optString("translated", "");
            if (original.length() > 10000 || translated.length() > 10000) throw new IllegalArgumentException("자막 문장이 너무 깁니다.");
            JSONObject checkedCue = new JSONObject().put("id", i + 1).put("start", start).put("end", end)
                    .put("original", original).put("translated", translated).put("status", cue.optString("status", "success"));
            String speaker = cue.optString("speaker", "").trim();
            if (speaker.length() > 32) throw new IllegalArgumentException("화자 이름은 32자 이하여야 합니다.");
            if (!speaker.isEmpty()) checkedCue.put("speaker", speaker);
            if (cue.has("speakerScope")) checkedCue.put("speakerScope", cue.get("speakerScope"));
            if ("estimated".equals(cue.optString("timingAccuracy"))) checkedCue.put("timingAccuracy", "estimated");
            checked.put(checkedCue);
        }
        return checked;
    }

    private void startDraftPicker(String id, int requestCode, Intent primary, Intent fallback) {
        runOnUiThread(() -> {
            if (destroyed) return;
            if (pendingId != null) { reply(id, null, "열려 있는 파일 선택을 먼저 완료해 주세요."); return; }
            pendingId = id;
            io.execute(() -> {
                try {
                    documents.save(new JSONObject().put("id", id).put("type", requestCode));
                    runOnUiThread(() -> {
                        if (destroyed) return;
                        try {
                            startActivityForResult(primary, requestCode);
                        } catch (android.content.ActivityNotFoundException unsupported) {
                            if (fallback == null) { failDraftPicker(id); return; }
                            try { startActivityForResult(fallback, requestCode); }
                            catch (RuntimeException error) { failDraftPicker(id); }
                        } catch (RuntimeException error) { failDraftPicker(id); }
                    });
                } catch (Exception error) {
                    runOnUiThread(() -> pendingId = null);
                    reply(id, null, "파일 선택 정보를 저장할 수 없습니다.");
                }
            });
        });
    }

    private void failDraftPicker(String id) {
        pendingId = null;
        io.execute(() -> { try { documents.clear(); } catch (Exception ignored) { } });
        reply(id, null, "파일 선택기를 열 수 없습니다.");
    }

    private void receiveDraftPicker(int requestCode, int resultCode, Intent data) {
        pendingId = null;
        Uri uri = data == null ? null : data.getData();
        io.execute(() -> {
            String requestId = "";
            try {
                JSONObject pending = documents.read();
                if (pending.optInt("type") != requestCode)
                    throw new IllegalArgumentException("파일 선택 정보를 복원하지 못했습니다. 다시 선택해 주세요.");
                requestId = pending.getString("id");
                documents.clear();
                if (resultCode != RESULT_OK || uri == null) {
                    reply(requestId, requestCode == PICK_VIDEO_FOLDER ? JSONObject.NULL
                            : new JSONObject().put("fileDraft", JSONObject.NULL), null);
                    return;
                }
                if (requestCode == PICK_VIDEO_FOLDER) {
                    reply(requestId, videoFolder.select(uri), null);
                    emit("videoFolderChanged", "");
                    return;
                }
                FileDraft selected = draftMedia.select(uri, true);
                shareError = "";
                reply(requestId, new JSONObject().put("fileDraft", selected.bridge(true)), null);
                // The original request callback may be gone if Android restored the Activity.
                emit("fileDraftPicked", "");
            } catch (Exception error) {
                String message = error instanceof IllegalArgumentException ? error.getMessage() : FileDraftMedia.UNREADABLE;
                reply(requestId, null, message);
                emitError(message);
            }
        });
    }

    private void startFileDraft(String id, JSONObject params) throws Exception {
        if (startingFileDraft) throw new IllegalArgumentException("영상을 준비하는 중입니다. 잠시 기다려 주세요.");
        String mode = params.optString("mode");
        if (PaidSettings.ENABLED) {
            if (!"paid".equals(mode)) throw new IllegalArgumentException("이용 시간과 언어를 다시 확인해 주세요.");
            FileDraft selected = draftMedia.require(params.getString("draftId"));
            JSONObject paid = PaidSettings.job(params.getJSONObject("settings"), params.optString("accountId"),
                    selected.durationMs, params.optInt("minutes"), false);
            requireQuote(paid);
            if (selected.durable) launchFileDraft(id, selected, null, paid);
            else confirmDraftCopy(id, selected, null, paid);
            return;
        }
        if (!FileGenerationSettings.LOCAL.equals(mode) && !FileGenerationSettings.PERSONAL.equals(mode))
            throw new IllegalArgumentException("음성 인식 방식을 선택해 주세요.");
        FileDraft draft = draftMedia.require(params.getString("draftId"));
        JSONObject requestedSettings = params.getJSONObject("settings").put("transcriptionEngine", mode);
        OfflineModelCatalog.Spec localModel = null;
        if (FileGenerationSettings.LOCAL.equals(mode)) {
            if (draft.durationMs > OfflineVoskTranscriber.MAX_FILE_US / 1000L)
                throw new IllegalArgumentException("로컬 AI는 최대 60분까지 지원합니다. 짧은 파일이나 다른 방식을 선택해 주세요.");
            localModel = fileGeneration.requireInstalledModel();
            requestedSettings.put("sourceLanguage", localModel.language);
        }
        JSONObject settings = checkedSettings(requestedSettings);
        if (AppSettings.LOCAL.equals(AppSettings.translationEngine(settings))) {
            requireLocalTranslationTrial();
            if (!com.google.android.gms.tasks.Tasks.await(LocalTranslation.isReady(settings), 5,
                    java.util.concurrent.TimeUnit.SECONDS))
                throw new IllegalArgumentException("기기 번역 언어 모델을 먼저 다운로드해 주세요.");
        }
        if (AppSettings.requiresCloud(settings)) validatePersonalFileAccess();
        if (draft.durable) launchFileDraft(id, draft, localModel, settings);
        else confirmDraftCopy(id, draft, localModel, settings);
    }

    private boolean localTranslationTrial() {
        return (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private void requireLocalTranslationTrial() {
        if (!localTranslationTrial()) throw new IllegalArgumentException("기기 번역은 테스트 앱에서 사용할 수 있습니다.");
    }

    private JSONObject trialSettings(JSONObject requested) throws Exception {
        requireLocalTranslationTrial();
        if (AppSettings.LOCAL.equals(AppSettings.transcriptionEngine(requested)))
            requested.put("sourceLanguage", fileGeneration.requireInstalledModel().language);
        return checkedSettings(requested.put("translationEngine", AppSettings.LOCAL));
    }

    private void checkLocalTranslation(String id, JSONObject settings) {
        LocalTranslation.isReady(settings).addOnCompleteListener(checked -> {
            if (checked.isSuccessful()) reply(id, checked.getResult(), null);
            else reply(id, null, "기기 번역 모델을 확인하지 못했습니다.");
        });
    }

    private void prepareLocalTranslation(String id, JSONObject settings) {
        LocalTranslation.download(settings).addOnCompleteListener(download -> {
            if (download.isSuccessful()) reply(id, true, null);
            else reply(id, null, "기기 번역 모델을 다운로드하지 못했습니다. Wi-Fi와 저장 공간을 확인해 주세요.");
        });
    }

    private CloudAccess validatePersonalFileAccess() {
        CloudAccess access = CloudAccess.personal(secrets.getKey());
        if (!CloudAccess.PERSONAL.equals(cloud.mode())) requireIdleForKeyChange();
        return access;
    }

    private void ensurePersonalFileAccess(JSONObject settings) throws Exception {
        CloudAccess access = validatePersonalFileAccess();
        if (!CloudAccess.PERSONAL.equals(cloud.mode())) {
            invalidateConnectionCheck();
            cloud.usePersonal();
        }
        CloudJobDestination.pin(settings, access);
    }

    private void confirmDraftCopy(String id, FileDraft draft, OfflineModelCatalog.Spec model, JSONObject settings) {
        startingFileDraft = true;
        runOnUiThread(() -> {
            if (destroyed) return;
            new AlertDialog.Builder(this)
                    .setTitle("동영상 사본을 만든 뒤 시작할까요?")
                    .setMessage("공유한 영상의 접근 권한은 일시적입니다. 앱 저장 공간에 사본을 만들면 작업을 다시 열 수 있습니다.")
                    .setNegativeButton("취소", (dialog, which) -> finishDraftCopy(id))
                    .setOnCancelListener(dialog -> finishDraftCopy(id))
                    .setPositiveButton("사본 만든 뒤 시작", (dialog, which) -> copyDraft(id, draft, model, settings))
                    .show();
        });
    }

    private void finishDraftCopy(String id) {
        if (!destroyed) io.execute(() -> { startingFileDraft = false; reply(id, JSONObject.NULL, null); });
    }

    private void copyDraft(String id, FileDraft draft, OfflineModelCatalog.Spec model, JSONObject settings) {
        if (destroyed) return;
        CancellationSignal cancellation = new CancellationSignal();
        copyingDraft = cancellation;
        android.widget.ProgressBar progress = new android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setIndeterminate(true);
        progress.setMax(100);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("동영상 사본을 만드는 중")
                .setView(progress).setCancelable(false).setNegativeButton("중단", (window, which) -> cancellation.cancel()).show();
        io.execute(() -> {
            try {
                FileDraft selected = draftMedia.copy(draftMedia.require(draft.id), cancellation, percent ->
                        runOnUiThread(() -> {
                            if (destroyed) return;
                            progress.setIndeterminate(false);
                            progress.setProgress(percent);
                        }));
                cancellation.throwIfCanceled();
                if (!destroyed) launchFileDraft(id, selected, model, settings);
            } catch (OperationCanceledException cancelled) {
                reply(id, JSONObject.NULL, null);
            } catch (Exception error) {
                reply(id, null, cancellation.isCanceled() ? null : error instanceof IllegalArgumentException
                        ? error.getMessage() : "동영상 사본을 만들 수 없습니다. ‘파일에서 찾기’에서 다시 선택해 주세요.");
            } finally {
                startingFileDraft = false;
                runOnUiThread(() -> { copyingDraft = null; if (dialog.isShowing()) dialog.dismiss(); });
            }
        });
    }

    private void launchFileDraft(String id, FileDraft draft, OfflineModelCatalog.Spec localModel,
                                 JSONObject settings) throws Exception {
        String jobId;
        JSONObject payload;
        synchronized (FileDraftMedia.ADMISSION_LOCK) {
            FileDraft latest = draftMedia.require(draft.id);
            if (!latest.uri.equals(draft.uri) || !latest.durable)
                throw new IllegalArgumentException("선택한 영상이 바뀌었습니다. 새 작업의 영상 정보를 확인해 주세요.");
            if (PaidSettings.ENABLED) requireQuote(settings);
            else if (AppSettings.requiresCloud(settings)) ensurePersonalFileAccess(settings);
            if (localModel != null) {
                FileDraftMedia.reserveLocal(draft.id);
                openOffline(id, OfflineVoskActivity.ENTRY_FILE, localModel, draft, settings);
                return;
            }
            if (getCacheDir().getUsableSpace() < 64L * 1024 * 1024)
                throw new IllegalArgumentException("오디오 추출을 위해 기기 저장 공간을 64MB 이상 확보해 주세요.");
            String claimed = draftMedia.queuedJob(draft.id);
            jobId = claimed.isEmpty() ? store.createPrepared(draft.uri, draft.name, draft.durationMs, settings) : claimed;
            if (PaidSettings.ENABLED && !claimed.isEmpty()) {
                JSONObject existing = store.get(claimed).getJSONObject("settings");
                requireTimeApi(store.get(claimed));
                for (String field : new String[]{"accountId", "minutes", "sourceLanguage", "targetLanguage", "translate"}) {
                    if (!existing.get(field).equals(settings.get(field)))
                        throw new IllegalArgumentException("이미 등록된 작업입니다. 작업 목록에서 기존 설정을 확인해 주세요.");
                }
            }
            if (claimed.isEmpty()) {
                try { draftMedia.claim(draft.id, jobId); }
                catch (RuntimeException error) { store.cancelPrepared(jobId); throw error; }
            }
            queueFileDraft(store, jobId);
            try { draftMedia.clear(draft.id); }
            catch (RuntimeException ignored) { /* A queued job remains recoverable if the device cannot clear its draft. */ }
            payload = jobPayload(jobId);
        }
        runOnUiThread(() -> {
            if (destroyed) return;
            try {
                JobService.start(this, jobId);
                reply(id, payload, null);
            } catch (RuntimeException error) {
                io.execute(() -> {
                    final String message = "백그라운드 작업을 시작하지 못했습니다. 작업 화면에서 다시 이어해 주세요.";
                    try {
                        JSONObject recovered;
                        synchronized (JobStore.WORKER_LOCK) {
                            String status = store.get(jobId).optString("status");
                            boolean active = JobService.isWorking(jobId) || "running".equals(status) || "completed".equals(status);
                            if (!active && "queued".equals(status)) store.setStatus(jobId, "paused", message);
                            recovered = jobPayload(jobId).put("started", active);
                            if (!active) recovered.put("startError", message);
                        }
                        reply(id, recovered, null);
                    } catch (Exception ignored) { reply(id, null, message); }
                });
            }
        });
    }

    private void startPicker(String id, int type, JSONObject settings, String exportText, String name, String mime, String replaceJobId) {
        runOnUiThread(() -> {
            if (pendingId != null) { reply(id, null, "열려 있는 파일 선택을 먼저 완료해 주세요."); return; }
            pendingId = id;
            Intent intent;
            if (type == EXPORT) {
                intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).setType(mime).putExtra(Intent.EXTRA_TITLE, name);
            } else {
                intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*");
                if (type == PICK_VIDEO) intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"video/*", "audio/*"});
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            }
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            io.execute(() -> {
                try {
                    documents.save(new JSONObject().put("id", id).put("type", type)
                            .put("settings", checkedSettings(settings == null ? new JSONObject() : settings))
                            .put("replaceJobId", replaceJobId == null ? JSONObject.NULL : replaceJobId)
                            .put("text", exportText == null ? JSONObject.NULL : exportText));
                    runOnUiThread(() -> {
                        if (destroyed) return;
                        try { startActivityForResult(intent, type); }
                        catch (Exception exception) { pendingId = null; reply(id, null, "파일 선택기를 열 수 없습니다."); }
                    });
                } catch (Exception error) {
                    runOnUiThread(() -> pendingId = null);
                    reply(id, null, "파일 선택 정보를 저장할 수 없습니다. 기기 저장 공간을 확인해 주세요.");
                }
            });
        });
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SubtitlePlayUpdate.REQUEST_CODE) {
            if (playUpdate != null) playUpdate.onResult(resultCode);
            return;
        }
        if (requestCode == PICK_FILE_DRAFT || requestCode == PICK_VIDEO_FOLDER) {
            receiveDraftPicker(requestCode, resultCode, data);
            return;
        }
        if (requestCode == ON_DEVICE_STT || requestCode == CLOUD_LIVE || requestCode == OFFLINE_VOSK) {
            if (requestCode == OFFLINE_VOSK) {
                offlineScreenOpen = false;
                offlineScreenReturned = true;
                openFileGenerationSettings = data != null && data.getBooleanExtra(OfflineVoskActivity.EXTRA_CHANGE_METHOD, false);
            }
            String storedJobId = data == null ? null : data.getStringExtra("jobId");
            if (resultCode == RESULT_OK && storedJobId != null) {
                String savedDraft = data.getStringExtra(OfflineVoskActivity.EXTRA_DRAFT_ID);
                if (savedDraft != null) io.execute(() -> { try { draftMedia.clear(savedDraft); } catch (RuntimeException ignored) { } });
                pendingOnDeviceJobId = storedJobId;
                pendingCaptionMode = requestCode == CLOUD_LIVE ? "GPT 실시간" :
                        requestCode == OFFLINE_VOSK ? "독립 로컬 AI" : "온디바이스";
            }
            return;
        }
        if (requestCode != PICK_VIDEO && requestCode != IMPORT && requestCode != EXPORT) return;
        pendingId = null;
        Uri uri = data == null ? null : data.getData();
        int grantFlags = data == null ? 0 : data.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION;
        if (uri != null && requestCode == PICK_VIDEO && Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 104);
        io.execute(() -> {
            String id = "";
            try {
                JSONObject pending = documents.read();
                id = pending.getString("id");
                if (pending.getInt("type") != requestCode) throw new IllegalArgumentException("파일 선택 결과가 일치하지 않습니다. 다시 선택해 주세요.");
                if (resultCode != RESULT_OK || uri == null) { documents.clear(); reply(id, JSONObject.NULL, null); return; }
                JSONObject settings = pending.getJSONObject("settings");
                String exportText = pending.isNull("text") ? null : pending.getString("text");
                if (requestCode == PICK_VIDEO) {
                    if ((grantFlags & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0) throw new IllegalArgumentException("이 저장소는 읽기 권한을 제공하지 않습니다. 기기에 저장된 파일을 선택해 주세요.");
                    getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    MediaChunks.Info info = new MediaChunks(this).inspect(uri);
                    if (!info.hasAudio || info.durationMs <= 0) throw new IllegalArgumentException("읽을 수 있는 음성 트랙이 있는 영상을 선택해 주세요.");
                    if (info.durationMs > JobStore.MAX_DURATION_MS) throw new IllegalArgumentException("최대 3시간(180분) 영상까지 지원합니다. 더 짧은 영상을 선택해 주세요.");
                    if (getCacheDir().getUsableSpace() < 64L * 1024 * 1024)
                        throw new IllegalArgumentException("오디오 추출과 작업 저장을 위해 기기 저장 공간을 64MB 이상 확보해 주세요.");
                    String replaceJobId = pending.optString("replaceJobId", "");
                    String jobId = replaceJobId.isEmpty() ? store.createPrepared(uri.toString(), info.displayName, info.durationMs, settings)
                            : store.replacePrepared(replaceJobId, uri.toString(), info.displayName, info.durationMs, settings).getString("id");
                    reply(id, jobPayload(jobId), null);
                    emitNotice("영상이 준비되었습니다. 작업 정보를 확인한 뒤 생성 시작을 눌러 주세요.");
                } else if (requestCode == IMPORT) {
                    try (InputStream stream = getContentResolver().openInputStream(uri)) {
                        if (stream == null) throw new IllegalArgumentException("파일을 읽을 수 없습니다.");
                        reply(id, new JSONObject().put("name", displayName(uri)).put("text", readText(stream)), null);
                    }
                } else {
                    try (OutputStream stream = getContentResolver().openOutputStream(uri, "wt")) {
                        if (stream == null || exportText == null) throw new IllegalArgumentException("파일을 저장할 수 없습니다.");
                        stream.write(exportText.getBytes(StandardCharsets.UTF_8));
                        stream.flush();
                    }
                    reply(id, true, null);
                    emitNotice("자막 파일을 저장했습니다.");
                }
                documents.clear();
            } catch (Exception error) {
                String safeMessage = error instanceof IllegalArgumentException ? error.getMessage() : "파일 접근에 실패했습니다. 기기에 저장된 파일을 다시 선택해 주세요.";
                reply(id, null, safeMessage);
                emitError(safeMessage);
            }
        });
    }

    private String displayName(Uri uri) {
        try (Cursor cursor = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) return cursor.getString(0);
        } catch (Exception ignored) { }
        return "subtitles.srt";
    }

    static String readText(InputStream stream) throws Exception {
        ByteArrayOutputStream result = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.read(buffer)) != -1) {
            if (result.size() + read > MAX_TEXT_BYTES) throw new IllegalArgumentException("자막 파일은 8MB 이하로 선택해 주세요.");
            result.write(buffer, 0, read);
        }
        return result.toString(StandardCharsets.UTF_8.name());
    }

    private void reply(String id, Object result, String error) {
        try {
            JSONObject response = new JSONObject().put("id", id).put("result", result == null ? JSONObject.NULL : result)
                    .put("error", error == null ? JSONObject.NULL : error);
            runOnUiThread(() -> { if (!destroyed) web.evaluateJavascript("window.nativeResult && window.nativeResult(" + response + ")", null); });
        } catch (Exception ignored) { }
    }

    private void emitError(String message) {
        emit("error", message);
    }

    private void emitNotice(String message) { emit("notice", message); }

    private void emitSubscriptionState() {
        if (destroyed || web == null || monetization == null) return;
        web.evaluateJavascript("window.nativeEvent && window.nativeEvent({type:'subscription', verified:"
                + monetization.subscriptionVerified() + "})", null);
    }

    private void emit(String type, String message) {
        try {
            JSONObject event = new JSONObject().put("type", type).put("message", message);
            runOnUiThread(() -> { if (!destroyed) web.evaluateJavascript("window.nativeEvent && window.nativeEvent(" + event + ")", null); });
        } catch (Exception ignored) { }
    }

    @Override protected void onPause() {
        resumed = false;
        if (playUpdate != null) playUpdate.onPause();
        if (inlinePreview != null) inlinePreview.close();
        if (web != null) web.onPause();
        if (monetization != null) monetization.pause();
        super.onPause();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        if (timeAccount != null) timeAccount.close();
        if (playUpdate != null) playUpdate.onDestroy();
        if (inlinePreview != null) inlinePreview.close();
        if (keyDialog != null) keyDialog.dismiss();
        if (copyingDraft != null) copyingDraft.cancel();
        OpenAiClient.Cancellation active = connectionCancellation;
        if (active != null) active.cancel();
        connectionIo.shutdownNow();
        io.execute(() -> store.close());
        io.shutdown();
        if (monetization != null) monetization.destroy();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
