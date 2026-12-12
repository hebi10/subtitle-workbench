package com.haebi.subtitle;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Bundle;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.InstallStateUpdatedListener;
import com.google.android.play.core.install.model.ActivityResult;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.InstallStatus;
import com.google.android.play.core.install.model.UpdateAvailability;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Activity-owned Play lifecycle, isolated from WebView navigation and document data. */
final class SubtitlePlayUpdate {
    static final int REQUEST_CODE = 110;

    interface IdleCheck {
        void check(Consumer<Boolean> callback);
    }

    private final Activity activity;
    private final AppUpdateManager manager;
    private final BooleanSupplier nativeIdle;
    private final IdleCheck webIdle;
    private final Runnable render;
    private final boolean preview;
    private boolean offerDeferred;
    private boolean installDeferred;
    private boolean requestedDownload;
    private boolean observedDownload;
    private boolean failed;
    private boolean checkingAction;
    private boolean installing;
    private boolean resumed;
    private boolean destroyed;
    private int stateRequest;
    private int actionRequest;
    private String phase = "";

    private final InstallStateUpdatedListener listener = this::onInstallState;

    private void onInstallState(com.google.android.play.core.install.InstallState state) {
        if (destroyed) return;
        stateRequest++;
        int status = state.installStatus();
        if (status == InstallStatus.FAILED || status == InstallStatus.CANCELED) {
            finishAttempt(status == InstallStatus.FAILED);
            refresh();
        } else if (status == InstallStatus.INSTALLED) {
            finishAttempt(false);
            phase = "";
        } else {
            String next = installationPhase(status);
            if (next != null) applySnapshot(next, status);
        }
        render.run();
    }

