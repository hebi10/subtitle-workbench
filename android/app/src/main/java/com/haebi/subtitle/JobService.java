package com.haebi.subtitle;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** One foreground service and one sequential worker own all processing and checkpoints. */
public final class JobService extends Service {
    private static final String START = "com.haebi.subtitle.START";
    private static final String PAUSE = "com.haebi.subtitle.PAUSE";
    private static final String RECOVER = "com.haebi.subtitle.RECOVER";
    private static final String CHANNEL = "subtitle_processing";
    private static final int NOTIFICATION_ID = 1001;
    private static final long SOURCE_VERIFICATION_WAKE_LOCK_MS = 330_000L;
    // Shared across service instances: a rapid stop/start cannot overlap an old closing worker.
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static volatile String workingId;
    static final java.util.concurrent.atomic.AtomicLong WALLET_REVISION = new java.util.concurrent.atomic.AtomicLong();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean draining = new AtomicBoolean();
    private volatile String activeId;
    private volatile OpenAiClient.Cancellation cancellation;
    private volatile boolean stopping;
    private JobStore store;
    private PowerManager.WakeLock wakeLock;
    private int lastStartId;
    private boolean cacheChecked;
    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            if (stopping) return;
            String id = activeId;
            if (id != null) store.heartbeat(id);
            main.postDelayed(this, 5_000L);
        }
    };

    public static boolean isWorking(String id) { return id != null && id.equals(workingId); }

    static boolean hasActiveWork() { return workingId != null; }

    public static void start(Context context, String id) {
        context.startForegroundService(new Intent(context, JobService.class).setAction(START).putExtra("jobId", id));
    }

    public static void pause(Context context, String id) {
        // Persist user intent before dispatch: a process death cannot undo a pause.
        try (JobStore store = new JobStore(context)) { store.pauseRunnable(id, ""); }
        context.startService(new Intent(context, JobService.class).setAction(PAUSE).putExtra("jobId", id));
    }

    /** Call only while the Activity is visible; force-stop and reboot never launch work by themselves. */
    public static void recover(Context context) {
        try (JobStore store = new JobStore(context)) {
            if (store.runnableJobs().length() > 0) context.startForegroundService(new Intent(context, JobService.class).setAction(RECOVER));
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        store = new JobStore(this);
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "자막 처리", NotificationManager.IMPORTANCE_LOW));
        PowerManager power = getSystemService(PowerManager.class);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "haebi:subtitle-chunk");
        wakeLock.setReferenceCounted(false);
        main.postDelayed(heartbeat, 5_000L);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        lastStartId = startId;
        String action = intent == null ? RECOVER : intent.getAction();
        String id = intent == null ? null : intent.getStringExtra("jobId");
        if (PAUSE.equals(action)) {
            store.pauseRunnable(id, "");
            if (id == null || id.equals(activeId)) {
                OpenAiClient.Cancellation token = cancellation;
                if (token != null) token.cancel();
            }
            if (!draining.get()) stopSelfResult(startId);
            return START_NOT_STICKY;
        }
        if (stopping) { stopSelfResult(startId); return START_NOT_STICKY; }
        try {
            startInForeground(notification("작업 준비 중", 0, 0));
            // The caller persists queued before sending START. A delayed intent must never
            // undo a later pause, error, or completion; the drain only selects runnable rows.
            scheduleDrain();
            return START_STICKY;
        } catch (RuntimeException error) {
            if (id != null) try { store.setStatus(id, "error", "백그라운드 처리를 시작할 수 없습니다. 앱을 연 상태에서 다시 이어해 주세요."); } catch (RuntimeException ignored) { }
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelfResult(startId);
            return START_NOT_STICKY;
        }
    }

    private void startInForeground(Notification notification) {
        if (Build.VERSION.SDK_INT >= 35) startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING);
        else if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(NOTIFICATION_ID, notification);
    }

    private void scheduleDrain() {
        if (stopping || !draining.compareAndSet(false, true)) return;
        WORKER.execute(() -> {
            try {
                if (!cacheChecked) { cleanOldAudioCache(); cacheChecked = true; }
                while (!stopping) {
                    JSONArray candidates = store.runnableJobs();
                    if (candidates.length() == 0) break;
                    // Oldest queued job first; get/list remain newest first for the history UI.
                    JSONObject job = candidates.optJSONObject(candidates.length() - 1);
                    String id = job.optString("id");
                    OpenAiClient.Cancellation token = new OpenAiClient.Cancellation();
                    activeId = id;
                    cancellation = token;
                    synchronized (JobStore.WORKER_LOCK) {
                        if (PaidSettings.ENABLED && !PaidSettings.isPaid(job.optJSONObject("settings"))) {
                            store.pauseRunnable(id, "이전 작업입니다. 저장된 자막은 그대로 확인할 수 있습니다.");
                            activeId = null;
                            cancellation = null;
                            continue;
                        }
                        if (!store.claim(id)) { activeId = null; cancellation = null; continue; }
                        workingId = id;
                    }
                    try {
                        process(store.get(id), token);
                        token.check();
                        store.finishRunning(id, "completed", "");
                    } catch (Exception error) {
                        if (token.isCancelled() || stopping) store.finishRunning(id, "paused", "");
                        else if (PaidSettings.isPaid(job.optJSONObject("settings"))) {
                            String message = error instanceof TimeApi.Failure || error instanceof IllegalArgumentException
                                    ? error.getMessage() : "원본 파일과 저장 공간을 확인하고 같은 작업에서 이어해 주세요.";
                            store.finishRunning(id, "error", message);
                        } else store.finishRunning(id, "error", safeError(error));
                    } finally {
                        if (PaidSettings.isPaid(job.optJSONObject("settings"))) WALLET_REVISION.incrementAndGet();
                        releaseWakeLock();
                        activeId = null;
                        cancellation = null;
                        synchronized (JobStore.WORKER_LOCK) { workingId = null; }
                    }
                }
            } finally {
                draining.set(false);
                main.post(() -> {
                    if (stopping) return;
                    if (store.runnableJobs().length() > 0) scheduleDrain();
                    else { stopForeground(STOP_FOREGROUND_REMOVE); stopSelfResult(lastStartId); }
                });
            }
        });
    }

    private void process(JSONObject job, OpenAiClient.Cancellation token) throws Exception {
        String id = job.getString("id");
        JSONObject settings = job.getJSONObject("settings");
        if (PaidSettings.isPaid(settings)) {
            if (!PaidSettings.ENABLED) throw new IllegalArgumentException("이 빌드에서는 유료 작업을 사용할 수 없습니다.");
            holdWakeLock(SOURCE_VERIFICATION_WAKE_LOCK_MS);
            new PaidJobProcessor(this, store, job, token, (jobId, stage, index, percent, label) -> {
                if (percent == null) holdWakeLock(10 * 60 * 1000L);
                progress(jobId, stage, index, percent, label);
            }).run();
            return;
        }
        if (PaidSettings.ENABLED) throw new IllegalArgumentException("이전 작업의 자동 전송이 중지되었습니다.");
        OpenAiClient api = null;
        if (job.getBoolean("requiresCloud")) {
            CloudAccess access = new CloudAccessStore(this).current();
            CloudJobDestination.requireMatch(settings, access);
            api = new OpenAiClient(access, token, (attempt, maximum) -> {
                JSONObject snapshot = store.get(id);
                int chunk = snapshot.optJSONObject("progress").optInt("currentChunk") - 1;
                progress(id, "waiting", chunk, null, "연결과 API 응답 대기 중 · 재시도 " + attempt + "/" + maximum);
            });
        }
        try (LocalTranslation local = AppSettings.LOCAL.equals(AppSettings.translationEngine(settings))
                ? LocalTranslation.open(settings, token) : null) {
            if (AppSettings.LOCAL.equals(AppSettings.transcriptionEngine(settings))) {
                // Offline audio was already transcribed before this job was queued. Its URI
                // is only for preview and never opened by this text-only continuation.
                if (!store.isChunkComplete(id, 0)) finishChunk(id, 0, 1, settings, token, api, local);
            } else {
                processCloudTranscription(job, settings, token, api, local);
            }
        }
    }

    private void processCloudTranscription(JSONObject job, JSONObject settings, OpenAiClient.Cancellation token,
            OpenAiClient api, LocalTranslation local) throws Exception {
        String id = job.getString("id");
        MediaChunks media = new MediaChunks(this);
        Uri source = Uri.parse(job.getString("uri"));
        SourceFingerprint fingerprint = null;
        // A device-only translation tail uses checkpointed text even if the cloud
        // transcription's original is now unavailable.
        if (api != null && store.requiresOriginalIdentity(id)) {
            progress(id, "running", -1, null, "원본 파일을 확인하는 중 · 파일 크기에 따라 시간이 걸릴 수 있습니다.");
            holdWakeLock(SOURCE_VERIFICATION_WAKE_LOCK_MS);
            try {
                fingerprint = SourceFingerprint.read(this, source, token::isCancelled);
                try {
                    MediaChunks.Info info = media.inspect(source, token::isCancelled);
                    if (!info.hasAudio) throw new MediaChunks.NoAudioException();
                    if (Math.abs(info.durationMs - job.getLong("durationMs")) > 1_000L) throw new java.io.IOException(SourceFingerprint.CHANGED);
                } catch (java.io.IOException error) {
                    if (SourceFingerprint.CHANGED.equals(error.getMessage())) throw error;
                    throw new java.io.IOException("원본 영상을 확인할 수 없습니다. 파일을 원래 위치에 복원하고 접근 권한을 확인한 뒤 이어해 주세요. 저장된 자막은 유지됩니다.", error);
                }
                token.check();
                store.verifyOriginalIdentity(id, fingerprint.sha256);
            } finally {
                releaseWakeLock();
            }
        }
        int total = job.getInt("totalChunks");
        String sttModel = AppSettings.transcriptionModel(settings);
        for (ChunkPlan.Segment chunk : ChunkPlan.create(job.getLong("durationMs"), AppSettings.chunkMs(sttModel), JobStore.PADDING_MS)) {
            token.check();
            if (!"running".equals(store.get(id).optString("status"))) { token.cancel(); token.check(); }
            if (store.isChunkComplete(id, chunk.index)) continue;
            // Bounded to each chunk. Android's service timeout remains authoritative.
            holdWakeLock(30 * 60 * 1000L);
            try {
                if (!store.hasTranscription(id, chunk.index)) {
                    if (fingerprint == null) throw new java.io.IOException("추출하기 전에 원본 파일을 다시 확인해 주세요.");
                    fingerprint.requireSameDescriptor(this, source, token::isCancelled);
                    progress(id, "extracting", chunk.index, null, "오디오 추출 " + (chunk.index + 1) + "/" + total);
                    File directory = new File(getCacheDir(), "subtitle-engine");
                    File file = new File(directory, "subtitle-audio-" + id + "-" + chunk.index + ".m4a");
                    try {
                        media.export(source, file, chunk.extractStartMs, chunk.extractEndMs, token::isCancelled,
                                percent -> progress(id, "extracting", chunk.index, percent,
                                        "오디오 추출 " + (chunk.index + 1) + "/" + total));
                        fingerprint.requireSameDescriptor(this, source, token::isCancelled);
                        token.check();
                        holdWakeLock(10 * 60 * 1000L);
                        progress(id, "transcribing", chunk.index, null, "음성을 받아쓰는 중 · " + (chunk.index + 1) + "/" + total);
                        JSONObject raw = api.transcribe(file, settings);
                        JSONArray cues = Transcript.normalize(raw, chunk.extractStartMs, chunk.startMs, chunk.endMs, chunk.extractEndMs);
                        if (sttModel.equals("gpt-transcribe") && raw.optJSONArray("words") == null && raw.optJSONArray("segments") == null) {
                            for (int i = 0; i < cues.length(); i++) cues.getJSONObject(i).put("timingAccuracy", "estimated");
                        }
                        if (sttModel.equals("gpt-4o-transcribe-diarize")) {
                            for (int i = 0; i < cues.length(); i++) {
                                JSONObject cue = cues.getJSONObject(i);
                                if (cue.has("speaker")) cue.put("speakerScope", chunk.index);
                            }
                        }
                        int batches = settings.optBoolean("translate", true) ? (cues.length() + JobStore.BATCH_SIZE - 1) / JobStore.BATCH_SIZE : 0;
                        store.saveTranscription(id, chunk.index, raw, cues, batches);
                        refreshNotification(id);
                    } finally {
                        // This is only our regenerable AAC cache, never the source content URI.
                        if (file.exists()) file.delete();
                    }
                }
                finishChunk(id, chunk.index, total, settings, token, api, local);
            } finally { releaseWakeLock(); }
        }
    }

    private void finishChunk(String id, int chunk, int total, JSONObject settings, OpenAiClient.Cancellation token,
            OpenAiClient api, LocalTranslation local) throws Exception {
        token.check();
        int batches = store.batchCount(id, chunk);
        if (batches > 0) {
            JSONArray cues = store.transcriptionCues(id, chunk);
            for (int batch = 0; batch < batches; batch++) {
                token.check();
                if (store.hasTranslation(id, chunk, batch)) continue;
                holdWakeLock(10 * 60 * 1000L);
                progress(id, "translating", chunk, null, "자막을 번역하는 중 · " + (chunk + 1) + "/" + total + " · 묶음 " + (batch + 1) + "/" + batches);
                int first = batch * JobStore.BATCH_SIZE;
                JSONArray input = JobStore.slice(cues, first, Math.min(cues.length(), first + JobStore.BATCH_SIZE));
                JSONArray translated = local == null ? api.translate(input, settings) : local.translate(input, token);
                store.saveTranslation(id, chunk, batch, translated);
                progress(id, "checkpoint", chunk, null, "번역 묶음 저장 · " + (chunk + 1) + "/" + total + " · " + (batch + 1) + "/" + batches);
            }
        }
        token.check();
        store.completeChunk(id, chunk);
        progress(id, "checkpoint", chunk, null, "구간 저장 " + (chunk + 1) + "/" + total);
    }

    private void progress(String id, String stage, int chunk, Integer extractionPercent, String text) {
        store.progress(id, stage, chunk, extractionPercent, text);
        refreshNotification(id);
    }

    private void refreshNotification(String id) {
        JSONObject job = store.get(id);
        JSONObject progress = job.optJSONObject("progress");
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID,
                notification(progress.optString("message") + " · " + progress.optInt("percent") + "% 저장됨", progress.optInt("percent"), 100));
    }

    private Notification notification(String text, int done, int total) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent pause = new Intent(this, JobService.class).setAction(PAUSE);
        if (activeId != null) pause.putExtra("jobId", activeId);
        PendingIntent pauseIntent = PendingIntent.getService(this, 1, pause, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_subtitles).setContentTitle("자막 만들기")
            .setContentText(text).setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true)
            .setProgress(total, done, total == 0).addAction(new Notification.Action.Builder(null, "일시정지", pauseIntent).build()).build();
    }

    /** Android 15+ gives only a few seconds after this callback; stop immediately. */
    @Override public void onTimeout(int startId, int foregroundServiceType) {
        stopping = true;
        OpenAiClient.Cancellation token = cancellation;
        if (token != null) token.cancel();
        store.pauseRunnable(null, "Android의 백그라운드 처리 시간이 끝났습니다. 앱에서 이어하기를 눌러 주세요.");
        releaseWakeLock();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        stopping = true;
        main.removeCallbacks(heartbeat);
        OpenAiClient.Cancellation token = cancellation;
        if (token != null) token.cancel();
        releaseWakeLock();
        // The same executor closes the DB only after any in-flight durable save has finished.
        WORKER.execute(store::close);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
    private synchronized void holdWakeLock(long timeoutMs) { wakeLock.acquire(timeoutMs); }
    private synchronized void releaseWakeLock() { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); }
    private void cleanOldAudioCache() {
        File directory = new File(getCacheDir(), "subtitle-engine");
        File[] files = directory.listFiles();
        if (files == null) return;
        long expired = System.currentTimeMillis() - 24 * 60 * 60 * 1000L;
        int checked = 0;
        for (File file : files) {
            if (++checked > 500) break;
            // Only old engine cache files, never selected media or other app cache entries.
            if (file.isFile() && file.lastModified() < expired && (file.getName().matches("subtitle-audio-[a-f0-9-]+-[0-9]+\\.m4a") || file.getName().matches("audio-chunk-[a-zA-Z0-9_-]+\\.pending"))) file.delete();
        }
    }
    private String safeError(Exception error) {
        if (error instanceof org.json.JSONException) return "API 응답 형식이 올바르지 않습니다. 이어하기로 재시도해 주세요.";
        String message = error.getMessage();
        if (message == null || message.isEmpty()) message = "처리 중 오류가 발생했습니다. 이어하기로 재시도해 주세요.";
        message = new CloudAccessStore(this).redact(message);
        return message.substring(0, Math.min(message.length(), 1000));
    }
}
