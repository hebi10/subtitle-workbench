package com.haebi.subtitle;

import android.content.Context;
import android.net.Uri;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.List;

/** A single server reservation covers the file, regardless of chunk/restart count. */
final class PaidJobProcessor {
    interface Progress {
        void set(String id, String stage, int chunk, Integer percent, String label);
    }
    private final Context context;
    private final JobStore store;
    private final Progress progress;
    private final OpenAiClient.Cancellation token;
    private final TimeApi api;
    private final String id;
    private final long duration;
    private final JSONObject settings;
    private final int count;
    private final boolean text;

    PaidJobProcessor(Context context, JobStore store, JSONObject job, OpenAiClient.Cancellation token,
                     Progress progress) throws Exception {
        this.context = context;
        this.store = store;
        this.progress = progress;
        this.token = token;
        id = job.getString("id");
        settings = job.getJSONObject("settings");
        duration = job.getLong("durationMs");
        text = "text".equals(settings.getString("kind"));
        count = job.getInt("totalChunks");
        if (settings.optBoolean("released") || count != (text ? 1 : segments().size()))
            throw new IllegalArgumentException("사용 시간과 작업 상태를 확인해 주세요.");
        PaidSettings.job(settings, settings.getString("accountId"), duration, settings.getInt("minutes"), text);
        api = TimeAccount.requireApi(context, settings.getString("accountId"));
    }

    private List<ChunkPlan.Segment> segments() {
        return ChunkPlan.create(duration, AppSettings.TEXT_TRANSCRIPTION_CHUNK_MS, 0);
    }

    private void check() throws Exception {
        token.check();
        if (!"running".equals(store.get(id).optString("status"))) { token.cancel(); token.check(); }
    }

    private JSONObject status() throws Exception {
        try { return api.post("start", new JSONObject().put("jobId", id)); }
        catch (TimeApi.Failure e) {
            if ("NOT_FOUND".equals(e.code)) return null;
            throw e;
        }
    }

    private JSONObject request(String fingerprint) throws Exception {
        return new JSONObject().put("jobId", id).put("kind", text ? "text" : "file")
                .put("fingerprint", fingerprint).put("minutes", settings.getInt("minutes")).put("durationMs", duration)
                .put("sourceLanguage", settings.getString("sourceLanguage"))
                .put("targetLanguage", settings.getBoolean("translate") ? settings.getString("targetLanguage") : "");
    }

    void run() throws Exception {
        check();
        if (store.get(id).getInt("completedChunks") == count) return;
        progress.set(id, "running", -1, null, "기존 예약과 저장된 결과 확인 중");
        JSONObject state = status();
        try {
            if (state == null || "held".equals(state.getString("state"))) {
                if (text) {
                    JSONArray source = PaidSettings.source(store.originalCues(id));
                    byte[] bytes = source.toString().getBytes(StandardCharsets.UTF_8);
                    String hash = String.format(java.util.Locale.ROOT, "%064x",
                            new java.math.BigInteger(1, MessageDigest.getInstance("SHA-256").digest(bytes)));
                    check();
                    progress.set(id, "translating", 0, null, "원문을 보존하고 번역하는 중");
                    state = api.post("start", request(hash).put("cues", source));
                } else {
                    state = uploadFile(state);
                }
            }
        } catch (TimeApi.Failure error) {
            // A lost response is not proof of failure. Never create a replacement job or charge.
            if ("AUTH_REQUIRED".equals(error.code) || "INSUFFICIENT_MINUTES".equals(error.code)) throw error;
            check();
            try { state = status(); } catch (TimeApi.Failure ignored) { throw error; }
            if (state == null || "held".equals(state.optString("state"))) throw error;
            if ("released".equals(state.optString("state"))) {
                store.markReleased(id, error.getMessage() + " 예약이 해제되었습니다.");
                return;
            }
        }
        if ("released".equals(state.getString("state"))) {
            store.markReleased(id, "예약이 해제되었습니다. 사용 내역을 확인해 주세요.");
            return;
        }
        if (!"completed".equals(state.getString("state")) || state.getInt("nextIndex") != count)
            throw new TimeApi.Failure("NOT_READY", 409);
        recoverResults();
    }

