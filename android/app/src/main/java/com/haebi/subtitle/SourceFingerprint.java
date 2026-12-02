package com.haebi.subtitle;

import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;

import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

/** Full-file proof between job attempts, plus a cheap mutation check for regular descriptors. */
final class SourceFingerprint {
    private static final long READ_IDLE_TIMEOUT_MS = 60_000L;
    static final String CHANGED = "원본 파일 내용이 바뀌었습니다. 같은 원본을 복원한 뒤 이어해 주세요. 이미 저장된 자막은 유지됩니다.";
    static final String UNVERIFIABLE = "이 저장소에서는 원본이 같은 파일인지 확인할 수 없습니다. 기기에 저장된 파일로 새 작업을 시작해 주세요. 이미 저장된 자막은 유지됩니다.";
    private static final long STAMP_TIMEOUT_MS = 10_000L;
    private static final String UNREADABLE = "원본 파일을 읽을 수 없습니다. 기기에 저장된 원본의 접근 권한을 확인해 주세요. 이미 저장된 자막은 유지됩니다.";
    // One unresponsive document provider cannot consume more verifier threads on retries.
    private static final ThreadPoolExecutor READS = new ThreadPoolExecutor(
            0, 1, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(1));

    final String sha256;
    private final String stamp;

    private SourceFingerprint(String sha256, String stamp) {
        this.sha256 = sha256;
        this.stamp = stamp;
    }

    static SourceFingerprint read(Context context, Uri uri, BooleanSupplier cancelled) throws IOException, InterruptedException {
        AtomicLong lastProgress = new AtomicLong(SystemClock.uptimeMillis());
        return await(() -> {
            try (AssetFileDescriptor asset = open(context, uri)) { return readDescriptor(asset, lastProgress, cancelled); }
        }, READ_IDLE_TIMEOUT_MS, lastProgress, cancelled);
    }

    static SourceFingerprint readDescriptor(AssetFileDescriptor asset, AtomicLong lastProgress, BooleanSupplier cancelled)
            throws IOException, InterruptedException {
        String before = stamp(asset);
        if (before == null) throw new IOException(UNVERIFIABLE);
        try (InputStream input = asset.createInputStream()) {
            MessageDigest digest = sha256();
            byte[] buffer = new byte[256 * 1024];
            while (true) {
                checkCancelled(cancelled);
                int count = input.read(buffer);
                if (count < 0) break;
                if (count > 0) {
                    digest.update(buffer, 0, count);
                } else {
                    int next = input.read();
                    if (next < 0) break;
                    digest.update((byte) next);
                }
                lastProgress.set(SystemClock.uptimeMillis());
            }
            if (!Objects.equals(before, stamp(asset))) throw new IOException(CHANGED);
            StringBuilder hex = new StringBuilder(64);
            for (byte value : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            return new SourceFingerprint(hex.toString(), before);
        }
    }

    void requireSameDescriptor(Context context, Uri uri, BooleanSupplier cancelled) throws IOException, InterruptedException {
        AtomicLong started = new AtomicLong(SystemClock.uptimeMillis());
        String current = await(() -> {
            try (AssetFileDescriptor asset = open(context, uri)) { return stamp(asset); }
        }, STAMP_TIMEOUT_MS, started, cancelled);
        if (!stamp.equals(current)) throw new IOException(CHANGED);
    }

    private static AssetFileDescriptor open(Context context, Uri uri) throws IOException {
        try {
            AssetFileDescriptor asset = context.getContentResolver().openAssetFileDescriptor(uri, "r");
            if (asset != null) return asset;
        } catch (Exception error) { throw new IOException(UNREADABLE, error); }
        throw new IOException(UNREADABLE);
    }

    private static String stamp(AssetFileDescriptor asset) throws IOException {
        try {
            StructStat stat = Os.fstat(asset.getFileDescriptor());
            if (!OsConstants.S_ISREG(stat.st_mode)) return null;
            String stamp = stat.st_dev + ":" + stat.st_ino + ":" + stat.st_size + ":"
                    + stat.st_mtime + ":" + stat.st_ctime + ":" + asset.getStartOffset() + ":" + asset.getDeclaredLength();
            if (Build.VERSION.SDK_INT >= 27) stamp += ":" + stat.st_mtim.tv_nsec + ":" + stat.st_ctim.tv_nsec;
            return stamp;
        } catch (ErrnoException error) { throw new IOException(UNREADABLE, error); }
    }

    private static <T> T await(Callable<T> work, long idleTimeoutMs, AtomicLong lastProgress, BooleanSupplier cancelled)
            throws IOException, InterruptedException {
        checkCancelled(cancelled);
        Future<T> task;
        try { task = READS.submit(work); }
        catch (RejectedExecutionException error) { throw new IOException("이전 원본 확인이 아직 끝나지 않았습니다. 잠시 뒤 다시 이어해 주세요.", error); }
        try {
            while (true) {
                checkCancelled(cancelled);
                try { return task.get(100L, TimeUnit.MILLISECONDS); }
                catch (TimeoutException error) {
                    if (SystemClock.uptimeMillis() - lastProgress.get() >= idleTimeoutMs) {
                        throw new IOException("원본 파일 확인 시간이 초과되었습니다. 기기에 저장된 원본에서 다시 이어해 주세요.", error);
                    }
                } catch (ExecutionException error) {
                    Throwable cause = error.getCause();
                    if (cause instanceof InterruptedException) throw (InterruptedException) cause;
                    if (cause instanceof IOException && (CHANGED.equals(cause.getMessage()) || UNREADABLE.equals(cause.getMessage())
                            || UNVERIFIABLE.equals(cause.getMessage()))) throw (IOException) cause;
                    throw new IOException(UNREADABLE, cause);
                }
            }
        } finally {
            task.cancel(true);
            READS.purge();
        }
    }

    private static void checkCancelled(BooleanSupplier cancelled) throws InterruptedException {
        if (Thread.currentThread().isInterrupted() || cancelled.getAsBoolean()) throw new InterruptedException("원본 확인을 중단했습니다.");
    }

    private static MessageDigest sha256() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException error) { throw new IllegalStateException(error); }
    }
}
