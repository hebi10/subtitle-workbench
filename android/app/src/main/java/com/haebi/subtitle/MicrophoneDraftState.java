package com.haebi.subtitle;

import org.json.JSONArray;
import org.json.JSONException;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

/** Main-thread draft retained across configuration changes. Capture belongs to the Activity. */
final class MicrophoneDraftState {
    interface CaptionWriter {
        String write(JSONArray cues) throws Exception;
    }

    final OnDeviceCueDraft cues = new OnDeviceCueDraft();
    int languageIndex;
    private long recordingOriginMs = -1;
    private CompletableFuture<String> pendingSave;

    long elapsedFromFirstCapture(long elapsedMs) {
        if (recordingOriginMs < 0) recordingOriginMs = elapsedMs;
        return elapsedMs - recordingOriginMs;
    }

    CompletableFuture<String> pendingSave() { return pendingSave; }

    CompletableFuture<String> save(Executor executor, CaptionWriter writer) throws JSONException {
        if (pendingSave != null) return pendingSave;
        JSONArray snapshot = cues.snapshot();
        CompletableFuture<String> result = new CompletableFuture<>();
        pendingSave = result;
        executor.execute(() -> {
            try { result.complete(writer.write(snapshot)); }
            catch (Exception error) { result.completeExceptionally(error); }
        });
        return result;
    }

    void clearFailedSave(CompletableFuture<String> result) {
        if (pendingSave == result && result.isCompletedExceptionally()) pendingSave = null;
    }
}