    SubtitlePlayUpdate(Activity activity, Bundle state, BooleanSupplier nativeIdle, IdleCheck webIdle, Runnable render) {
        this.activity = activity;
        this.nativeIdle = nativeIdle;
        this.webIdle = webIdle;
        this.render = render;
        manager = AppUpdateManagerFactory.create(activity);
        if (state != null) {
            offerDeferred = state.getBoolean("playOfferDeferred");
            installDeferred = state.getBoolean("playInstallDeferred");
            requestedDownload = state.getBoolean("playRequested");
            observedDownload = state.getBoolean("playDownloading");
            failed = state.getBoolean("playFailed");
        }
        String demo = (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0
                ? activity.getIntent().getStringExtra("play_update_preview") : null;
        if ("available".equals(demo)) phase = "download";
        else if ("downloaded".equals(demo)) phase = "install";
        else if ("store".equals(demo)) phase = "store";
        preview = !phase.isEmpty();
        if (!preview) manager.registerListener(listener);
    }

    void onResume() {
        resumed = true;
        refresh();
        render.run();
    }

    void onPause() {
        resumed = false;
        actionRequest++;
        checkingAction = false;
        render.run();
    }

    void onDestroy() {
        destroyed = true;
        stateRequest++;
        if (!preview) manager.unregisterListener(listener);
    }

    void save(Bundle state) {
        state.putBoolean("playOfferDeferred", offerDeferred);
        state.putBoolean("playInstallDeferred", installDeferred);
        state.putBoolean("playRequested", requestedDownload);
        state.putBoolean("playDownloading", observedDownload);
        state.putBoolean("playFailed", failed);
    }

    void onResult(int resultCode) {
        requestedDownload = resultCode == Activity.RESULT_OK;
        if (!requestedDownload) {
            observedDownload = false;
            failed = resultCode == ActivityResult.RESULT_IN_APP_UPDATE_FAILED;
        }
        refresh();
        render.run();
    }

    String prompt() {
        if (!resumed || installing || !nativeIdle.getAsBoolean()) return "";
        if ("install".equals(phase)) return installDeferred ? "" : phase;
        if ("download".equals(phase) || "store".equals(phase)) {
            return offerDeferred && !failed ? "" : phase;
        }
        return "";
    }

    boolean isBusy() { return checkingAction || installing; }

    boolean hasFailed() { return failed; }

    void dismiss(String requested) {
        if (requested.isEmpty() || !requested.equals(phase)) return;
        actionRequest++;
        checkingAction = false;
        if ("install".equals(requested)) installDeferred = true;
        else offerDeferred = true;
        failed = false;
        render.run();
    }

    void confirm(String requested) {
        if (requested.isEmpty() || isBusy() || !requested.equals(prompt())) return;
        if (preview) {
            dismiss(requested);
            if ("download".equals(requested)) phase = "install";
            else if ("install".equals(requested)) phase = "";
            render.run();
            return;
        }

        int request = ++actionRequest;
        stateRequest++;
        checkingAction = true;
        render.run();
        manager.getAppUpdateInfo().addOnSuccessListener(info -> {
            if (destroyed || request != actionRequest) return;
            applySnapshot(phase(info), info.installStatus());
            webIdle.check(idle -> {
                if (destroyed || request != actionRequest) return;
                checkingAction = false;
                if (idle && requested.equals(prompt())) {
                    failed = false;
                    if ("download".equals(requested)) startDownload(info);
                    else if ("store".equals(requested)) {
                        if (openStore()) offerDeferred = true;
                        else failed = true;
                    } else {
                        installing = true;
                        manager.completeUpdate().addOnFailureListener(error -> {
                            if (destroyed) return;
                            finishAttempt(true);
                            render.run();
                        });
                    }
                }
                render.run();
            });
        }).addOnFailureListener(error -> {
            if (destroyed || request != actionRequest) return;
            checkingAction = false;
            failed = true;
            render.run();
        });
    }

    private void refresh() {
        if (preview || destroyed) return;
        int request = ++stateRequest;
        manager.getAppUpdateInfo().addOnSuccessListener(info -> {
            if (request != stateRequest) return;
            applySnapshot(phase(info), info.installStatus());
            render.run();
        }).addOnFailureListener(error -> {
            if (request != stateRequest || failed || "install".equals(phase)) return;
            phase = "";
            render.run();
        });
    }

    private void startDownload(AppUpdateInfo info) {
        try {
            boolean started = manager.startUpdateFlowForResult(info, activity,
                    AppUpdateOptions.newBuilder(AppUpdateType.FLEXIBLE).build(), REQUEST_CODE);
            if (started) offerDeferred = true;
            else failed = true;
        } catch (IntentSender.SendIntentException error) {
            failed = true;
        }
    }

    private void applySnapshot(String next, int status) {
        if ("progress".equals(next)) observedDownload = true;
        if (status == InstallStatus.FAILED) finishAttempt(true);
        else if (status == InstallStatus.CANCELED || status == InstallStatus.INSTALLED ||
                ("install".equals(next) && !installing)) finishAttempt(false);
        else if (requestedDownload && observedDownload &&
                ("download".equals(next) || "store".equals(next))) finishAttempt(true);
        phase = next;
    }

    private void finishAttempt(boolean attemptFailed) {
        if (requestedDownload || installing) failed = attemptFailed;
        requestedDownload = false;
        observedDownload = false;
        installing = false;
    }

    private boolean openStore() {
        String packageName = activity.getPackageName();
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + packageName))
                    .setPackage("com.android.vending"));
            return true;
        } catch (ActivityNotFoundException missingPlay) {
            try {
                activity.startActivity(new Intent(Intent.ACTION_VIEW,
                        Uri.parse("https://play.google.com/store/apps/details?id=" + packageName)));
                return true;
            } catch (ActivityNotFoundException missingBrowser) {
                return false;
            }
        }
    }

    private static String phase(AppUpdateInfo info) {
        String progress = installationPhase(info.installStatus());
        if (progress != null) return progress;
        if (info.updateAvailability() != UpdateAvailability.UPDATE_AVAILABLE) return "";
        return info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE) ? "download" : "store";
    }

    private static String installationPhase(int status) {
        if (status == InstallStatus.DOWNLOADED) return "install";
        if (status == InstallStatus.PENDING || status == InstallStatus.DOWNLOADING
                || status == InstallStatus.INSTALLING) return "progress";
        return null;
    }
}