    private JSONObject uploadFile(JSONObject state) throws Exception {
        check();
        Uri uri = Uri.parse(store.get(id).getString("uri"));
        MediaChunks media = new MediaChunks(context);
        progress.set(id, "running", -1, null, "원본 파일과 길이를 확인하는 중");
        SourceFingerprint identity = SourceFingerprint.read(context, uri, token::isCancelled);
        MediaChunks.Info info = media.inspect(uri, token::isCancelled);
        if (!info.hasAudio || info.durationMs != duration) throw new IllegalArgumentException("원본 음성과 길이가 달라졌습니다. 파일을 다시 확인해 주세요.");
        store.verifyOriginalIdentity(id, identity.sha256);
        check();
        if (state == null) state = api.post("start", request(identity.sha256));
        JobService.WALLET_REVISION.incrementAndGet();
        if (!"held".equals(state.getString("state"))) return state;
        int next = state.getInt("nextIndex");
        if (next < 0 || next >= count) throw new TimeApi.Failure("INVALID_RESPONSE", 0);
        for (ChunkPlan.Segment segment : segments()) {
            int index = segment.index;
            if (index < next) continue;
            check();
            identity.requireSameDescriptor(context, uri, token::isCancelled);
            String position = (index + 1) + "/" + count;
            File file = new File(new File(context.getCacheDir(), "subtitle-engine"), "subtitle-audio-" + id + "-" + index + ".m4a");
            try {
                progress.set(id, "extracting", index, null, "오디오 추출 " + position);
                media.export(uri, file, segment.startMs, segment.endMs, token::isCancelled,
                        percent -> progress.set(id, "extracting", index, percent, "오디오 추출 " + position));
                identity.requireSameDescriptor(context, uri, token::isCancelled);
                check();
                // 30 seconds of AAC is normally ~240 kB. Bound before allocating or encoding.
                if (file.length() <= 0 || file.length() > 1_500_000L)
                    throw new IllegalArgumentException("추출한 오디오 크기를 확인해 주세요.");
                String audio = Base64.getEncoder().encodeToString(Files.readAllBytes(file.toPath()));
                progress.set(id, "transcribing", index, null, "자막 생성 " + position);
                check();
                state = api.post("chunk", new JSONObject().put("jobId", id).put("index", index).put("audio", audio));
                if (!"held".equals(state.getString("state"))) return state;
                if (state.getInt("nextIndex") != index + 1) throw new TimeApi.Failure("CONFLICT", 409);
            } finally {
                // Only the regenerable 30-second cache created above. Never the source.
                if (file.exists()) file.delete();
            }
        }
        return state;
    }

    private void recoverResults() throws Exception {
        for (int index = 0; index < count; index++) {
            check();
            if (store.isChunkComplete(id, index)) continue;
            if (!store.hasTranscription(id, index)) {
                progress.set(id, "checkpoint", index, null, "자막 저장 " + (index + 1) + "/" + count);
                JSONArray cues;
                try {
                    cues = api.post("result", new JSONObject().put("jobId", id).put("index", index)).getJSONArray("cues");
                } catch (TimeApi.Failure failure) {
                    if ("EXPIRED".equals(failure.code))
                        throw new IllegalArgumentException("결과 보관 기간이 지났습니다. 다시 결제하지 말고 사용 내역에서 복구를 문의해 주세요.");
                    throw failure;
                }
                if (text) cues = PaidSettings.merge(store.originalCues(id), cues);
                else {
                    int previous = store.get(id).getInt("cueCount");
                    for (int i = 0; i < cues.length(); i++) {
                        JSONObject cue = cues.getJSONObject(i);
                        if (cue.getDouble("end") > duration / 1000.0 || cue.getString("original").trim().isEmpty()
                                || (settings.getBoolean("translate") && cue.optString("translated").trim().isEmpty()))
                            throw new TimeApi.Failure("INVALID_RESPONSE", 0);
                        cue.put("id", previous + i + 1).put("status", "success");
                    }
                }
                check();
                store.saveTranscription(id, index, new JSONObject(), cues, 0);
            }
            store.completeChunk(id, index);
        }
    }
}
